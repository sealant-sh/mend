import * as fs from "node:fs/promises";
import * as path from "node:path";

import { type WorkspaceRef, type SealantPlatformServices, SealantProcesses } from "@mend/sealant";
import { harnessHomePathOf } from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import {
  hasLiveHarnessState,
  HarnessStateIOError,
  HarnessStateCommandError,
} from "../../harness-state.ts";
import { convertNativeSession } from "../../native-convert.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { SessionPrincipals } from "../principals.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import {
  type FreshLaunchContext,
  type FreshLaunchError,
  launchSettles,
} from "./fresh-launch-state.ts";
import { savedConversationArgv } from "./launch-plan.ts";

/** A relaunch's saved harness state and conversations placed in its fresh workspace before anything starts. */
export interface HarnessStateRestoresShape {
  /**
   * The original harness's saved state restored into a fresh workspace when no live state carries
   * it (load-bearing for a same-harness resume, best-effort otherwise), a converted native session
   * placed for a cross-harness open, and the conversation converted for every other harness. The
   * argv that opens the saved conversation, from `startingArgv`.
   */
  readonly restoreHarnessState: (
    ctx: FreshLaunchContext,
    workspace: WorkspaceRef,
    startingArgv: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, FreshLaunchError>;
}

export class HarnessStateRestores extends Context.Service<
  HarnessStateRestores,
  HarnessStateRestoresShape
>()("@mend/sessions/engine/launches/HarnessStateRestores") {
  static readonly make: Effect.Effect<
    HarnessStateRestoresShape,
    never,
    SealantPlatformServices | SessionPrincipals | SessionGates | WorkspaceFiles | ProcessWatch
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantProcesses = yield* SealantProcesses;
    const { capture } = yield* SessionPrincipals;
    const { stoppedDuringLaunch } = yield* SessionGates;
    const { placeConvertedFiles } = yield* WorkspaceFiles;
    const { settleSession } = yield* ProcessWatch;

    const restoreHarnessState = Effect.fn("HarnessStateRestores.restoreHarnessState")(function* (
      ctx: FreshLaunchContext,
      workspace: WorkspaceRef,
      startingArgv: ReadonlyArray<string>,
    ) {
      const { sessionId, admitted } = ctx;
      const { session, repository, worktree, manifest, stateDir } = admitted;
      const { nativeImport, protocolStart } = admitted.plan;
      const { settleFailedUnlessInterrupted } = launchSettles(
        settleSession,
        stoppedDuringLaunch,
        sessionId,
      );
      let shapedArgv = startingArgv;
      if (manifest !== null) {
        // A live harness home already carries the state this archive would restore — and
        // newer: the harness wrote it up to the moment the last workspace ended. Boot
        // symlinks it back into `$HOME`; untarring an older settle-time capture over it
        // would only roll files back. Restore from the archive only when no live state
        // exists (legacy sessions, a cleared home). Capture mode: the harness home is the
        // workspace class of the head capture, materialised by sealantd — nothing to restore.
        const liveState =
          capture !== null ||
          (yield* hasLiveHarnessState(
            harnessHomePathOf(repository.storePath, session.id),
            manifest.harness,
          ));
        if (!liveState) {
          const tarName = `.mend-harness-state-${session.id.slice(0, 8)}.tgz`;
          const archivePath = path.join(stateDir, "harness-state.tar.gz");
          const stagedPath = path.join(worktree, tarName);
          const restore = Effect.tryPromise({
            try: () => fs.copyFile(archivePath, stagedPath),
            catch: (cause) =>
              new HarnessStateIOError({
                sessionId,
                operation: "stage-archive",
                path: archivePath,
                message: `Could not stage saved ${manifest.harness} state for session ${sessionId}.`,
                cause,
              }),
          }).pipe(
            Effect.andThen(
              sealantProcesses.exec(workspace.id, [
                "sh",
                "-c",
                `tar -xzf "/workspace/repo/${tarName}" -C "$HOME"; ` +
                  `code=$?; rm -f "/workspace/repo/${tarName}"; exit $code`,
              ]),
            ),
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.void
                : Effect.fail(
                    new HarnessStateCommandError({
                      sessionId,
                      harness: manifest.harness,
                      operation: "restore-archive",
                      exitCode: result.exitCode,
                      stderr: result.stderr,
                      message: `Could not restore saved ${manifest.harness} state for session ${sessionId}.`,
                    }),
                  ),
            ),
            // Belt: never leave the staging tarball in the worktree.
            Effect.ensuring(
              Effect.promise(() => fs.rm(stagedPath, { force: true })).pipe(
                Effect.ignore({ log: "Warn", message: "session engine: rm failed; skipped" }),
              ),
            ),
          );
          if (manifest.harness === session.harness) {
            yield* restore.pipe(
              Effect.onError((cause) => settleFailedUnlessInterrupted(cause, "resume failed")),
            );
          } else {
            yield* restore.pipe(
              Effect.catch((error) =>
                Effect.logWarning("session engine: original-state restore failed").pipe(
                  Effect.annotateLogs({
                    sessionId,
                    harness: manifest.harness,
                    error: String(error),
                  }),
                ),
              ),
            );
          }
        }
        shapedArgv = savedConversationArgv(session.harness, manifest, protocolStart, shapedArgv);
      }

      if (nativeImport !== null && capture !== null) {
        // Staging rides the mounted worktree, which capture mode does not have. SEAM: a
        // converted session is delivered through the executor's own disk once the channel
        // grows a file-drop route; until then the target harness starts fresh.
        yield* Effect.logWarning(
          "session engine: capture mode · converted native session not placed (no mounted worktree)",
        ).pipe(Effect.annotateLogs({ sessionId }));
      } else if (nativeImport !== null) {
        // Cross-harness open: place the CONVERTED native session into the
        // fresh workspace's $HOME so the target harness resumes it as its
        // own — full history, its own session id, no distillation.
        yield* placeConvertedFiles(
          session,
          workspace,
          worktree,
          nativeImport.files,
          ".mend-native-import",
        ).pipe(Effect.onError((cause) => settleFailedUnlessInterrupted(cause, "resume failed")));
      }

      // The conversation lands EVERYWHERE: the workspace image carries every
      // supported harness, so harnesses not already covered — by the
      // original restore or the target import — get the saved conversation
      // converted into their own native format. A mend shell (or the agent
      // itself, switched mid-session) then opens it in place. Best-effort:
      // a missing transcript or failed conversion never fails a launch.
      if (manifest !== null && capture === null) {
        const covered = new Set<string>([manifest.harness]);
        if (nativeImport !== null) covered.add(session.harness);
        const uncovered = ["claude", "codex"].filter((h) => !covered.has(h));
        if (uncovered.length > 0) {
          const transcriptPath = path.join(stateDir, "transcript.native");
          const native = yield* Effect.tryPromise({
            try: () => fs.readFile(transcriptPath, "utf8"),
            catch: () => new Error("transcript unavailable"),
          }).pipe(Effect.orElseSucceed(() => ""));
          for (const other of uncovered) {
            if (native === "") break;
            const converted = convertNativeSession(manifest.harness, other, native, {
              cwd: "/workspace/repo",
              now: new Date(clock.currentTimeMillisUnsafe()).toISOString(),
            });
            if (converted === null) continue;
            yield* placeConvertedFiles(
              session,
              workspace,
              worktree,
              converted.files,
              `.mend-native-import-${other}`,
            ).pipe(
              Effect.catch((error) =>
                Effect.logWarning("session engine: sibling-harness import failed").pipe(
                  Effect.annotateLogs({ sessionId, harness: other, error: String(error) }),
                ),
              ),
            );
          }
        }
      }
      return shapedArgv;
    });

    return HarnessStateRestores.of({ restoreHarnessState });
  });

  static readonly layerNoDeps: Layer.Layer<
    HarnessStateRestores,
    never,
    SealantPlatformServices | SessionPrincipals | SessionGates | WorkspaceFiles | ProcessWatch
  > = Layer.effect(this, this.make);
}
