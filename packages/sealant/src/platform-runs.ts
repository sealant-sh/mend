import type { LossReport, RunCommand, RunOptions, TimelineEntry } from "@sealant/sdk";
import { Sealant } from "@sealant/sdk";
import type { Harness } from "@sealant/sdk";
import {
  createRunOp,
  getRunScrollbackOp,
  runRecordCommands,
  runRecordLoss,
  runRecordTranscript,
  Runs,
  type RunsShape,
} from "@sealant/sdk/effect";
import { Duration, Effect, Scope, Stream } from "effect";
import * as Context from "effect/Context";

import { SealantPlatformError } from "./errors.ts";
import {
  facadeFailureOf,
  type PlatformCall,
  toPlatformError,
  wrap,
  facadeFor,
} from "./platform-call.ts";
import {
  type RunChangesReading,
  runChangesOf,
  type PlatformRun,
  type WaitRunOptions,
} from "./platform-readings.ts";

/** Runs and their records: a harness run started and waited on, a run read, and its record streamed, read whole or audited. */
export interface SealantRunsShape {
  /** The run as sealant reports it now. Runs outlive workspaces. */
  readonly readRun: (runId: string) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /** BLOCKING: registers the harness run and resolves once it is completed, failed or cancelled. */
  readonly runHarness: (
    workspaceId: string,
    harness: Harness,
    prompt: string,
    options?: RunOptions,
  ) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /**
   * NON-BLOCKING: registers the harness run with the command `harness` builds and answers with it
   * at once; follow it with `recordStream`, settle it with `waitRun`.
   */
  readonly startHarness: (
    workspaceId: string,
    harness: Harness,
    prompt: string,
    options?: RunOptions,
  ) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /** Waits until the run is completed, failed or cancelled (`Runs.wait`), woken by its events. */
  readonly waitRun: (
    runId: string,
    options?: WaitRunOptions,
  ) => Effect.Effect<PlatformRun, SealantPlatformError>;
  /** The record's live event stream — typed entries, resumable for crash-resume. */
  readonly recordStream: (
    runId: string,
    options?: { readonly from?: bigint },
  ) => Stream.Stream<TimelineEntry, SealantPlatformError>;
  /** The full timeline as recorded so far — ends at the record's end, never waits for more. */
  readonly recordTimeline: (
    runId: string,
    options?: { readonly from?: bigint },
  ) => Stream.Stream<TimelineEntry, SealantPlatformError>;
  /** The terminal commands the run executed, reconstructed by the platform. */
  readonly recordCommands: (
    runId: string,
  ) => Effect.Effect<readonly RunCommand[], SealantPlatformError>;
  /**
   * A run's record read whole for an audit: the commands it ran, their transcript, and what the
   * record may have lost. One read of the record; any part that cannot be read fails it.
   */
  readonly recordAudit: (runId: string) => Effect.Effect<
    {
      readonly commands: ReadonlyArray<RunCommand>;
      readonly transcript: string;
      readonly loss: LossReport;
    },
    SealantPlatformError
  >;
  /** Byte-exact scrollback for one process's output stream (`GET /v1/runs/:id/scrollback`). */
  readonly recordScrollback: (
    runId: string,
    processId: string,
    stream: "pty" | "stdout" | "stderr",
  ) => Effect.Effect<Uint8Array, SealantPlatformError>;
  /** The before/after of what a run changed: file list, unified diff, and whether sealant read it. */
  readonly runChanges: (runId: string) => Effect.Effect<RunChangesReading, SealantPlatformError>;
}

/**
 * Runs and their records: a harness run started and waited on, a run read, and its record streamed, read whole or audited. Every call about a workspace is made as the person who created it, for whoever may work in
 * it (`SealantPlatformByWorkspaceCreatorLayer`, in `@mend/sessions`).
 */
export class SealantRuns extends Context.Service<SealantRuns, SealantRunsShape>()(
  "@mend/sealant/SealantRuns",
) {}

/**
 * `SealantRuns` as the principal in context and nothing more (principal.ts). Only the rule's own
 * layer (`SealantPlatformByWorkspaceCreatorLayer`, in `@mend/sessions`) reads it.
 */
export class PrincipalSealantRuns extends Context.Service<PrincipalSealantRuns, SealantRunsShape>()(
  "@mend/sealant/PrincipalSealantRuns",
) {}

type WireRun = Effect.Success<ReturnType<RunsShape["get"]>>;

const toPlatformRun = (wire: WireRun): PlatformRun => ({
  id: wire.runId,
  status: wire.status,
  exitCode: wire.exitCode ?? null,
  errorMessage: wire.errorMessage ?? null,
});

/** The decoded record's polling stays out of every trace: it lasts as long as the run. */
const recordOf = (
  facade: Effect.Effect<Sealant, SealantPlatformError, Scope.Scope>,
  runId: string,
  read: (
    record: Awaited<ReturnType<Sealant["runs"]["get"]>>["record"],
  ) => AsyncIterable<TimelineEntry>,
): Stream.Stream<TimelineEntry, SealantPlatformError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const sealant = yield* facade;
      const run = yield* wrap(() => sealant.runs.get(runId));
      return Stream.fromAsyncIterable(read(run.record), toPlatformError);
    }),
  );

