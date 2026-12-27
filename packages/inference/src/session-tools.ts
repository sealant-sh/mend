import type { RepositoryChange } from "@mend/db";
import type { Change } from "@mend/domain/workbench";
import { type SealantPlatformServices, SealantRuns } from "@mend/sealant";
import { WorktreeReads } from "@mend/sessions";
import { Effect, Schema, Stream } from "effect";

import { InferenceToolError, type InferenceTool, type ToolInputSchema } from "./provider.ts";
import { parseRecordingEvent } from "./recording-events.ts";
import { RecordingEvent } from "./tools.ts";
import { makeTool } from "./toolset.ts";

/** One read_recording call returns at most this many events — narrow with the selector. */
const MAX_RECORDING_EVENTS = 500;
/** A diff bigger than this is truncated in the tool result — the model is told. */
const MAX_DIFF_CHARS = 180_000;

const ReadChangeInput = Schema.Struct({});
const ReadRecordingInput = Schema.Struct({
  fromSequence: Schema.optional(Schema.NullOr(Schema.BigIntFromString)),
  toSequence: Schema.optional(Schema.NullOr(Schema.BigIntFromString)),
  kinds: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
const ReadTerminalInput = Schema.Struct({
  /** How many characters from the END of the output to return (default 30000). */
  tailChars: Schema.optional(Schema.NullOr(Schema.Int)),
});

const TerminalReadResult = Schema.Struct({
  commands: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      exitCode: Schema.NullOr(Schema.Int),
      cwd: Schema.NullOr(Schema.String),
    }),
  ),
  /** ANSI-stripped tail of the harness process's output. */
  output: Schema.String,
  totalChars: Schema.Int,
});

