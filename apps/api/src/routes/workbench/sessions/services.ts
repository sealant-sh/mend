import {
  StoreFailure,
  MendApi,
  CurrentUser,
  NotFound,
  SessionNotLive,
  ServiceSetupFailed,
  ServiceStartUnderWay,
  ProcessLogPage,
} from "@mend/api-contracts";
import {
  WorktreesRepo,
  SessionLaunchRecordsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  SessionsRepo,
  ServiceForwardsRepo,
  ServiceObservationsRepo,
} from "@mend/db";
import { observedSupport, runtimeSupportFor, reservedPortRefusal } from "@mend/domain";
import { type Session, ServiceView, resolveServiceEndpoints } from "@mend/domain/workbench";
import { WorkspaceRuntimesReport, SealantProcesses, asSealantUser } from "@mend/sealant";
import { TerminalActions, ServiceActions, WorkspaceCaller } from "@mend/sessions";
import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";
import { CurrentEmbed } from "../../../embed-scope.ts";
import { engineFailureAsStoreFailure } from "../../../engine-failure.ts";
import { SessionSteering, requireOwnerRuns } from "../../../session-steering.ts";
import { recordControl } from "./shared.ts";

/** The sessions group's processes: shells, services and their recipes, declarations and logs. */

/**
 * Refuse a Service on a port the runtime this session's worktree runs on holds for itself, with
 * the reason. The worktree keeps the runtime it was created on, whatever its organization chose
 * since. An unread report refuses nothing.
 */
const refuseReservedSessionPort = (session: Session, port: number) =>
  Effect.gen(function* () {
    const worktree = yield* (yield* WorktreesRepo).byId(session.worktreeId).pipe(Effect.orDie);
    const reading = yield* (yield* WorkspaceRuntimesReport).read();
    const support = observedSupport(runtimeSupportFor(reading, worktree.sessionRuntime));
    const refusal = support === null ? null : reservedPortRefusal(support, port);
    if (refusal !== null) return yield* new StoreFailure({ message: refusal });
  });

export const listProcessesHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listProcesses",
  ({ params }) =>
    Effect.gen(function* () {
      const processes = yield* SessionProcessesRepo;
      yield* (yield* ProjectAccess).session(params.id);
      return yield* processes.listForSession(params.id);
    }),
);

/** The session's launch log, under the same rule as reading the session: one it can't see is 404. */
export const launchLogHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "launchLog",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      return yield* (yield* SessionLaunchRecordsRepo).launchLogOf(params.id);
    }),
);

export const openShellHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "openShell",
  ({ params }) =>
    Effect.gen(function* () {
      // A shell runs on whatever login the workspace holds, so it is the owner's even while
      // control is shared (docs/adr/0013, "Shells are the owner's").
      const steering = yield* SessionSteering;
      yield* steering.owned(params.id);
      const terminalActions = yield* TerminalActions;
      // In a person-layout executor the shell runs as whoever opened it (docs/adr/0016).
      const caller = yield* CurrentUser;
      const shell = yield* terminalActions.openShell(params.id, caller.user.id).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.fail(new NotFound({ id: params.id }))),
        Effect.catchTag("LegacyBenchReadOnlyError", () =>
          Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
        ),
        Effect.catchTag("SessionNotLiveError", () =>
          Effect.fail(new SessionNotLive({ id: params.id })),
        ),
        engineFailureAsStoreFailure,
      );
      yield* recordControl(params.id, "shell-open", shell.id);
      return shell;
    }),
);

export const stopShellHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "stopShell",
  ({ params }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.process(params.id);
      const terminalActions = yield* TerminalActions;
      return yield* terminalActions
        .stopShell(params.id)
        .pipe(
          Effect.catchTag("ShellProcessNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
        );
    }),
);

export const renameShellHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "renameShell",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.process(params.id);
      const terminalActions = yield* TerminalActions;
      return yield* terminalActions.renameShell(params.id, payload.label).pipe(
        Effect.catchTag("ShellProcessNotFoundError", () =>
          Effect.fail(new NotFound({ id: params.id })),
        ),
        Effect.catchTag("ShellLabelError", (error) =>
          Effect.fail(new StoreFailure({ message: error.message })),
        ),
      );
    }),
);