const decodeBase64 = (base64: string): Uint8Array => {
  const bytes = Buffer.from(base64, "base64");
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

/** `SealantRuns` as the owner `call` acts for. Building one is a handful of closures. */
export const makeRuns = (call: PlatformCall): SealantRunsShape => {
  const { asOwner, ownerOf, env } = call;

  // The record's stream and timeline as the SDK decodes them (typed entries) are composed on its
  // facade alone: one facade per stream, open as long as the stream is. `Runs.stream` yields the
  // wire's entries, and only the facade asks the priority provider again at each poll.
  const facadeOfOwner = Effect.flatMap(ownerOf, (ownerUserId) => facadeFor(env, ownerUserId));
  const readRun = Effect.fn("SealantRuns.readRun")((runId: string) =>
    asOwner(() => Effect.flatMap(Runs, (runs) => runs.get(runId))).pipe(Effect.map(toPlatformRun)),
  );
  const runHarness = Effect.fn("SealantRuns.runHarness")(
    (workspaceId: string, harness: Harness, prompt: string, options?: RunOptions) =>
      startHarness(workspaceId, harness, prompt, options).pipe(
        Effect.flatMap((run) => waitRun(run.id)),
      ),
  );
  // No idempotency on this path: the wire op carries no idempotency header — callers dedupe
  // upstream (Mend routes each comment exactly once).
  const startHarness = Effect.fn("SealantRuns.startHarness")((
    workspaceId: string,
    harness: Harness,
    prompt: string,
    options?: RunOptions,
  ) => {
    const command = harness.buildRunCommand(prompt);
    return asOwner((ownerUserId) =>
      createRunOp({
        workspaceId,
        harnessId: harness.id,
        ownerUserId,
        mode: "one-shot",
        prompt,
        command: { executable: command.executable, args: [...command.args] },
        ...(options?.metadata === undefined ? {} : { metadata: { ...options.metadata } }),
      }),
    ).pipe(Effect.map(toPlatformRun));
  });
  // 30 minutes unless the caller says, as the facade's `run.wait()`; an infinite timeout is none.
  const waitRun = Effect.fn("SealantRuns.waitRun")((runId: string, options?: WaitRunOptions) => {
    const timeout = options?.timeout ?? Duration.minutes(30);
    return asOwner(() =>
      Effect.flatMap(Runs, (runs) =>
        runs.wait(runId, Duration.isFinite(timeout) ? { timeout } : {}),
      ),
    ).pipe(Effect.map(toPlatformRun));
  });
  const recordStream = (runId: string, options?: { readonly from?: bigint }) =>
    recordOf(facadeOfOwner, runId, (record) =>
      record.stream(options?.from === undefined ? {} : { from: options.from }),
    );
  const recordTimeline = (runId: string, options?: { readonly from?: bigint }) =>
    recordOf(facadeOfOwner, runId, (record) =>
      record.timeline(options?.from === undefined ? {} : { from: options.from }),
    );
  const recordCommands = Effect.fn("SealantRuns.recordCommands")((runId: string) =>
    asOwner(() => runRecordCommands(runId).pipe(Effect.mapError(facadeFailureOf))),
  );
  const recordAudit = Effect.fn("SealantRuns.recordAudit")((runId: string) =>
    asOwner(() =>
      Effect.all(
        {
          commands: runRecordCommands(runId),
          transcript: runRecordTranscript(runId),
          loss: runRecordLoss(runId),
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.mapError(facadeFailureOf)),
    ),
  );
  // The wire takes "pty" (verified: 150KB+ served for a live PTY run) beside stdout and stderr.
  const recordScrollback = Effect.fn("SealantRuns.recordScrollback")(
    (runId: string, processId: string, stream: "pty" | "stdout" | "stderr") =>
      asOwner((ownerUserId) => getRunScrollbackOp(runId, { ownerUserId, processId, stream })).pipe(
        Effect.map((response) => decodeBase64(response.contentBase64)),
      ),
  );
  const runChanges = Effect.fn("SealantRuns.runChanges")((runId: string) =>
    asOwner(() => Effect.flatMap(Runs, (runs) => runs.changes(runId))).pipe(
      Effect.map(runChangesOf),
    ),
  );

  return {
    readRun,
    runHarness,
    startHarness,
    waitRun,
    recordStream,
    recordTimeline,
    recordCommands,
    recordAudit,
    recordScrollback,
    runChanges,
  };
};

/**
 * `SealantRuns` through `current`, read at each call: for whichever principal is in context
 * (`SealantClients.forPrincipal`), failing with `NO_PRINCIPAL` before anything is sent.
 */
export const runsVia = (
  current: Effect.Effect<SealantRunsShape, SealantPlatformError>,
): SealantRunsShape => {
  const via = <A, E = SealantPlatformError, R = never>(
    call: (client: SealantRunsShape) => Effect.Effect<A, E | SealantPlatformError, R>,
  ): Effect.Effect<A, E | SealantPlatformError, R> => Effect.flatMap(current, call);
  const viaStream = <A>(
    call: (client: SealantRunsShape) => Stream.Stream<A, SealantPlatformError>,
  ): Stream.Stream<A, SealantPlatformError> => Stream.unwrap(Effect.map(current, call));
  return {
    readRun: (runId) => via((c) => c.readRun(runId)),
    runHarness: (workspaceId, harness, prompt, options) =>
      via((c) => c.runHarness(workspaceId, harness, prompt, options)),
    startHarness: (workspaceId, harness, prompt, options) =>
      via((c) => c.startHarness(workspaceId, harness, prompt, options)),
    waitRun: (runId, options) => via((c) => c.waitRun(runId, options)),
    recordStream: (runId, options) => viaStream((c) => c.recordStream(runId, options)),
    recordTimeline: (runId, options) => viaStream((c) => c.recordTimeline(runId, options)),
    recordCommands: (runId) => via((c) => c.recordCommands(runId)),
    recordAudit: (runId) => via((c) => c.recordAudit(runId)),
    recordScrollback: (runId, processId, stream) =>
      via((c) => c.recordScrollback(runId, processId, stream)),
    runChanges: (runId) => via((c) => c.runChanges(runId)),
  };
};
