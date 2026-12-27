import * as path from "node:path";

import type { WorktreesRepo } from "@mend/db";
import {
  SkillsRepo,
  PiProfilesRepo,
  type SessionChannelTokensRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type McpServersRepo,
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type LinuxIdentitiesRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  ProjectRepositories,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import {
  type Project,
  type Session,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import { harnessHomePathOf, type SecretCipher, type DeploymentConfig } from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import { type CaptureRuntime } from "../../capture-runtime.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import {
  PERSON_SKILLS_MANIFEST,
  PERSON_SKILLS_DIGESTS,
  personSavedPathOf,
} from "../../person-deliveries.ts";
import {
  planPiProfile,
  materializePiProfile,
  preparePiProfileExec,
  piProfileKeptDir,
  piProfileFilesToWrite,
  PI_PROFILE_HOME_DIR,
  PI_PROFILE_SECRET_FILE,
} from "../../pi-profile.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import {
  mergeSkillLibraries,
  MANAGED_SKILLS_MANIFEST,
  MANAGED_SKILLS_DIGESTS,
  planSkills,
  parseManagedSkills,
  parseManagedSkillDigests,
  skillsKeptDir,
  vacateSkillsExec,
  parseSkillsVacateOutcomes,
  skillFilesToWrite,
  type SkillsVacateOutcome,
} from "../../skills.ts";
import { WorkspaceFileError } from "../../workspace-files.ts";
import { type PersonExec } from "../executors.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { type PersonDelivery } from "./person-in-executor.ts";
import { PersonalMcpDelivery } from "./personal-mcp.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/**
 * A pi session's harness home could not be made to hold its owner's profile, or none: the launch
 * stops rather than run pi on another person's profile, or on the owner's half delivered.
 */
const piProfileNotDelivered = (message: string) =>
  new LaunchStepFailedError({
    reason: "pi-profile-not-delivered",
    message: `the pi profile could not be set up for this session: ${message}`,
  });

/** A pi profile directory kept aside, or one that could not be cleared, is said once. */
const logPiProfileVacated = (sessionId: SessionId, outcomes: ReadonlyArray<SkillsVacateOutcome>) =>
  Effect.forEach(
    outcomes,
    (outcome) => {
      switch (outcome.outcome) {
        case "kept":
          return Effect.logInfo(
            "session engine: pi profile · the directory held something else and was kept aside",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, keptAt: outcome.detail }));
        case "error":
          return Effect.logWarning(
            "session engine: pi profile · the directory could not be cleared",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, code: outcome.detail }));
        default:
          return Effect.void;
      }
    },
    { discard: true },
  );

/** A skill directory kept aside, or one that could not be cleared, is said once. */
export const logSkillsVacated = (
  sessionId: SessionId,
  outcomes: ReadonlyArray<SkillsVacateOutcome>,
) =>
  Effect.forEach(
    outcomes,
    (outcome) => {
      switch (outcome.outcome) {
        case "kept":
          return Effect.logInfo(
            "session engine: skills · a replaced or retired skill directory was kept aside",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, keptAt: outcome.detail }));
        case "error":
          return Effect.logWarning(
            "session engine: skills · a directory could not be cleared",
          ).pipe(Effect.annotateLogs({ sessionId, dir: outcome.dir, code: outcome.detail }));
        default:
          return Effect.void;
      }
    },
    { discard: true },
  );

/** A person's skills and pi profile, delivered into a workspace. */
export interface SkillsDeliveryShape {
  /**
   * Capture mode's skills delivery: the same plan the co-located store writes beside the
   * mounted harness home (`skills.ts`), applied inside the live workspace's own. Best-effort
   * like the host write: a launch never fails over its skills. A directory that is not
   * exactly what Mend delivered there is moved aside, never deleted, and said so.
   */
  readonly deliverSkillsToWorkspace: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as?: PersonDelivery,
  ) => Effect.Effect<
    undefined,
    WorkspaceFileError | SealantPlatformError | HistoryAdmissionRefusedError
  >;
  /**
   * A pi session's harness home, made to hold its owner's freshly delivered profile, or none
   * (`preparePiProfileExec`, pi-profile.ts): in capture mode the harness home is the
   * worktree's, so the profile and settings there are whoever's session delivered last. What
   * is there is moved aside, never deleted, then the owner's profile is written. After the
   * relocation, so it lands where pi reads: beside the mounted harness home in the co-located
   * store, through exec in capture mode. Not best-effort: any failure stops the launch, since
   * pi would otherwise run on another person's profile, or on the owner's half delivered.
   */
  readonly deliverPiProfile: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    mcpOf: string | null,
    as?: PersonExec,
  ) => Effect.Effect<undefined, LaunchStepFailedError>;
}

