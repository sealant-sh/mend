import {
  AccessKeyRefused,
  accessKeyIdOf,
  AuthMiddleware,
  BriefDetail,
  AccountRejected,
  type ConnectedAccount,
  CurrentUser,
  deviceIdOf,
  SealantUnavailable,
  HealthStatus,
  InstanceView,
  InvalidMessageSettings,
  InvalidSettleSettings,
  IssueDetail,
  LossReportView,
  LossSpanView,
  MendApi,
  NotFound,
  OperatorPersonCredentialOnly,
  PersonCredentialOnly,
  PushNeedsPairedDevice,
  RegisteredDevice,
  RunCommandView,
  RunDetail,
  RunSourceView,
  TraceEntryView,
  TracePage,
  Unauthorized,
  EmbedAllowed,
} from "@mend/api-contracts";
import { Auth, bearsEmbedGrant } from "@mend/auth";
import {
  BriefCommentsRepo,
  BriefsRepo,
  ChangesRepo,
  CurrentAccessKey,
  GithubLoginsRepo,
  IssuesRepo,
  NotificationSettingsRepo,
  PushDevicesRepo,
  RunsRepo,
  UserAgentLoginsRepo,
  MessageSettingsRepo,
  SettleSettingsRepo,
  UserEvents,
  UsersRepo,
  SessionEmbedsRepo,
} from "@mend/db";
import type { RunId } from "@mend/domain";
import { MessageSettings, narrowCredential, SettleSettings } from "@mend/domain/workbench";
import { JobRunner } from "@mend/jobs";
import { embedGrantOf } from "@mend/network/embed-credential";
import {
  asSealantUser,
  SealantClients,
  SealantIdentity,
  SealantPlatformError,
  SealantPrincipal,
  takesApiKeyLogins,
  withSealantRequestPriority,
  SealantControlPlane,
  SealantRuns,
} from "@mend/sealant";
import { DeploymentConfig, SecretCipher, StoreConfig } from "@mend/store";
import { Config, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";
import * as Context from "effect/Context";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../access.ts";
import { BoatKeyFullChecks } from "../boat-key-full-checks.ts";
import { CurrentEmbed } from "../embed-scope.ts";
import { ExposureConfig } from "../exposure.ts";
import { loginOf } from "../github-identity.ts";
import { instanceIdOf } from "../instance-id.ts";
import { RemovalFenceLayer } from "../removal-refusal.ts";
import { TenancyConfig } from "../tenancy.ts";
import { AccessKeysHandlers } from "./access-keys.ts";
import {
  AccessPoliciesHandlers,
  ProjectAccessPolicyHandlers,
  WorktreeAccessPolicyHandlers,
} from "./access-policies.ts";
import { AgentMemoryHandlers } from "./agent-memory.ts";
import { BoatKeyHandlers, PersonBoatKeyHandlers } from "./boat-key.ts";
import { ConversationsHandlers } from "./conversations.ts";
import { DevicePairingHandlers } from "./devices.ts";
import { DopplerHandlers } from "./doppler.ts";
import { ExecutorHandlers } from "./executor.ts";
import { FoldersHandlers } from "./folders.ts";
import { GithubHandlers } from "./github.ts";
import { HandoffsHandlers } from "./handoffs.ts";
import { HarnessModelsHandlers } from "./harness-models.ts";
import { JiraHandlers } from "./jira.ts";
import { LandingsHandlers } from "./landing.ts";
import { LinearHandlers } from "./linear.ts";
import { LocalTicketsHandlers } from "./local-tickets.ts";
import { ProjectLocalWorktreesHandlers } from "./local-worktrees.ts";
import { MachineHandlers, ServerBoatKeyHandlers } from "./machine.ts";
import { McpAppsHandlers } from "./mcp-apps.ts";
import { McpServersHandlers } from "./mcp-servers.ts";
import { NodesHandlers } from "./nodes.ts";
import { OperatorHandlers } from "./operator.ts";
import {
  AccountOrganizationsHandlers,
  InvitationsHandlers,
  OrganizationHandlers,
} from "./organization.ts";
import { PageViewHandlers, PagesHandlers } from "./pages.ts";
import { PersonSettingsHandlers } from "./person-settings.ts";
import { PiProfileHandlers } from "./pi-profile.ts";
import { PreviewsHandlers } from "./previews.ts";
import { ProofArtifactsHandlers } from "./proof-artifacts.ts";
import { PullRequestMergeHandlers } from "./pull-request-merge.ts";
import { PullRequestsHandlers } from "./pull-requests.ts";
import { QueuedSessionsHandlers } from "./queued-sessions.ts";
import { ResourcesHandlers } from "./resources.ts";
import { SavedLayoutsHandlers } from "./saved-layouts.ts";
import { ScreensHandlers } from "./screens.ts";
import { SecretFilesHandlers } from "./secret-files.ts";
import { SessionEmbedExchangeHandlers, SessionEmbedsHandlers } from "./session-embeds.ts";
import { SessionStartsHandlers } from "./session-starts.ts";
import { SkillsHandlers } from "./skills.ts";
import { SlackHandlers } from "./slack.ts";
import { UpgradeTicketExchangeHandlers, UpgradeTicketsHandlers } from "./upgrade-tickets.ts";
import {
  DotfilesHandlers,
  GitKeysHandlers,
  ProjectClusterBindingsHandlers,
  ProjectEnvironmentHandlers,
  ProjectMountsHandlers,
  ProjectLinksHandlers,
  ProjectRepositoriesHandlers,
  ProjectSecretsHandlers,
  ProjectRecipesHandlers,
  ProjectsHandlers,
  ReferencesHandlers,
  SessionChangesHandlers,
  SessionsHandlers,
  SettingsHandlers,
} from "./workbench.ts";
import { WorkspaceSshHandlers } from "./workspace-ssh.ts";
import { WorktreesHandlers } from "./worktrees.ts";

/**
 * Resolves the caller (a sign-in, a paired device or an access key) and provides CurrentUser. A
 * request made with an access key also provides it to the audit log (docs/adr/0023, "Audit").
 */
const AuthenticationLayer = Layer.effect(AuthMiddleware)(
  Effect.gen(function* () {
    const auth = yield* Auth;
    const embeds = yield* SessionEmbedsRepo;
    return (httpEffect, { endpoint }) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = new Headers(Object.entries(request.headers));
        // An embed grant (docs/adr/0031) is resolved before anything else, and a cookie beside it
        // is never read. It opens only the endpoints the contract marks `EmbedAllowed`; every
        // other one answers 401 before its handler runs. It acts as the credential that minted it,
        // and `CurrentEmbed` narrows every lookup to its one session.
        if (bearsEmbedGrant(headers)) {
          if (!Context.get(endpoint.annotations, EmbedAllowed)) {
            return yield* Effect.fail(new Unauthorized());
          }
          // Strict: an attempt that is not exactly `Bearer meg_…` answers 401, never the cookie.
          const grant = embedGrantOf(request.headers["authorization"]);
          const caller =
            grant === null ? null : yield* embeds.resolve(Redacted.make(grant)).pipe(Effect.orDie);
          if (caller === null) return yield* Effect.fail(new Unauthorized());
          return yield* httpEffect.pipe(
            withSealantRequestPriority(
              request.method === "GET" || request.method === "HEAD" ? "normal" : "interactive",
            ),
            Effect.provideService(CurrentUser, {
              user: caller.user,
              expiresAt: caller.scope.expiresAt,
              credential: caller.scope.credential,
            }),
            Effect.provideService(SealantPrincipal, { kind: "user", userId: caller.user.id }),
            Effect.provideService(CurrentAccessKey, accessKeyIdOf(caller.scope.credential) ?? null),
            Effect.provideService(CurrentEmbed, caller.scope),
          );
        }
        const session = yield* auth.getSession(headers);
        if (Option.isNone(session)) return yield* Effect.fail(new Unauthorized());
        // The request's platform principal is the caller; session-scoped handlers re-bind to
        // the session owner underneath (docs/SEALANT-IDENTITY.md).
        return yield* httpEffect.pipe(
          withSealantRequestPriority(
            request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS"
              ? "normal"
              : "interactive",
          ),
          Effect.provideService(CurrentUser, session.value),
          Effect.provideService(SealantPrincipal, {
            kind: "user",
            userId: session.value.user.id,
          }),
          Effect.provideService(CurrentAccessKey, accessKeyIdOf(session.value.credential) ?? null),
        );
      });
  }),
);

