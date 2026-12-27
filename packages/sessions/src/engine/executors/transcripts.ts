import * as fs from "node:fs/promises";
import * as path from "node:path";

import {
  type SessionNotFoundError,
  SessionsRepo,
  SessionProcessesRepo,
  LinuxIdentitiesRepo,
  SessionPagesRepo,
  ProjectRepositories,
} from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  linuxHomeOf,
  isLiveProcess,
  currentAgentProcess,
  type SessionProcess,
  agentProcessesOf,
} from "@mend/domain/workbench";
import {
  SealantPlatformError,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import { processStatePathOf, sessionStatePathOf } from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { savedDirOf, processUserOf } from "../../harness-layout.ts";
import {
  HARNESS_HOME_MOUNT_PATH,
  HARNESS_STATE,
  readLiveTranscriptScript,
} from "../../harness-state.ts";
import { ingestNativeSession } from "../../native-convert.ts";
import { withPages } from "../../transcript-pages.ts";
import type { TranscriptEntry } from "../../transcript-pages.ts";

/** What Transcripts offers the rest of the engine. */
export interface TranscriptsShape {
  readonly transcript: (
    sessionId: SessionId,
  ) => Effect.Effect<
    { sourceHarness: string; events: readonly TranscriptEntry[] },
    SessionNotFoundError
  >;
  readonly liveTranscriptOf: (
    agent: SessionProcess,
  ) => Effect.Effect<string | null, SealantPlatformError>;
}

/**
 * A session's transcript, from its pages or a live terminal agent's own file.
 */
export class Transcripts extends Context.Service<Transcripts, TranscriptsShape>()(
  "@mend/sessions/engine/executors/Transcripts",
) {
  static readonly make: Effect.Effect<
    TranscriptsShape,
    never,
    | SealantPlatformServices
    | SessionPagesRepo
    | LinuxIdentitiesRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionPages = yield* SessionPagesRepo;
    const projectRepositories = yield* ProjectRepositories;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* LinuxIdentitiesRepo;

    const transcript = Effect.fnUntraced(function* (sessionId: SessionId) {
      const session = yield* sessions.byId(sessionId);
      const rows = yield* processes.listForSession(sessionId);
      const agents = agentProcessesOf(rows);
      const agent = currentAgentProcess(rows);
      // The conversation belongs to the agent that drove it; an open-workbench shell launched
      // into an agent session has none of its own, so the session's harness names the record.
      const harness =
        agent !== null && agent.harness !== null && agent.harness !== "shell"
          ? agent.harness
          : session.harness;
      const shape = HARNESS_STATE[harness];
      let native: string | null = null;
      if (shape !== undefined && agent !== null && isLiveProcess(agent)) {
        // The agent's own transcript, as its person (SLNT-1235): the newest file under root's
        // home was nothing of an agent running as its person.
        native = yield* liveTranscriptOf(agent).pipe(Effect.catch(() => Effect.succeed(null)));
      }
      if (native === null) {
        const repository = yield* projectRepositories
          .firstOf(session.projectId)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (repository !== null) {
          // Newest agent capture first, then the pre-2026-08-21 session-root capture.
          const candidates = [
            ...agents
              .toReversed()
              .map((candidate) =>
                processStatePathOf(repository.storePath, session.id, candidate.id),
              ),
            sessionStatePathOf(repository.storePath, session.id),
          ];
          native = yield* Effect.promise(async () => {
            for (const stateDir of candidates) {
              try {
                return await fs.readFile(path.join(stateDir, "transcript.native"), "utf8");
              } catch {
                // keep looking
              }
            }
            return null;
          });
        }
      }
      const canonical =
        native === null ? null : ingestNativeSession(harness, native, "/workspace/repo");
      const pages = yield* sessionPages.listForSession(sessionId).pipe(Effect.orDie);
      return { sourceHarness: harness, events: withPages(canonical?.events ?? [], pages) };
    });

    /**
     * A live terminal agent's own transcript, read in its workspace (SLNT-1235). An agent runs
     * as its person's own user (docs/adr/0016), so the file is read as them, under their home:
     * a read as root looked in `/root` and found nothing of a running agent. An executor from
     * before per-person homes keeps it under root's home, which is read when the person's holds
     * none. Null when there is no transcript, or it could not be read.
     */
    const liveTranscriptOf = Effect.fnUntraced(function* (agent: SessionProcess) {
      const harness = agent.harness;
      const shape = harness === null ? undefined : HARNESS_STATE[harness];
      if (harness === null || shape === undefined) return null;
      const person =
        agent.runsAs === null
          ? null
          : ((yield* harnessLayouts.identitiesOf([agent.runsAs]))[0] ?? null);
      const workspace = yield* sealantWorkspaces
        .workspaceStatus(agent.sealantWorkspaceId)
        .pipe(Effect.as<WorkspaceRef>({ id: agent.sealantWorkspaceId }));
      const scriptFor = (home: string | null, mountPath: string) =>
        readLiveTranscriptScript({
          harness,
          providerSessionId: agent.providerSessionId,
          latest: shape.latestTranscript,
          home,
          mountPath,
        });
      const attempts = [
        ...(person === null
          ? []
          : [
              {
                script: scriptFor(
                  linuxHomeOf(person),
                  savedDirOf(HARNESS_HOME_MOUNT_PATH, person.accountId),
                ),
                options: { user: processUserOf(person) },
              },
            ]),
        { script: scriptFor(null, HARNESS_HOME_MOUNT_PATH), options: undefined },
      ];
      for (const attempt of attempts) {
        if (attempt.script === null) return null;
        const read = yield* sealantProcesses.exec(
          workspace.id,
          ["sh", "-c", attempt.script],
          attempt.options,
        );
        if (read.exitCode === 0 && read.stdout !== "") return read.stdout;
      }
      return null;
    });

    return Transcripts.of({ transcript, liveTranscriptOf });
  });
  static readonly layer: Layer.Layer<
    Transcripts,
    never,
    | SealantPlatformServices
    | SessionPagesRepo
    | LinuxIdentitiesRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
}