/** A person's skills and pi profile, delivered into a workspace. */
export class SkillsDelivery extends Context.Service<SkillsDelivery, SkillsDeliveryShape>()(
  "@mend/sessions/engine/provisioning/SkillsDelivery",
) {
  static readonly make: Effect.Effect<
    SkillsDeliveryShape,
    never,
    | PersonalMcpDelivery
    | WorkspaceFiles
    | SealantPlatformServices
    | SkillsRepo
    | PiProfilesRepo
    | SessionPrincipals
    | ExecutorPickups
    | ProjectRepositories
  > = Effect.gen(function* () {
    const { withPersonalPiMcp } = yield* PersonalMcpDelivery;
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;

    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantProcesses = yield* SealantProcesses;
    const skillsRepo = yield* SkillsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const piProfiles = yield* PiProfilesRepo;
    const { capture } = yield* SessionPrincipals;
    const { execAsPerson } = yield* ExecutorPickups;

    /**
     * Capture mode's skills delivery: the same plan the co-located store writes beside the
     * mounted harness home (`skills.ts`), applied inside the live workspace's own. Best-effort
     * like the host write: a launch never fails over its skills. A directory that is not
     * exactly what Mend delivered there is moved aside, never deleted, and said so.
     */
    const deliverSkillsToWorkspace = Effect.fn("SessionEngine.deliverSkillsToWorkspace")(function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      /**
       * A person's own delivery (docs/adr/0016, Delivery 15): their library into their home
       * `R`, as them, with Mend's manifests and anything kept aside in their saved directory
       * `P` (`.claude/skills` is itself `P`'s, through its link), read from what one exec read.
       */
      as?: PersonDelivery,
    ) {
      const libraries = yield* skillsRepo.forLaunch(
        as === undefined ? session.ownerUserId : as.person.accountId,
        project.id,
      );
      const bundles = mergeSkillLibraries(libraries, {
        inheritUserSkills: project.inheritUserSkills,
      });
      const home = as === undefined ? HARNESS_HOME_MOUNT_PATH : as.places.home;
      const manifestPath =
        as === undefined
          ? path.posix.join(home, MANAGED_SKILLS_MANIFEST)
          : path.posix.join(as.places.saved, PERSON_SKILLS_MANIFEST);
      const digestsPath =
        as === undefined
          ? path.posix.join(home, MANAGED_SKILLS_DIGESTS)
          : path.posix.join(as.places.saved, PERSON_SKILLS_DIGESTS);
      const readText = (file: string) =>
        sealantProcesses
          .exec(workspace.id, ["cat", file])
          .pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout : null)));
      const plan = planSkills(
        parseManagedSkills(
          as === undefined
            ? yield* readText(manifestPath)
            : (as.records.get("skills-manifest") ?? null),
        ),
        bundles,
        parseManagedSkillDigests(
          as === undefined
            ? yield* readText(digestsPath)
            : (as.records.get("skills-digests") ?? null),
        ),
      );
      if (plan === null) return;
      const inHome = (relative: string) => path.posix.join(home, relative);
      const kept =
        as === undefined
          ? skillsKeptDir(new Date(clock.currentTimeMillisUnsafe()))
          : path.posix.join(
              as.places.saved,
              personSavedPathOf(skillsKeptDir(new Date(clock.currentTimeMillisUnsafe()))),
            );
      const vacate = vacateSkillsExec(home, kept, plan);
      const prepared = yield* as === undefined
        ? sealantProcesses.exec(workspace.id, vacate)
        : execAsPerson(workspace, as, vacate);
      const vacated = parseSkillsVacateOutcomes(prepared.stdout);
      yield* logSkillsVacated(session.id, vacated);
      if (prepared.exitCode !== 0) {
        return yield* new WorkspaceFileError({
          path: home,
          message: `exit ${prepared.exitCode}: ${prepared.stderr.trim()}`,
        });
      }
      const encoder = new TextEncoder();
      yield* writeWorkspaceFiles(
        session,
        workspace,
        [
          ...skillFilesToWrite(plan, vacated).map((file) => ({
            path: inHome(file.path),
            bytes: encoder.encode(file.contents),
          })),
          { path: manifestPath, bytes: encoder.encode(plan.manifest) },
          { path: digestsPath, bytes: encoder.encode(plan.digests) },
        ],
        "workspace-files",
        as,
      );
    });

    /**
     * A pi session's harness home, made to hold its owner's freshly delivered profile, or none
     * (`preparePiProfileExec`, pi-profile.ts): in capture mode the harness home is the
     * worktree's, so the profile and settings there are whoever's session delivered last. What
     * is there is moved aside, never deleted, then the owner's profile is written. After the
     * relocation, so it lands where pi reads: beside the mounted harness home in the co-located
     * store, through exec in capture mode. Not best-effort: any failure stops the launch, since
     * pi would otherwise run on another person's profile, or on the owner's half delivered.
     */
    const deliverPiProfile = Effect.fnUntraced(function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      /** Whose own MCP servers the profile's `mcp.json` gets (`mcpPersonOf`); null: none. */
      mcpOf: string | null,
      /** A person's own pi profile, into their own home, as them (docs/adr/0016, Delivery 15). */
      as?: PersonExec,
    ) {
      if (session.harness !== "pi") return;
      const owner = as === undefined ? session.ownerUserId : as.person.accountId;
      const saved = owner === null ? null : yield* piProfiles.forUser(owner);
      const profile =
        saved === null ? null : planPiProfile({ digest: saved.profile.digest, files: saved.files });
      const plan =
        profile === null ? profile : yield* withPersonalPiMcp(profile, mcpOf, project.id);
      if (capture === null) {
        const repository = yield* projectRepositories.ofProject(project);
        const outcomes = yield* materializePiProfile(
          harnessHomePathOf(repository.storePath, session.id),
          plan,
        ).pipe(Effect.mapError((error) => piProfileNotDelivered(error.message)));
        yield* logPiProfileVacated(session.id, outcomes);
        return;
      }
      // A person's profile lives in their home `R`, which is never saved: their keys
      // (`mcp.json`) never reach their saved directory.
      const home = as === undefined ? HARNESS_HOME_MOUNT_PATH : as.places.home;
      const prepare = preparePiProfileExec(
        home,
        piProfileKeptDir(new Date(clock.currentTimeMillisUnsafe())),
        plan,
      );
      const prepared = yield* (
        as === undefined
          ? sealantProcesses.exec(workspace.id, prepare)
          : execAsPerson(workspace, as, prepare)
      ).pipe(Effect.mapError((error) => piProfileNotDelivered(error.message)));
      const vacated = parseSkillsVacateOutcomes(prepared.stdout);
      yield* logPiProfileVacated(session.id, vacated);
      if (prepared.exitCode !== 0) {
        return yield* piProfileNotDelivered(`exit ${prepared.exitCode}: ${prepared.stderr.trim()}`);
      }
      if (plan === null) return;
      // The profile can hold the person's keys (`mcp.json`'s headers, env and client secrets;
      // settings and extensions may too), so none of it rides argv: the pickup writer. The
      // `mcp.json` is written 0600, never through a link.
      yield* writeWorkspaceFiles(
        session,
        workspace,
        piProfileFilesToWrite(plan, vacated).map((file) => ({
          path: path.posix.join(home, file.path),
          bytes: file.bytes,
          secret: file.path === path.posix.join(PI_PROFILE_HOME_DIR, PI_PROFILE_SECRET_FILE),
        })),
        "pi-profile",
        as,
      ).pipe(Effect.mapError((error) => piProfileNotDelivered(error.message)));
    });

    return SkillsDelivery.of({ deliverSkillsToWorkspace, deliverPiProfile });
  });
  static readonly layerNoDeps: Layer.Layer<
    SkillsDelivery,
    never,
    | PersonalMcpDelivery
    | WorkspaceFiles
    | SealantPlatformServices
    | SkillsRepo
    | PiProfilesRepo
    | SessionPrincipals
    | ExecutorPickups
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SkillsDelivery,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | SkillsRepo
    | PiProfilesRepo
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | SecretCipher
    | McpServersRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | LinuxIdentitiesRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorPickups.layer,
          WorkspaceFiles.layer,
          PersonalMcpDelivery.layer,
          SessionPrincipals.layer,
        ),
      ),
    ),
  );
}