/** docs/adr/0023-access-keys.md, decision 6: an access key never creates or manages credentials. */
const PersonCredentialOnlyLayer = Layer.succeed(PersonCredentialOnly)((httpEffect) =>
  Effect.gen(function* () {
    if (accessKeyIdOf((yield* CurrentUser).credential) !== undefined) {
      return yield* new AccessKeyRefused({
        message:
          "An access key cannot create or manage credentials. Sign in to Mend, or use a CLI signed in with mend login.",
      });
    }
    return yield* httpEffect;
  }),
);

/** docs/adr/0023-access-keys.md, decision 10: an access key never acts as the operator. */
const OperatorPersonCredentialOnlyLayer = Layer.succeed(OperatorPersonCredentialOnly)(
  (httpEffect) =>
    Effect.gen(function* () {
      if (accessKeyIdOf((yield* CurrentUser).credential) !== undefined) {
        return yield* new AccessKeyRefused({
          message:
            "An access key cannot perform operator actions. Sign in to Mend, or use a CLI signed in with mend login.",
        });
      }
      return yield* httpEffect;
    }),
);

/** Every middleware a protected endpoint can declare, provided together wherever one is. */
export const AuthMiddlewareLayer: Layer.Layer<
  AuthMiddleware | PersonCredentialOnly | OperatorPersonCredentialOnly,
  never,
  Auth | SessionEmbedsRepo