// Control Sequence Introducer / Operating System Command and friends — a TUI
// redraws constantly; without stripping, the scrollback is unreadable noise.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
  `${ESC}(?:\\[[0-9;?]*[a-zA-Z]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[()][A-Z0-9]|[=><MC78])`,
  "g",
);
const stripAnsi = (text: string): string =>
  text
    .replaceAll(ANSI_PATTERN, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll(/\n{3,}/g, "\n\n");

const ChangeReadResult = Schema.Struct({
  branch: Schema.String,
  baseSha: Schema.String,
  files: Schema.Array(
    Schema.Struct({ path: Schema.String, additions: Schema.Int, deletions: Schema.Int }),
  ),
  diff: Schema.String,
  truncated: Schema.Boolean,
});

/** `read_change` in a worktree of several repositories: each one's own change, unchanged ones too. */
const RepositoriesReadResult = Schema.Struct({
  repositories: Schema.Array(
    Schema.Struct({ repository: Schema.String, ...ChangeReadResult.fields }),
  ),
});

/** Where a finding goes: one repository's change, and a path in it. */
export interface PassAnchor {
  readonly change: Change;
  /** Null when the worktree is one repository. */
  readonly repository: string | null;
  /** The path in its repository; null for the change as a whole. */
  readonly file: string | null;
}

/** Added to a pass's instructions when the worktree has several repositories. */
export const ACROSS_REPOSITORIES = `

This worktree holds several repositories, side by side, each with its own branch and change. read_change returns every one of them, the unchanged ones included. File paths are relative to their repository: name the repository in \`repository\` and give the path without it. Read the repositories together. What one of them now does and another does not follow is worth more than anything visible in one repository alone: an API whose response changed and a client that still reads the old one, a shared type changed in one place only, a call to something the other repository no longer has. A repository with no changes can be where the gap is; put such a finding on that repository, with no file.`;

export interface SessionChangePass {
  readonly readChangeTool: InferenceTool;
  readonly readRecordingTool: InferenceTool;
  /** The harness process's actual output + the programs it ran (arguments are not recorded). */
  readonly readTerminalTool: InferenceTool;
  /** Sequences the model actually read in this pass — the noise filter's memory. */
  readonly seenSequences: ReadonlySet<string>;
  /** Whether the worktree has several repositories, so an anchor names one. */
  readonly across: boolean;
  /** The repositories' names, in order; empty when the worktree is one repository. */
  readonly repositories: ReadonlyArray<string>;
  /**
   * The change `repository` and `file` name, or the words refusing them. Only paths read_change
   * reported as changed are valid file anchors.
   */
  readonly anchor: (
    repository: string | null | undefined,
    file: string | null,
  ) => PassAnchor | { readonly refused: string };
}

/**
 * The session-scoped read tools every "Mend reads the change" pass shares
 * (finding drafts, the tour): no ids cross the tool boundary — the pass is
 * closed over ONE session's worktree, every repository of it, and record, so the model cannot wander.
 * The pass object also carries what was actually read, which is what lets
 * writers enforce evidence discipline instead of requesting it politely.
 *
 * Built fresh per job (the seen/changed sets are the pass's memory); callers
 * capture their context at layer construction and provide it per call, the
 * comment-router pattern.
 */
export const makeSessionChangePass = (deps: {
  /** The worktree's changes, one for each repository (`WorktreeChangesRepo.acrossWorktree`). */
  readonly changes: ReadonlyArray<RepositoryChange>;
  readonly sealantRunId: string;
}): Effect.Effect<SessionChangePass, never, WorktreeReads | SealantPlatformServices> =>
  Effect.gen(function* () {
    const reads = yield* WorktreeReads;
    const sealantRuns = yield* SealantRuns;
    const seenSequences = new Set<string>();
    const changedPaths = new Map(deps.changes.map(({ change }) => [change.id, new Set<string>()]));
    const across = deps.changes.some(({ name }) => name !== null);

    /** One repository's change, its diff cut at `budget` characters. */
    const readOne = Effect.fnUntraced(function* (change: Change, budget: number) {
      // Through the identity-keyed reads: the live worktree beside Mend, or the chain
      // head's worktree tree on a runner in capture mode (ADR-0002) — never a stale copy.
      const diff = (yield* reads.diffWorktree(change.projectId, change.worktreeId, change.baseSha))
        .value;
      const files = (yield* reads.changedFiles(change.projectId, change.worktreeId, change.baseSha))
        .value;
      for (const file of files) changedPaths.get(change.id)?.add(file.path);
      const truncated = diff.length > budget;
      return {
        branch: change.branch,
        baseSha: change.baseSha,
        files,
        diff: truncated
          ? `${diff.slice(0, budget)}\n… (diff truncated — ${diff.length} chars total; rely on the per-file counts for scope)`
          : diff,
        truncated,
      };
    });
    const readFailed = Effect.mapError(
      (error: unknown) =>
        new InferenceToolError({
          tool: "read_change",
          message: `reading the change failed: ${String(error)}`,
        }),
    );
    const readChangeInput: ToolInputSchema = {
      type: "object",
      properties: {},
      additionalProperties: false,
    };

    const [only] = deps.changes;
    const readChangeTool =
      across || only === undefined
        ? makeTool({
            name: "read_change",
            description:
              "The session's change in every repository of its worktree: for each, the unified diff against its base with per-file +/- counts. Takes no input.",
            inputSchema: readChangeInput,
            input: ReadChangeInput,
            run: () =>
              Effect.gen(function* () {
                // What the small diffs leave of the budget goes to the ones after them.
                let left = MAX_DIFF_CHARS;
                const repositories: Array<
                  (typeof RepositoriesReadResult.Type)["repositories"][number]
                > = [];
                for (const [index, { change, name }] of deps.changes.entries()) {
                  const read = yield* readOne(
                    change,
                    Math.floor(left / (deps.changes.length - index)),
                  );
                  left -= Math.min(left, read.diff.length);
                  repositories.push({ repository: name ?? "", ...read });
                }
                return { repositories };
              }).pipe(readFailed),
            encode: (value) =>
              Schema.encodeEffect(RepositoriesReadResult)(value).pipe(Effect.orDie),
          })
        : makeTool({
            name: "read_change",
            description:
              "The session's change: unified diff of its worktree against the base, with per-file +/- counts. Takes no input.",
            inputSchema: readChangeInput,
            input: ReadChangeInput,
            run: () => readOne(only.change, MAX_DIFF_CHARS).pipe(readFailed),
            encode: (value) => Schema.encodeEffect(ChangeReadResult)(value).pipe(Effect.orDie),
          });

    const repositories = deps.changes.flatMap(({ name }) => (name === null ? [] : [name]));
    const anchor: SessionChangePass["anchor"] = (repository, file) => {
      const found = across ? deps.changes.find(({ name }) => name === repository) : only;
      if (found === undefined)
        return {
          refused: `"${repository ?? ""}" is not a repository of this worktree — name one of: ${repositories.join(", ")}`,
        };
      if (file !== null && changedPaths.get(found.change.id)?.has(file) !== true)
        return {
          refused: `"${file}" is not in this change${found.name === null ? "" : ` in ${found.name}`}`,
        };
      return { change: found.change, repository: found.name, file };
    };

    const readRecordingTool = makeTool({
      name: "read_recording",
      description:
        "The session's durable record, oldest first. Returns at most 500 events; page with fromSequence, narrow with toSequence/kinds. processStarted carries the program and its working directory, not its arguments (they are no longer recorded); processExited carries the exit code.",
      inputSchema: {
        type: "object",
        properties: {
          fromSequence: { type: ["string", "null"], description: "decimal string" },
          toSequence: { type: ["string", "null"], description: "decimal string" },
          kinds: { type: ["array", "null"], items: { type: "string" } },
        },
        additionalProperties: false,
      },
      input: ReadRecordingInput,
      run: (input) =>
        Effect.gen(function* () {
          const sdkRun = yield* sealantRuns.readRun(deps.sealantRunId);
          const from = input.fromSequence ?? 0n;
          const to = input.toSequence ?? null;
          const kinds = input.kinds ?? null;
          const events = yield* sealantRuns.recordTimeline(sdkRun.id, { from }).pipe(
            Stream.takeWhile((entry) => to === null || entry.sequence <= to),
            Stream.filter((entry) => (kinds === null ? true : kinds.includes(entry.kind))),
            Stream.take(MAX_RECORDING_EVENTS),
            Stream.mapEffect(parseRecordingEvent),
            Stream.runCollect,
          );
          for (const event of events) seenSequences.add(event.sequence.toString());
          return events;
        }).pipe(
          Effect.mapError(
            (error) =>
              new InferenceToolError({
                tool: "read_recording",
                message: `reading the record failed: ${String(error)}`,
              }),
          ),
        ),
      encode: (value) =>
        Schema.encodeEffect(Schema.Array(RecordingEvent))([...value]).pipe(Effect.orDie),
    });

    const readTerminalTool = makeTool({
      name: "read_terminal",
      description:
        "The harness process's ACTUAL terminal output (ANSI-stripped) plus the programs the session ran, with exit codes: each reads like `sh (2 arguments not recorded)`, since arguments are no longer recorded (older records read in full). The timeline stores PTY payloads content-addressed — this is where the session's visible work lives. tailChars controls how much of the end you get (default 30000).",
      inputSchema: {
        type: "object",
        properties: {
          tailChars: {
            type: ["integer", "null"],
            description: "chars from the end, default 30000",
          },
        },
        additionalProperties: false,
      },
      input: ReadTerminalInput,
      run: (input) =>
        Effect.gen(function* () {
          const sdkRun = yield* sealantRuns.readRun(deps.sealantRunId);
          const commands = yield* sealantRuns.recordCommands(sdkRun.id);
          const started = yield* sealantRuns.recordTimeline(sdkRun.id, { from: 0n }).pipe(
            Stream.filter((entry) => entry.kind === "processStarted"),
            Stream.take(1),
            Stream.runCollect,
          );
          const processId = [...started][0]?.processId ?? null;
          let output = "";
          let totalChars = 0;
          if (processId !== null && processId !== undefined) {
            // A TUI session's output rides the PTY stream; exec-style
            // processes ride stdout. Try the PTY first, fall back.
            let bytes = yield* sealantRuns.recordScrollback(sdkRun.id, processId, "pty");
            if (bytes.length === 0) {
              bytes = yield* sealantRuns.recordScrollback(sdkRun.id, processId, "stdout");
            }
            const text = stripAnsi(new TextDecoder().decode(bytes));
            totalChars = text.length;
            const tail = Math.min(Math.max(input.tailChars ?? 30_000, 1_000), 120_000);
            output =
              text.length > tail
                ? `…(${text.length - tail} earlier chars omitted — raise tailChars to see more)\n${text.slice(-tail)}`
                : text;
          }
          return {
            commands: commands.map((command) => ({
              command: command.command,
              exitCode: command.exitCode ?? null,
              cwd: command.cwd ?? null,
            })),
            output,
            totalChars,
          };
        }).pipe(
          Effect.mapError(
            (error) =>
              new InferenceToolError({
                tool: "read_terminal",
                message: `reading the terminal failed: ${String(error)}`,
              }),
          ),
        ),
      encode: (value) => Schema.encodeEffect(TerminalReadResult)(value).pipe(Effect.orDie),
    });

    return {
      readChangeTool,
      readRecordingTool,
      readTerminalTool,
      seenSequences,
      across,
      repositories,
      anchor,
    };
  });
