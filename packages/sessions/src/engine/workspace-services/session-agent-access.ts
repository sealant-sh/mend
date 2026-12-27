import {
  type SessionNotFoundError,
  SessionsRepo,
  ProjectRepositories,
  ProjectsRepo,
  OrganizationMembersRepo,
  DopplerRepo,
  type OrganizationSettingsRepo,
  type SessionLifecycleRepo,
  type SessionLaunchRecordsRepo,
} from "@mend/db";
import { type SessionId, type ProjectId } from "@mend/domain";
import {
  type SessionProcess,
  dopplerTokenIssue,
  dopplerSelectionIssue,
  canTypeInTerminal,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { type SealantPlatformServices } from "@mend/sealant";
import { SecretCipher, type DeploymentConfig } from "@mend/store";
import { Effect, Schema, Redacted, Context, Layer } from "effect";

import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { CHANNEL_OWNER_RUNS } from "../../channel-identity.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { HelperRequestRefused } from "../../session-socket.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";

/** What a session's agent may reach through its socket: the project's Doppler secrets, a command as a person, and the login its workspace launched with. */
export interface SessionAgentAccessShape {
  readonly sessionDoppler: (
    sessionId: SessionId,
    actor: string | null,
    input: unknown,
  ) => Effect.Effect<
    | {
        projects: { id: ProjectId; name: string; originUrl: string | null }[];
        connected?: never;
        removed?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        connected: boolean;
        projects?: never;
        removed?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        removed: boolean;
        projects?: never;
        connected?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        projectName: string;
        current: boolean;
        dopplerProject: string;
        config: string;
        projects?: never;
        connected?: never;
        removed?: never;
        name?: never;
        updatedAt?: never;
        mappings?: never;
      }
    | {
        connected: boolean;
        name: null;
        updatedAt: Date | null;
        mappings: {
          projectName: string;
          dopplerProject: string;
          config: string;
          projectId: ProjectId;
        }[];
        projects?: never;
        removed?: never;
      },
    HelperRequestRefused
  >;
  /** Only the session's owner runs a command in its workspace (docs/adr/0013). */
  readonly mayRunCommand: (
    sessionId: SessionId,
    actor: string | null,
  ) => Effect.Effect<void, HelperRequestRefused | SessionNotFoundError>;
  /** Whose login a surviving protocol process's workspace launched with (docs/adr/0013). */
  readonly launchLoginOfProcess: (protocolProcess: SessionProcess) => Effect.Effect<string | null>;
}

/** What a session's agent may reach through its socket: the project's Doppler secrets, a command as a person, and the login its workspace launched with. */
export class SessionAgentAccess extends Context.Service<
  SessionAgentAccess,
  SessionAgentAccessShape
>()("@mend/sessions/engine/workspace-services/SessionAgentAccess") {
  static readonly make: Effect.Effect<
    SessionAgentAccessShape,
    never,
    | DopplerRepo
    | SecretCipher
    | SessionWords
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const sessions = yield* SessionsRepo;
    const doppler = yield* DopplerRepo;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const organizations = yield* OrganizationMembersRepo;
    const secretCipher = yield* SecretCipher;
    const { launchLoginOfWorkspace } = yield* SessionWords;

    /**
     * What a session's in-workspace socket serves — every closure scoped to
     * that one session; ownership guards make cross-session ids a 404-shaped
     * error rather than a capability.
     */
    /**
     * The closures, as `actor` asks (docs/adr/0016, decision 4): null is the workspace itself
     * (its socket, or its launch's own token in a shared executor), which acts as the session's
     * owner, as before. A person's token makes `actor` that person: git signs as them, a
     * command runs only if they may run one in the session and then runs as them, and `mend
     * land` lands only for the change's owner.
     */
    const dopplerRequest = Schema.Struct({
      action: Schema.Literals(["status", "connect", "disconnect", "use", "projects"]),
      token: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
      project: Schema.optionalKey(Schema.String),
      dopplerProject: Schema.optionalKey(Schema.String),
      config: Schema.optionalKey(Schema.String),
    });

    const sessionDoppler = (sessionId: SessionId, actor: string | null, input: unknown) =>
      Effect.gen(function* () {
        const parsed = Schema.decodeUnknownExit(dopplerRequest)(input);
        if (parsed._tag === "Failure")
          return yield* Effect.fail(
            new HelperRequestRefused({ message: "Invalid Doppler request" }),
          );
        const request = parsed.value;
        const session = yield* sessions.byId(sessionId).pipe(Effect.orDie);
        const person = actor ?? session.ownerUserId;
        if (person === null)
          return yield* Effect.fail(
            new HelperRequestRefused({ message: "Doppler requires your own account" }),
          );
        const project = yield* projects.byId(session.projectId).pipe(Effect.orDie);
        const role = yield* organizations.roleOf(project.organizationId, person);
        if (role === null)
          return yield* Effect.fail(
            new HelperRequestRefused({ message: "Project is not available" }),
          );
        const visible = (yield* projects.listForOrganization(project.organizationId)).filter(
          (row) => row.visibility === "shared" || row.createdByUserId === person,
        );
        if (request.action === "projects") {
          const repositories = yield* projectRepositories.firstOfEach(visible.map((row) => row.id));
          return {
            projects: visible.map((row) => ({
              id: row.id,
              name: row.name,
              originUrl: repositories.get(row.id)?.originUrl ?? null,
            })),
          };
        }
        if (request.action === "connect") {
          if (request.token === undefined)
            return yield* Effect.fail(
              new HelperRequestRefused({ message: "A Doppler token is required" }),
            );
          const issue = dopplerTokenIssue(Redacted.value(request.token));
          if (issue !== null)
            return yield* Effect.fail(new HelperRequestRefused({ message: issue }));
          const sealed = yield* secretCipher
            .encrypt(Redacted.value(request.token))
            .pipe(
              Effect.mapError(
                () => new HelperRequestRefused({ message: "Doppler token could not be encrypted" }),
              ),
            );
          yield* doppler.save(person, sealed);
          return { connected: true };
        }
        if (request.action === "disconnect") return { removed: yield* doppler.disconnect(person) };
        const connection = yield* doppler.connection(person);
        if (request.action === "use") {
          if (connection === null)
            return yield* Effect.fail(
              new HelperRequestRefused({ message: "Connect Doppler first." }),
            );
          const target =
            request.project === undefined
              ? project
              : visible.find((row) => row.id === request.project || row.name === request.project);
          if (target === undefined || !visible.some((row) => row.id === target.id))
            return yield* Effect.fail(
              new HelperRequestRefused({ message: "Project is not available" }),
            );
          const selection = {
            dopplerProject: request.dopplerProject ?? "",
            config: request.config ?? "",
          };
          const issue = dopplerSelectionIssue(selection);
          if (issue !== null)
            return yield* Effect.fail(new HelperRequestRefused({ message: issue }));
          yield* doppler.use(person, target.id, selection);
          return {
            ...selection,
            projectName: target.name,
            current: target.id === session.projectId,
          };
        }
        const mappings = (yield* doppler.mappings(person)).flatMap((mapping) => {
          const target = visible.find((row) => row.id === mapping.projectId);
          return target === undefined ? [] : [{ ...mapping, projectName: target.name }];
        });
        return {
          connected: connection !== null,
          name: null,
          updatedAt: connection?.updatedAt ?? null,
          mappings,
        };
      });

    /** Only the session's owner runs a command in its workspace (docs/adr/0013). */
    const mayRunCommand = (sessionId: SessionId, actor: string | null) =>
      actor === null
        ? Effect.void
        : sessions
            .byId(sessionId)
            .pipe(
              Effect.flatMap((session) =>
                canTypeInTerminal(session, actor)
                  ? Effect.void
                  : Effect.fail(new HelperRequestRefused({ message: CHANNEL_OWNER_RUNS })),
              ),
            );

    /** Whose login a surviving protocol process's workspace launched with (docs/adr/0013). */
    const launchLoginOfProcess = Effect.fnUntraced(function* (protocolProcess: SessionProcess) {
      const session = yield* sessions
        .byId(protocolProcess.sessionId)
        .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
      if (session === null) return null;
      return yield* launchLoginOfWorkspace(session, protocolProcess.sealantWorkspaceId);
    });

    return SessionAgentAccess.of({ sessionDoppler, mayRunCommand, launchLoginOfProcess });
  });
  static readonly layerNoDeps: Layer.Layer<
    SessionAgentAccess,
    never,
    | DopplerRepo
    | SecretCipher
    | SessionWords
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    SessionAgentAccess,
    never,
    | SessionLaunchRecordsRepo
    | DopplerRepo
    | SecretCipher
    | (
        | SealantPlatformServices
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
        | CaptureDrainPolicy
        | ResourceRuntime
      )
    | OrganizationMembersRepo
    | SessionLifecycleRepo
    | ProjectsRepo
    | ProjectRepositories
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(SessionWords.layer))));
}