> = Layer.mergeAll(
  AuthenticationLayer,
  PersonCredentialOnlyLayer,
  OperatorPersonCredentialOnlyLayer,
);

/** The version and instance it reports are read once, when the server builds: a bad value stops it. */
export const HealthHandlers = HttpApiBuilder.group(MendApi, "health", (handlers) =>
  Effect.gen(function* () {
    const version = yield* Config.String("MEND_VERSION").pipe(
      Config.orElse(() => Config.succeed("dev")),
    );
    const authSecret = yield* Config.option(Config.Redacted("BETTER_AUTH_SECRET"));
    return handlers.handle("status", () =>
      Effect.gen(function* () {
        const deployment = yield* DeploymentConfig;
        const store = yield* StoreConfig;
        const tenancy = yield* TenancyConfig;
        const tenancyGate = yield* tenancy.gate;
        const exposure = yield* ExposureConfig;
        // One read of the operator accounts serves both gates.
        const exposureGate = exposure.gateWith(tenancyGate);
        return new HealthStatus({
          status: "ok",
          version,
          deploymentMode: deployment.mode,
          storeRoot: store.root,
          sessionChannel:
            deployment.sessionEndpoint === undefined
              ? { mode: "unix-socket", endpoint: null }
              : { mode: "network", endpoint: deployment.sessionEndpoint.url },
          tenancy: tenancy.mode,
          tenancyGate: {
            passed: tenancyGate.every((outcome) => outcome.ok),
            failing: tenancyGate.filter((outcome) => !outcome.ok).map((outcome) => outcome.id),
          },
          upgradeTickets: true,
          ...Option.match(authSecret, {
            onNone: () => ({}),
            onSome: (secret) => ({
              instance: instanceIdOf(Redacted.value(secret)),
            }),
          }),
          exposure: {
            declared: exposure.exposure,
            // Counts, not ids: this answer needs no sign-in (see the contract).
            open: exposureGate.filter((outcome) => outcome.established === "open").length,
            unobservable: exposureGate.filter(
              (outcome) => outcome.established === "open" && !outcome.observable,
            ).length,
          },
        });
      }),
    );
  }),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "health">>(),
  Layer.satisfiesErrorType<Config.ConfigError>(),
);

