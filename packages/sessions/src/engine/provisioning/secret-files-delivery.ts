import { createHash } from "node:crypto";

import type { WorktreesRepo } from "@mend/db";
import {
  SecretFilesRepo,
  DopplerRepo,
  type SessionNotFoundError,
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
} from "@mend/db";
import {
  type Session,
  reservedSecretFileRoot,
  DOPPLER_CONFIG_PATH,
  dopplerConfigContents,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import { SecretCipher, type DeploymentConfig } from "@mend/store";
import { Effect, Exit, Context, Layer } from "effect";

import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import {
  secretFilesDeliveredExec,
  decodeSecretFilesRecord,
  secretFilesSetAsideExec,
  parseSecretFileOutcomes,
  encodeSecretFilesRecord,
  secretFilesRecordExec,
  SECRET_FILES_SET_ASIDE,
  planSecretFiles,
  type SecretFileOutcome,
  secretFilesPickupExec,
  secretFilesCleanupExec,
  secretFilesRemoveExec,
  type SecretFilesRecord,
  foldSecretFileOutcomes,
} from "../../secret-files.ts";
import { WorkspaceFileError } from "../../workspace-files.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import { type PersonDelivery } from "./person-in-executor.ts";

/** Why a launch stops before the harness home relocation (`evictReservedSecretFiles`). */
const secretFilesNotSetAside = (why: string) =>
  new LaunchStepFailedError({
    reason: "secret-files-not-set-aside",
    message: `a secret file under a directory sessions now save could not be taken out of it (${why}); the harness home was not moved, so nothing of it is saved`,
  });

const secretFilesRefusedWords = (refused: ReadonlyArray<SecretFileOutcome>) =>
  `${SECRET_FILES_SUMMARY_PREFIX} · ${refused.length} not written · ${refused
    .map((outcome) => `~/${outcome.path} · ${outcome.reason ?? "refused"}`)
    .join(" · ")}`;

/** Secret files: delivered into a workspace, and reserved paths cleared before. */
export interface SecretFilesDeliveryShape {
  /**
   * Before the harness home relocation runs over a home a secret file was delivered into: a
   * file at a path that has been reserved since (`.local/state/opencode` became a captured
   * directory on 2026-10-04) would otherwise move into the captured root with its directory,
   * and secret files are never captured. The home's own record names what Mend delivered
   * there. Each such file is removed while it still holds the bytes Mend wrote on a plain path;
   * anything else there (edited since, reached through a link) is moved whole to
   * `~/.mend/secret-files-set-aside/` in the executor's own home, never deleted, and the
   * session line says where. The record forgets each one that is gone from the path.
   *
   * Fails, and the caller refuses the relocation, when the record cannot be read or a file
   * cannot be taken out: starting anyway could capture a secret. A record that is another
   * workspace's names nothing here. Nothing to do on a fresh home, which has no record.
   */
  readonly evictReservedSecretFiles: (
    session: Session,
    workspace: WorkspaceRef,
  ) => Effect.Effect<undefined, LaunchStepFailedError>;
  /**
   * The owner's secret files (docs/adr/0010-secret-files.md, `secret-files.ts`), into the
   * workspace's own `$HOME` after the relocation and before the harness starts, in both
   * stores through exec: the home is the executor's disk, which no capture root covers. The
   * sealed set is read once per launch and unsealed here, the only place Mend holds the
   * bytes; the workspace proves each path is still a plain path in the home before writing.
   * Best-effort like skills: an agent without its files still starts, and the session line
   * says which were not written and why.
   */
  readonly deliverSecretFiles: (
    session: Session,
    workspace: WorkspaceRef,
    as?: PersonDelivery,
  ) => Effect.Effect<void, SealantPlatformError | SessionNotFoundError | WorkspaceFileError>;
}

/** Secret files: delivered into a workspace, and reserved paths cleared before. */
export class SecretFilesDelivery extends Context.Service<
  SecretFilesDelivery,
  SecretFilesDeliveryShape
>()("@mend/sessions/engine/provisioning/SecretFilesDelivery") {
  static readonly make: Effect.Effect<
    SecretFilesDeliveryShape,
    never,
    | SealantPlatformServices
    | SecretFilesRepo
    | DopplerRepo
    | SecretCipher
    | SessionWords
    | ExecutorPickups
  > = Effect.gen(function* () {
    const sealantProcesses = yield* SealantProcesses;
    const secretFiles = yield* SecretFilesRepo;
    const doppler = yield* DopplerRepo;
    const secretCipher = yield* SecretCipher;
    const { noteLaunchWords } = yield* SessionWords;
    const { mintPickup, execAsPerson, pickups } = yield* ExecutorPickups;

    /**
     * Before the harness home relocation runs over a home a secret file was delivered into: a
     * file at a path that has been reserved since (`.local/state/opencode` became a captured
     * directory on 2026-10-04) would otherwise move into the captured root with its directory,
     * and secret files are never captured. The home's own record names what Mend delivered
     * there. Each such file is removed while it still holds the bytes Mend wrote on a plain path;
     * anything else there (edited since, reached through a link) is moved whole to
     * `~/.mend/secret-files-set-aside/` in the executor's own home, never deleted, and the
     * session line says where. The record forgets each one that is gone from the path.
     *
     * Fails, and the caller refuses the relocation, when the record cannot be read or a file
     * cannot be taken out: starting anyway could capture a secret. A record that is another
     * workspace's names nothing here. Nothing to do on a fresh home, which has no record.
     */
    const evictReservedSecretFiles = Effect.fn("SessionEngine.evictReservedSecretFiles")(function* (
      session: Session,
      workspace: WorkspaceRef,
    ) {
      const read = yield* sealantProcesses
        .exec(workspace.id, secretFilesDeliveredExec)
        .pipe(
          Effect.mapError((error) => secretFilesNotSetAside(`the home's record: ${error.message}`)),
        );
      if (read.exitCode !== 0)
        return yield* secretFilesNotSetAside(`the home's record: exit ${read.exitCode}`);
      const recordText = read.stdout.trim();
      if (recordText === "") return;
      const json = yield* secretCipher
        .decrypt(recordText)
        .pipe(Effect.mapError(() => secretFilesNotSetAside("the home's record does not unseal")));
      const record = decodeSecretFilesRecord(json, workspace.id);
      if (record === null) return;
      const reserved = record.files.filter((file) => reservedSecretFileRoot(file.path) !== null);
      if (reserved.length === 0) return;
      const stamp = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      const result = yield* sealantProcesses
        .exec(workspace.id, secretFilesSetAsideExec(reserved, stamp))
        .pipe(Effect.mapError((error) => secretFilesNotSetAside(error.message)));
      const outcomes = parseSecretFileOutcomes(result.stdout);
      const done = new Map(
        outcomes
          .filter(
            (outcome) =>
              outcome.outcome === "removed" ||
              outcome.outcome === "absent" ||
              outcome.outcome === "moved",
          )
          .map((outcome) => [outcome.path, outcome] as const),
      );
      const next = record.files.filter((file) => !done.has(file.path));
      const nextRecord =
        next.length === 0
          ? null
          : yield* secretCipher
              .encrypt(encodeSecretFilesRecord({ workspaceId: workspace.id, files: next }))
              .pipe(Effect.orElseSucceed(() => null));
      yield* sealantProcesses
        .exec(workspace.id, secretFilesRecordExec(nextRecord))
        .pipe(Effect.ignore({ log: "Warn", message: "session engine: exec failed; skipped" }));
      for (const outcome of done.values()) {
        if (outcome.outcome !== "moved") continue;
        const words = `secret file ~/${outcome.path} · under a directory sessions now save · moved to ${outcome.movedTo ?? `~/${SECRET_FILES_SET_ASIDE}`}`;
        yield* Effect.logWarning(`session engine: ${words}`).pipe(
          Effect.annotateLogs({ sessionId: session.id, path: `~/${outcome.path}` }),
        );
        yield* noteLaunchWords(session.id, words).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      const left = reserved.filter((file) => !done.has(file.path));
      if (result.exitCode !== 0 || left.length > 0) {
        const failed = outcomes.filter((outcome) => outcome.outcome === "failed");
        return yield* secretFilesNotSetAside(
          failed.length > 0
            ? failed.map((outcome) => `~/${outcome.path}: ${outcome.reason ?? "failed"}`).join("; ")
            : `exit ${result.exitCode}: ${left.map((file) => `~/${file.path}`).join(", ")}`,
        );
      }
    });

    /**
     * The owner's secret files (docs/adr/0010-secret-files.md, `secret-files.ts`), into the
     * workspace's own `$HOME` after the relocation and before the harness starts, in both
     * stores through exec: the home is the executor's disk, which no capture root covers. The
     * sealed set is read once per launch and unsealed here, the only place Mend holds the
     * bytes; the workspace proves each path is still a plain path in the home before writing.
     * Best-effort like skills: an agent without its files still starts, and the session line
     * says which were not written and why.
     */
    const deliverSecretFiles = Effect.fn("SessionEngine.deliverSecretFiles")(function* (
      session: Session,
      workspace: WorkspaceRef,
      /**
       * A person's own files, into their own home, as them, through a ticket bound to them
       * (docs/adr/0016, decision 11), with their home's record read by `personRecordsExec`.
       */
      as?: PersonDelivery,
    ) {
      const person = as === undefined ? session.ownerUserId : as.person.accountId;
      if (person === null) return;
      const run = (argv: ReadonlyArray<string>) =>
        as === undefined
          ? sealantProcesses.exec(workspace.id, argv)
          : execAsPerson(workspace, as, argv);
      const sealed = yield* secretFiles.sealedForLaunch(person);
      // What an earlier delivery wrote into this home (`~/.mend/secret-files`, sealed with the
      // machine key and bound to this workspace, each file with its digest): a file the person
      // no longer keeps is removed, so a retained executor's next run does not read it. A record
      // that does not unseal, or is another workspace's, is nobody's word and says nothing.
      const recordText =
        as === undefined
          ? (yield* sealantProcesses.exec(workspace.id, secretFilesDeliveredExec)).stdout.trim()
          : (as.records.get("secret-files") ?? "").trim();
      const record =
        recordText === ""
          ? null
          : yield* secretCipher.decrypt(recordText).pipe(
              Effect.map((json) => decodeSecretFilesRecord(json, workspace.id)),
              Effect.orElseSucceed(() => null),
            );
      if (recordText !== "" && record === null) {
        yield* Effect.logWarning(
          "session engine: secret files · the home's record is not this workspace's, ignored",
        ).pipe(Effect.annotateLogs({ sessionId: session.id }));
      }
      const before = record?.files ?? [];
      const connection = yield* doppler.connection(person);
      if (sealed.length === 0 && before.length === 0 && connection === null) return;
      const unsealed = yield* Effect.forEach(
        sealed,
        (file) =>
          secretCipher.decrypt(file.sealedContents).pipe(
            Effect.map((base64) => ({
              path: file.path,
              bytes: new Uint8Array(Buffer.from(base64, "base64")),
            })),
            // Named by PATH only: a broken or rotated machine key must never print a file.
            Effect.mapError(
              () =>
                new WorkspaceFileError({
                  path: file.path,
                  message: `~/${file.path} could not be unsealed with this machine's key`,
                }),
            ),
          ),
        { concurrency: 1 },
      );
      if (connection !== null) {
        const selection =
          (yield* doppler.mappings(person)).find(
            (mapping) => mapping.projectId === session.projectId,
          ) ?? null;
        const token = yield* secretCipher.decrypt(connection.sealedToken).pipe(
          Effect.mapError(
            () =>
              new WorkspaceFileError({
                path: DOPPLER_CONFIG_PATH,
                message: "Doppler token could not be unsealed",
              }),
          ),
        );
        // Only the one pickup owns these bytes. No Doppler calls or CLI checks at launch.
        const contents = dopplerConfigContents(token, "/workspace/repo", selection);
        const existing = unsealed.findIndex((file) => file.path === DOPPLER_CONFIG_PATH);
        if (existing !== -1) unsealed.splice(existing, 1);
        unsealed.push({ path: DOPPLER_CONFIG_PATH, bytes: new TextEncoder().encode(contents) });
      }
      const plan = planSecretFiles(unsealed);
      const outcomes: Array<SecretFileOutcome> = [...plan.refused];
      // One delivery's own staging names, and its staging files gone whatever ends it early.
      const stamp = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      const paths = plan.files.map((file) => file.path);
      // One exec for every file, carrying a pickup ticket and the paths, never a byte: the
      // platform keeps every exec's argv for good. The exec redeems the ticket over the session
      // channel; the ticket dies with the exec, redeemed or not.
      if (paths.length > 0) {
        const ticket = yield* mintPickup("secret-files", session, person, workspace, plan.files);
        yield* Effect.gen(function* () {
          const result = yield* run(secretFilesPickupExec(paths, stamp, ticket));
          outcomes.push(...parseSecretFileOutcomes(result.stdout));
          if (result.exitCode !== 0) {
            return yield* new WorkspaceFileError({
              path: "~",
              message: `exit ${result.exitCode}: ${result.stderr.trim()}`,
            });
          }
        }).pipe(
          Effect.ensuring(Effect.sync(() => pickups.discard(ticket))),
          Effect.onExit((exit) =>
            Exit.isSuccess(exit)
              ? Effect.void
              : run(secretFilesCleanupExec(paths, stamp)).pipe(
                  Effect.ignore({ log: "Warn", message: "session engine: run failed; skipped" }),
                ),
          ),
        );
      }
      // A planned path the workspace said nothing about was not written: said so, not lost.
      const answered = new Set(outcomes.map((outcome) => outcome.path));
      for (const file of plan.files) {
        if (!answered.has(file.path)) {
          outcomes.push({
            path: file.path,
            outcome: "refused",
            reason: "the workspace gave no word of it",
          });
        }
      }
      // A file delivered before and no longer kept goes, when it still holds the bytes Mend
      // wrote; one still kept but refused this time stays recorded, so a later delivery can
      // still remove it, and so does one whose removal was refused.
      const digests = new Map(
        plan.files.map((file) => [
          file.path,
          createHash("sha256").update(file.bytes).digest("hex"),
        ]),
      );
      const stale = before.filter((file) => !digests.has(file.path));
      if (stale.length > 0) {
        const removed = yield* run(secretFilesRemoveExec(stale, true));
        outcomes.push(...parseSecretFileOutcomes(removed.stdout));
      }
      const written = new Set(
        outcomes.filter((outcome) => outcome.outcome === "written").map((o) => o.path),
      );
      const removalRefused = new Set(
        outcomes.filter((outcome) => outcome.outcome === "kept").map((o) => o.path),
      );
      const next: SecretFilesRecord["files"] = [
        ...plan.files.flatMap((file) =>
          written.has(file.path)
            ? [{ path: file.path, sha256: digests.get(file.path) ?? "" }]
            : before.filter((old) => old.path === file.path),
        ),
        ...stale.filter((file) => removalRefused.has(file.path)),
      ];
      const nextRecord =
        next.length === 0
          ? null
          : yield* secretCipher
              .encrypt(encodeSecretFilesRecord({ workspaceId: workspace.id, files: next }))
              .pipe(Effect.orElseSucceed(() => null));
      yield* run(secretFilesRecordExec(nextRecord)).pipe(
        Effect.ignore({ log: "Warn", message: "session engine: run failed; skipped" }),
      );
      for (const outcome of foldSecretFileOutcomes(outcomes)) {
        yield* (
          outcome.outcome === "refused"
            ? Effect.logWarning("session engine: secret file · not written")
            : Effect.logInfo(`session engine: secret file · ${outcome.outcome}`)
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            path: `~/${outcome.path}`,
            ...(outcome.reason === undefined ? {} : { reason: outcome.reason }),
          }),
        );
      }
      const refused = foldSecretFileOutcomes(outcomes).filter(
        (outcome) => outcome.outcome === "refused",
      );
      if (refused.length > 0) yield* noteLaunchWords(session.id, secretFilesRefusedWords(refused));
    });

    return SecretFilesDelivery.of({ evictReservedSecretFiles, deliverSecretFiles });
  });
  static readonly layerNoDeps: Layer.Layer<
    SecretFilesDelivery,
    never,
    | SealantPlatformServices
    | SecretFilesRepo
    | DopplerRepo
    | SecretCipher
    | SessionWords
    | ExecutorPickups
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SecretFilesDelivery,
    never,
    | WorktreesRepo
    | SessionLaunchRecordsRepo
    | UserGitAuthorRepo
    | SessionChannelTokensRepo
    | SecretFilesRepo
    | DopplerRepo
    | SecretCipher
    | (
        | SealantPlatformServices
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | SessionsRepo
        | NetworkConfig
        | CaptureDrainPolicy
        | ResourceRuntime
      )
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionLifecycleRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(SessionWords.layer, ExecutorPickups.layer))),
  );
}