export const addServiceHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "addService",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* refuseReservedSessionPort(yield* steering.session(params.id), payload.port);
      const serviceActions = yield* ServiceActions;
      return yield* serviceActions
        .addService(params.id, payload.port, payload.name, payload.protocol, payload.browserScheme)
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("LegacyBenchReadOnlyError", () =>
            Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
          ),
          Effect.catchTag("SessionNotLiveError", () =>
            Effect.fail(new SessionNotLive({ id: params.id })),
          ),
          engineFailureAsStoreFailure,
        );
    }),
);

export const runServiceHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "runService",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      // Any argv, on whatever login the workspace holds: the owner's alone (docs/adr/0013).
      const session = yield* steering.session(params.id);
      yield* requireOwnerRuns(session, "command");
      yield* refuseReservedSessionPort(session, payload.port);
      const serviceActions = yield* ServiceActions;
      const caller = yield* CurrentUser;
      return yield* serviceActions
        .runService(
          params.id,
          payload.argv,
          payload.port,
          payload.name,
          payload.protocol,
          payload.browserScheme,
          { kind: "person", userId: caller.user.id },
          payload.startId,
        )
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("LegacyBenchReadOnlyError", () =>
            Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
          ),
          Effect.catchTag("SessionNotLiveError", () =>
            Effect.fail(new SessionNotLive({ id: params.id })),
          ),
          engineFailureAsStoreFailure,
          Effect.catchTags({
            ServiceStartError: (error) => Effect.fail(new StoreFailure({ message: error.message })),
          }),
        );
    }),
);

export const runServiceRecipeHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "runServiceRecipe",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      // A recipe is a command, and the worktree's copy (which a turn may edit) wins.
      yield* requireOwnerRuns(yield* steering.session(params.id), "command");
      const serviceActions = yield* ServiceActions;
      const caller = yield* CurrentUser;
      return yield* serviceActions
        .runServiceRecipe(
          params.id,
          payload.name,
          { kind: "person", userId: caller.user.id },
          payload.startId,
          { setupAgain: payload.setup === "always" },
        )
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("LegacyBenchReadOnlyError", () =>
            Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
          ),
          Effect.catchTag("SessionNotLiveError", () =>
            Effect.fail(new SessionNotLive({ id: params.id })),
          ),
          engineFailureAsStoreFailure,
          Effect.catchTags({
            ServiceStartError: (error) =>
              Effect.fail(
                error.setupFailed === undefined
                  ? new StoreFailure({ message: error.message })
                  : new ServiceSetupFailed({ message: error.message, setup: error.setupFailed }),
              ),
            ServiceStartUnderWayError: (error) =>
              Effect.fail(new ServiceStartUnderWay({ message: error.message })),
          }),
        );
    }),
);

export const listRecipesHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listRecipes",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      // The session's own worktree copy wins — an agent's edit counts. The engine reads it
      // beside the worktree when co-located, else from the session's live workspace.
      const serviceActions = yield* ServiceActions;
      return yield* serviceActions.listServiceRecipes(session.id).pipe(
        engineFailureAsStoreFailure,
        Effect.catchTags({
          SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
          ProjectNotFoundError: () => Effect.fail(new NotFound({ id: session.projectId })),
        }),
      );
    }),
);

export const serviceStartHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "serviceStart",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      const progress = yield* (yield* ServiceActions)
        .serviceStartProgress(session.id, params.startId)
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
        );
      if (progress === null) return yield* new NotFound({ id: params.startId });
      return progress;
    }),
);

export const declarationsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "declarations",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      return yield* (yield* ServiceActions).serviceDeclarations(session.id).pipe(
        engineFailureAsStoreFailure,
        Effect.catchTags({
          SessionNotFoundError: () => Effect.fail(new NotFound({ id: params.id })),
          ProjectNotFoundError: () => Effect.fail(new NotFound({ id: session.projectId })),
        }),
      );
    }),
);