/** Public by design: the login page asks this before anyone is signed in. */
export const InstanceHandlers = HttpApiBuilder.group(MendApi, "instance", (handlers) =>
  handlers.handle("get", () =>
    Effect.gen(function* () {
      const users = yield* UsersRepo;
      const count = yield* users.count();
      return new InstanceView({
        users: count === 0 ? "none" : "some",
        registration: count === 0 ? "open" : "closed",
      });
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "instance">>(),
  Layer.satisfiesErrorType<never>(),
);

export const SealantHandlers = HttpApiBuilder.group(MendApi, "sealant", (handlers) =>
  handlers.handle("connection", () =>
    Effect.gen(function* () {
      const sealantControlPlane = yield* SealantControlPlane;
      return yield* sealantControlPlane.connectionCheck();
    }),
  ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "sealant">>(),
  Layer.satisfiesErrorType<never>(),
);

/** A platform failure as the accounts endpoints report it: the provider's own words for 4xx. */
const accountFailure = (error: SealantPlatformError) =>
  error.status !== null && error.status >= 400 && error.status < 500
    ? new AccountRejected({ message: error.message })
    : new SealantUnavailable({ code: error.code, message: error.message });

/** The pointer every screen showing this user's accounts re-reads on (first run, Settings). */
const accountsChanged = (userId: string) =>
  Effect.gen(function* () {
    const events = yield* UserEvents;
    yield* events.changed(userId, "accounts");
  });

/**
 * Seals and keeps the GitHub login just connected as the person's copy (docs/adr/0028). A copy
 * Mend can't seal is left out, and the repository list asks the person to connect again; the
 * connect itself has already succeeded.
 */
const keepGithubLogin = (userId: string, account: ConnectedAccount, secret: string) =>
  Effect.gen(function* () {
    const sealedToken = yield* (yield* SecretCipher).encrypt(secret.trim());
    yield* (yield* GithubLoginsRepo).keep(userId, {
      accountId: account.id,
      login: loginOf(account),
      sealedToken,
    });
  }).pipe(
    Effect.catchTag("SecretCipherError", (error) =>
      Effect.logWarning("connect: Mend couldn't seal its copy of a GitHub login").pipe(
        Effect.annotateLogs({ operation: error.operation }),
      ),
    ),
  );

export const AccountsHandlers = HttpApiBuilder.group(MendApi, "accounts", (handlers) =>
  handlers
    .handle("identity", () =>
      Effect.gen(function* () {
        const clients = yield* SealantClients;
        const caller = yield* CurrentUser;
        const sealantUserId = yield* clients.sealantUserId(caller.user.id);
        const accounts = yield* clients.connectedAccounts(caller.user.id).list();
        // Unknown is no: the key form then says the platform cannot take one yet.
        // Unknown is no for inference on Antigravity too: it is then not offered.
        const can = yield* clients.controlPlaneFeatures().pipe(
          Effect.map((features) => ({
            apiKeys: takesApiKeyLogins(features),
            inferenceAntigravity: features.inferenceAntigravity,
          })),
          Effect.orElseSucceed(() => ({ apiKeys: false, inferenceAntigravity: false })),
        );
        return new SealantIdentity({ sealantUserId, accounts, ...can });
      }).pipe(
        Effect.catchTag("SealantPlatformError", (error) =>
          Effect.fail(
            new SealantUnavailable({
              code: error.code,
              message: error.message,
            }),
          ),
        ),
      ),
    )
    .handle("connect", ({ payload }) =>
      Effect.gen(function* () {
        const clients = yield* SealantClients;
        const caller = yield* CurrentUser;
        // Narrowed again here, not only in the CLI: a hand-rolled client is a client too, and a
        // Claude credential document carries MCP refresh tokens that belong to the machine that
        // authorized those servers (docs/adr/0005-claude-credentials-and-a-grant-of-mends-own.md).
        const narrowed = narrowCredential(payload.provider, payload.secret);
        if (narrowed.kind === "narrowed" && narrowed.dropped.length > 0) {
          yield* Effect.logInfo("connect: credential narrowed before the platform saw it").pipe(
            Effect.annotateLogs({
              provider: payload.provider,
              dropped: narrowed.dropped.join(","),
            }),
          );
        }
        const account = yield* clients
          .connectedAccounts(caller.user.id)
          .connect({ ...payload, secret: narrowed.secret });
        // Mend keeps its own sealed copy of a GitHub login, for the person's repository list
        // (docs/adr/0028). Kept before the event, so pages that re-read on it find it.
        if (account.provider === "github")
          yield* keepGithubLogin(caller.user.id, account, narrowed.secret);
        yield* accountsChanged(caller.user.id);
        return account;
      }).pipe(
        Effect.catchTag("SealantPlatformError", (error) => Effect.fail(accountFailure(error))),
      ),
    )
    .handle("disconnect", ({ params }) =>
      Effect.gen(function* () {
        const clients = yield* SealantClients;
        const caller = yield* CurrentUser;
        // Mend's copy goes first: the person asked for the login to go, whatever the platform says.
        yield* (yield* GithubLoginsRepo).forgetAccount(caller.user.id, params.id);
        const account = yield* clients.connectedAccounts(caller.user.id).disconnect(params.id);
        yield* accountsChanged(caller.user.id);
        return account;
      }).pipe(
        Effect.catchTag("SealantPlatformError", (error) => Effect.fail(accountFailure(error))),
      ),
    )
    .handle("messageSettings", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* MessageSettingsRepo).forUser(caller.user.id);
      }),
    )
    .handleRaw("setMessageSettings", ({ request }) =>
      Effect.gen(function* () {
        const payload = yield* request.json.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(MessageSettings, {
              onExcessProperty: "error",
            }),
          ),
          Effect.mapError(
            () =>
              new InvalidMessageSettings({
                message: "Message settings must contain only sendSteersRunningTurn as a boolean.",
              }),
          ),
        );
        const caller = yield* CurrentUser;
        const saved = yield* (yield* MessageSettingsRepo).set(caller.user.id, payload);
        yield* accountsChanged(caller.user.id);
        return saved;
      }),
    )
    .handle("settleSettings", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* SettleSettingsRepo).forUser(caller.user.id);
      }),
    )
    .handleRaw("setSettleSettings", ({ request }) =>
      Effect.gen(function* () {
        const payload = yield* request.json.pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(SettleSettings, {
              onExcessProperty: "error",
            }),
          ),
          Effect.mapError(
            () =>
              new InvalidSettleSettings({
                message: "Settle settings must contain only stopSessionOnSettle as a boolean.",
              }),
          ),
        );
        const caller = yield* CurrentUser;
        const saved = yield* (yield* SettleSettingsRepo).set(caller.user.id, payload);
        yield* accountsChanged(caller.user.id);
        return saved;
      }),
    )
    .handle("agentLogins", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* UserAgentLoginsRepo).forUser(caller.user.id);
      }),
    )
    .handle("setAgentLogins", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const saved = yield* (yield* UserAgentLoginsRepo).set(caller.user.id, payload);
        yield* accountsChanged(caller.user.id);
        return saved;
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "accounts">>(),
  Layer.satisfiesErrorType<never>(),
);

export const IssuesHandlers = HttpApiBuilder.group(MendApi, "issues", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const issues = yield* IssuesRepo;
        return yield* issues.list();
      }),
    )
    .handle("create", ({ payload }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const issues = yield* IssuesRepo;
        return yield* issues.create(payload);
      }),
    )
    .handle("detail", ({ params }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const issues = yield* IssuesRepo;
        const runs = yield* RunsRepo;
        const issue = yield* issues
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
        const issueRuns = yield* runs.listForIssue(params.id);
        return new IssueDetail({ issue, runs: issueRuns });
      }),
    )
    .handle("move", ({ params, payload }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const issues = yield* IssuesRepo;
        return yield* issues
          .move(params.id, payload)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "issues">>(),
  Layer.satisfiesErrorType<never>(),
);

/** issue → change → brief, or 404 — the spine of every brief endpoint. */
const briefOfIssue = (id: (typeof IssueDetail.Type)["issue"]["id"]) =>
  Effect.gen(function* () {
    const changes = yield* ChangesRepo;
    const briefs = yield* BriefsRepo;
    const change = yield* changes.byIssue(id).pipe(Effect.mapError(() => new NotFound({ id })));
    const brief = yield* briefs
      .byChange(change.id)
      .pipe(Effect.mapError(() => new NotFound({ id })));
    return { brief, change };
  });

export const BriefsHandlers = HttpApiBuilder.group(MendApi, "briefs", (handlers) =>
  handlers
    .handle("byIssue", ({ params }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const { brief, change } = yield* briefOfIssue(params.id);
        return new BriefDetail({ brief, change });
      }),
    )
    .handle("comments", ({ params }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const comments = yield* BriefCommentsRepo;
        const { brief } = yield* briefOfIssue(params.id);
        return yield* comments.listForBrief(brief.id);
      }),
    )
    .handle("comment", ({ params, payload }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const comments = yield* BriefCommentsRepo;
        const jobs = yield* JobRunner;
        const session = yield* CurrentUser;
        const { brief, change } = yield* briefOfIssue(params.id);

        const comment = yield* comments.create({
          briefId: brief.id,
          thread: payload.thread,
          authorKind: "reviewer",
          authorName: session.user.name === "" ? session.user.email : session.user.name,
          body: payload.body,
        });

        // Mend reads the comment and decides the next action — asynchronously,
        // exactly once per comment.
        yield* jobs
          .enqueue({
            name: "route-comment",
            payload: {
              commentId: comment.id,
              changeId: change.id,
              issueId: params.id,
            },
            idempotencyKey: `route:${comment.id}`,
          })
          .pipe(Effect.orDie);

        return comment;
      }),
    )
    .handle("versions", ({ params }) =>
      Effect.gen(function* () {
        // The retired queue has no project to authorize against (docs/adr/0003): operator only.
        yield* (yield* ProjectAccess).requireOperator("queue");
        const briefs = yield* BriefsRepo;
        const { change } = yield* briefOfIssue(params.id);
        return yield* briefs.versions(change.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "briefs">>(),
  Layer.satisfiesErrorType<never>(),
);

/** One trace page — big enough to read a phase, small enough to stay snappy. */
const TRACE_PAGE_SIZE = 200;

/** The record's source-trail kinds (typed taxonomy, SDK 0.5.0). */
const SOURCE_KINDS = new Set(["networkRequest", "networkSourceObserved"]);

/** Sources are aggregated over at most this many events — reported, not silent. */
const SOURCE_SCAN_LIMIT = 20_000;

/** The run's SDK handle, or NotFound — shared by every audit endpoint. */
// Legacy issue runs (the retired queue) were started as the operator; read them as the operator.
const openRecord = (id: RunId) =>
  Effect.gen(function* () {
    const runs = yield* RunsRepo;
    const sealantRuns = yield* SealantRuns;
    const run = yield* runs.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
    if (run.sealantRunId === null) return { run, sdkRun: null };
    const sdkRun = yield* sealantRuns
      .readRun(run.sealantRunId)
      .pipe(Effect.mapError(() => new NotFound({ id })));
    return { run, sdkRun };
  });

/**
 * The retired queue's runs are read as the operator making the request (docs/adr/0003): no
 * stand-in account, and every handler checks the operator role before touching the platform.
 */
const asCaller = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    return yield* effect.pipe(asSealantUser(caller.user.id));
  });

export const RunsHandlers = HttpApiBuilder.group(MendApi, "runs", (handlers) =>
  handlers
    .handle("detail", ({ params }) =>
      asCaller(
        Effect.gen(function* () {
          // The retired queue has no project to authorize against (docs/adr/0003): operator only.
          yield* (yield* ProjectAccess).requireOperator("queue");
          const runs = yield* RunsRepo;
          const sealantRuns = yield* SealantRuns;
          const run = yield* runs
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id })));

          if (run.sealantRunId === null) {
            return new RunDetail({
              run,
              commands: [],
              transcript: null,
              loss: null,
              recordError: null,
            });
          }

          // The SDK read surface backs the view; a read failure is shown, not hidden.
          const record = yield* sealantRuns.recordAudit(run.sealantRunId).pipe(
            Effect.mapError((error) => error.message),
            Effect.map(({ commands, transcript, loss }) => ({
              commands: commands.map(
                (command) =>
                  new RunCommandView({
                    command: command.command,
                    exitCode: command.exitCode ?? null,
                    durationMs: command.durationMs ?? null,
                  }),
              ),
              transcript,
              loss: new LossReportView({
                complete: loss.complete,
                spans: loss.spans.map(
                  (span) =>
                    new LossSpanView({
                      fromSequence:
                        span.fromSequence === undefined ? null : String(span.fromSequence),
                      toSequence: span.toSequence === undefined ? null : String(span.toSequence),
                    }),
                ),
              }) as LossReportView | null,
              recordError: null as string | null,
            })),
            Effect.catch((message) =>
              Effect.succeed({
                commands: [] as ReadonlyArray<RunCommandView>,
                transcript: null as string | null,
                loss: null as LossReportView | null,
                recordError: message,
              }),
            ),
          );

          return new RunDetail({ run, ...record });
        }),
      ),
    )
    .handle("trace", ({ params, query }) =>
      asCaller(
        Effect.gen(function* () {
          // The retired queue has no project to authorize against (docs/adr/0003): operator only.
          yield* (yield* ProjectAccess).requireOperator("queue");
          const sealantRuns = yield* SealantRuns;
          const { sdkRun } = yield* openRecord(params.id);
          if (sdkRun === null) return new TracePage({ entries: [], nextFrom: null });

          const from = query.from === undefined ? 0n : BigInt(query.from);
          const entries = yield* sealantRuns.recordTimeline(sdkRun.id, { from }).pipe(
            Stream.take(TRACE_PAGE_SIZE + 1),
            Stream.runCollect,
            Effect.mapError(() => new NotFound({ id: params.id })),
          );

          const page = entries.slice(0, TRACE_PAGE_SIZE);
          const overflow = entries[TRACE_PAGE_SIZE];
          return new TracePage({
            entries: page.map(
              (entry) =>
                new TraceEntryView({
                  sequence: String(entry.sequence),
                  occurredAt: entry.occurredAt,
                  kind: entry.kind,
                  summary: entry.summary,
                  processId: entry.processId ?? null,
                }),
            ),
            nextFrom: overflow === undefined ? null : String(overflow.sequence),
          });
        }),
      ),
    )
    .handle("sources", ({ params }) =>
      asCaller(
        Effect.gen(function* () {
          // The retired queue has no project to authorize against (docs/adr/0003): operator only.
          yield* (yield* ProjectAccess).requireOperator("queue");
          const sealantRuns = yield* SealantRuns;
          const { sdkRun } = yield* openRecord(params.id);
          if (sdkRun === null) return [];

          const events = yield* sealantRuns.recordTimeline(sdkRun.id).pipe(
            Stream.take(SOURCE_SCAN_LIMIT),
            Stream.filter((entry) => SOURCE_KINDS.has(entry.kind)),
            Stream.runCollect,
            Effect.mapError(() => new NotFound({ id: params.id })),
          );

          const sources = new Map<
            string,
            {
              host: string;
              method: string | null;
              path: string | null;
              status: number | null;
              count: number;
              firstSequence: bigint;
            }
          >();
          for (const entry of events) {
            if (entry.kind !== "networkRequest" && entry.kind !== "networkSourceObserved") continue;
            const data = entry.data;
            const method = data.method ?? null;
            const path = data.path ?? null;
            const status = data.status ?? null;
            const key = `${data.host} ${method ?? ""} ${path ?? ""} ${status ?? ""}`;
            const existing = sources.get(key);
            if (existing === undefined) {
              sources.set(key, {
                host: data.host,
                method,
                path,
                status,
                count: 1,
                firstSequence: entry.sequence,
              });
            } else {
              existing.count += 1;
            }
          }

          return [...sources.values()]
            .toSorted((a, b) => (a.firstSequence < b.firstSequence ? -1 : 1))
            .map(
              (source) =>
                new RunSourceView({
                  host: source.host,
                  method: source.method,
                  path: source.path,
                  status: source.status,
                  count: source.count,
                  firstSequence: String(source.firstSequence),
                }),
            );
        }),
      ),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "runs">>(),
  Layer.satisfiesErrorType<never>(),
);