export const listServicesHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listServices",
  ({ query }) =>
    Effect.gen(function* () {
      const services = yield* ServicesRepo;
      const sessions = yield* SessionsRepo;
      const processes = yield* SessionProcessesRepo;
      const forwards = yield* ServiceForwardsRepo;
      const observations = yield* ServiceObservationsRepo;
      const access = yield* ProjectAccess;
      // Drop what the caller cannot see before any forward or observation is read. An embed grant
      // (docs/adr/0031) sees its own session's Services only.
      const visible = new Set<string>((yield* access.visibleProjects()).map((row) => row.id));
      const embed = yield* CurrentEmbed;
      const all = yield* services.listAll();
      const rows: Array<(typeof all)[number]> = [];
      for (const service of all) {
        if (embed !== null && service.sessionId !== embed.sessionId) continue;
        const owner = yield* sessions
          .byId(service.sessionId)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (owner !== null && visible.has(owner.projectId)) rows.push(service);
      }
      const views = yield* Effect.forEach(rows, (service) =>
        Effect.gen(function* () {
          const attempts = yield* processes.listForService(service.id);
          const currentForward =
            service.currentForwardId === null
              ? null
              : yield* forwards.byId(service.currentForwardId);
          const previousForward =
            currentForward === null || currentForward.supersedesForwardId === null
              ? null
              : yield* forwards.byId(currentForward.supersedesForwardId);
          const latestObservation = yield* observations.latestForService(service.id);
          const session = yield* sessions.byId(service.sessionId).pipe(Effect.orDie);
          return new ServiceView({
            service,
            attempts,
            currentForward,
            previousForward,
            latestObservation,
            workspaceExpiresAt: session.workspaceExpiresAt,
            workspaceTtlRenewedAt: session.workspaceTtlRenewedAt,
            workspaceTtlRenewalFailedAt: session.workspaceTtlRenewalFailedAt,
            workspaceTtlRenewalError: session.workspaceTtlRenewalError,
            endpoints: resolveServiceEndpoints(service, currentForward),
            previousEndpoints: resolveServiceEndpoints(service, previousForward),
          });
        }),
      );
      if (query.all !== undefined) return views;
      return views.filter(
        (view) =>
          view.attempts.some((attempt) => attempt.exitedAt === null) ||
          view.currentForward?.state === "binding" ||
          view.currentForward?.state === "bound",
      );
    }),
);

export const processLogsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "processLogs",
  ({ params, query }) =>
    Effect.gen(function* () {
      const sealantProcesses = yield* SealantProcesses;
      const workspaces = yield* WorkspaceCaller;
      const { process: row, session } = yield* (yield* ProjectAccess).process(params.id);
      if (row.sealantSessionId === null) {
        return yield* new StoreFailure({
          message:
            "This process has no interactive-session pointer, so its PTY logs are unaddressed.",
        });
      }
      const from = query.from ?? "0";
      const limit = query.limit ?? "256";
      if (!/^(0|[1-9]\d*)$/.test(from)) {
        return yield* new StoreFailure({ message: `Invalid decimal log cursor: ${from}` });
      }
      if (!/^[1-9]\d*$/.test(limit) || BigInt(limit) > 1_000n) {
        return yield* new StoreFailure({ message: `Invalid log page limit: ${limit}` });
      }
      // Read as the session's owner, and the PTY's output as its workspace's creator: a joined
      // session's processes run in another person's executor (`WorkspaceCaller`).
      const page = yield* sealantProcesses
        .sessionOutput(row.sealantSessionId, { from, limit })
        .pipe(
          workspaces.observe(row.sealantWorkspaceId),
          asSealantUser(session.ownerUserId),
          Effect.mapError((error) => new StoreFailure({ message: error.message })),
        );
      return new ProcessLogPage({
        processId: row.id,
        sealantSessionId: row.sealantSessionId,
        sealantRunId: row.sealantRunId,
        requestedFrom: from,
        firstSequence: page.chunks[0]?.sequence ?? null,
        lastSequence: page.chunks.at(-1)?.sequence ?? null,
        nextFrom: page.nextFrom,
        status: page.status,
        chunks: page.chunks,
        telemetryLoss: "unknown" as const,
        telemetryNote:
          "Sealant does not report retained-range loss for interactive-session output.",
      });
    }),
);

export const restartServiceHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "restartService",
  ({ params }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.service(params.id);
      const serviceActions = yield* ServiceActions;
      const caller = yield* CurrentUser;
      return yield* serviceActions
        .restartService(params.id, { kind: "person", userId: caller.user.id })
        .pipe(
          Effect.catchTag("ServiceNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          engineFailureAsStoreFailure,
          Effect.catchTags({
            ServiceStartError: (error) => Effect.fail(new StoreFailure({ message: error.message })),
          }),
        );
    }),
);

export const stopServiceHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "stopService",
  ({ params }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.service(params.id);
      const serviceActions = yield* ServiceActions;
      const caller = yield* CurrentUser;
      return yield* serviceActions
        .stopService(params.id, { kind: "person", userId: caller.user.id })
        .pipe(
          Effect.catchTag("ServiceNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
        );
    }),
);