const forgetCallingDevice = Effect.gen(function* () {
  const deviceTokenId = deviceIdOf((yield* CurrentUser).credential);
  if (deviceTokenId !== undefined) yield* (yield* PushDevicesRepo).forget(deviceTokenId);
});

export const DevicesHandlers = HttpApiBuilder.group(MendApi, "devices", (handlers) =>
  handlers
    .handle("register", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const deviceTokenId = deviceIdOf(caller.credential);
        if (deviceTokenId === undefined) return yield* new PushNeedsPairedDevice();
        const device = yield* (yield* PushDevicesRepo)
          .register({
            userId: caller.user.id,
            deviceTokenId,
            token: payload.token,
            platform: payload.platform,
          })
          .pipe(Effect.catchTag("PushCredentialEndedError", () => Effect.fail(new Unauthorized())));
        return new RegisteredDevice({
          token: device.token,
          platform: device.platform,
        });
      }),
    )
    .handle("unregister", () => forgetCallingDevice)
    .handle("unregisterLegacyIgnoringToken", () => forgetCallingDevice)
    .handle("notificationSettings", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* NotificationSettingsRepo).forUser(caller.user.id);
      }),
    )
    .handle("setNotificationSettings", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* (yield* NotificationSettingsRepo).set(caller.user.id, payload);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "devices">>(),
  Layer.satisfiesErrorType<never>(),
);

/**
 * Every group implementation plus the API registration, ready for the boundary. Its requirements
 * are every handler's repositories and services, some 180 of them, which the root provides; they
 * are left to inference, and `satisfies` pins what it serves and how it fails.
 */
export const MendApiLayer = HttpApiBuilder.layer(MendApi)
  .pipe(
    // `pipe` takes at most twenty steps; the identity groups ride one merged layer.
    Layer.provide(
      Layer.mergeAll(
        HealthHandlers,
        InstanceHandlers,
        MachineHandlers,
        ServerBoatKeyHandlers,
        SealantHandlers,
        AccountsHandlers,
        PersonSettingsHandlers,
        WorkspaceSshHandlers,
        OrganizationHandlers,
        InvitationsHandlers,
        AccountOrganizationsHandlers,
        SlackHandlers,
        // One set of running full checks for the organization's keys and people's own (SLNT-784).
        Layer.merge(BoatKeyHandlers, PersonBoatKeyHandlers).pipe(
          Layer.provide(BoatKeyFullChecks.layer),
        ),
        FoldersHandlers,
        OperatorHandlers,
      ),
    ),
    Layer.provide(SettingsHandlers),
    Layer.provide(
      Layer.mergeAll(
        DotfilesHandlers,
        SkillsHandlers,
        PiProfileHandlers,
        AgentMemoryHandlers,
        SecretFilesHandlers,
        SavedLayoutsHandlers,
        McpServersHandlers,
        DopplerHandlers,
        JiraHandlers,
        LinearHandlers,
        ExecutorHandlers,
        HarnessModelsHandlers,
      ),
    ),
    Layer.provide(IssuesHandlers),
    Layer.provide(BriefsHandlers),
    Layer.provide(RunsHandlers),
    Layer.provide(ProjectsHandlers),
    Layer.provide(GitKeysHandlers),
    Layer.provide(ProjectEnvironmentHandlers),
    Layer.provide(
      Layer.mergeAll(
        ProjectSecretsHandlers,
        ProjectClusterBindingsHandlers,
        // Access policies (ADR 0025's 2026-11-24 amendment): the organization's, a project's copy
        // and a worktree's pin.
        AccessPoliciesHandlers,
        ProjectAccessPolicyHandlers,
        WorktreeAccessPolicyHandlers,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(ProjectMountsHandlers, ProjectLinksHandlers, ProjectRepositoriesHandlers),
    ),
    Layer.provide(Layer.mergeAll(ProjectRecipesHandlers, ResourcesHandlers)),
    Layer.provide(ReferencesHandlers),
    Layer.provide(
      Layer.mergeAll(
        SessionsHandlers,
        QueuedSessionsHandlers,
        SessionStartsHandlers,
        PagesHandlers,
        PageViewHandlers,
        ProofArtifactsHandlers,
        McpAppsHandlers,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        WorktreesHandlers,
        ProjectLocalWorktreesHandlers,
        PreviewsHandlers,
        ScreensHandlers,
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        SessionChangesHandlers,
        LandingsHandlers,
        HandoffsHandlers,
        ConversationsHandlers,
      ),
    ),
    Layer.provide(Layer.mergeAll(GithubHandlers, PullRequestMergeHandlers, PullRequestsHandlers)),
    Layer.provide(Layer.mergeAll(DevicesHandlers, NodesHandlers)),
    Layer.provide(
      Layer.mergeAll(
        DevicePairingHandlers,
        AccessKeysHandlers,
        UpgradeTicketsHandlers,
        UpgradeTicketExchangeHandlers,
        LocalTicketsHandlers,
        SessionEmbedsHandlers,
        SessionEmbedExchangeHandlers,
      ),
    ),
    Layer.provide(Layer.merge(AuthMiddlewareLayer, RemovalFenceLayer)),
  )
  .pipe(Layer.satisfiesSuccessType<never>(), Layer.satisfiesErrorType<Config.ConfigError>());
