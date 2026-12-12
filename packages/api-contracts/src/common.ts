import { SealantRunId, SessionProcessId } from "@mend/domain";
import { TenancyMode } from "@mend/domain/workbench";
import { Schema } from "effect";
import * as Context from "effect/Context";
import { HttpApiMiddleware } from "effect/http-api";

/**
 * The Mend API contract — one Effect HttpApi served from the product process,
 * consumed by the web app (SSR loaders and client) and later the mobile app.
 * Contract first: this module is pure data; the server implementation lives in
 * ./server.ts, and clients derive themselves from what is declared here.
 */

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {},
  { httpApiStatus: 401 },
) {}

/**
 * A budget refused new work (docs/adr/0004-access-without-a-private-network.md, "Budgets").
 * Nothing running was stopped. `budget` names which one, `retryAfterSeconds` when a window frees
 * (null for a ceiling, which frees when the account's own work settles). The global request
 * budgets answer the same shape from the router, before any endpoint is reached.
 */
export class BudgetExceeded extends Schema.TaggedError<BudgetExceeded>()(
  "BudgetExceeded",
  {
    budget: Schema.String,
    limit: Schema.Int,
    retryAfterSeconds: Schema.NullOr(Schema.Int),
    message: Schema.String,
  },
  { httpApiStatus: 429 },
) {}

/**
 * What a failure nobody declared answers (docs/adr/0004, "Errors and browser headers"). The
 * detail stays in the server's log under `reference`; a client shows the reference and nothing
 * else. Answered by the API's error boundary, outside every endpoint, so no endpoint declares it.
 */
export class InternalError extends Schema.TaggedError<InternalError>()(
  "InternalError",
  {
    reference: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 500 },
) {}

/**
 * The signed-in identity as endpoints see it. The shape @mend/auth's session
 * resolves to — declared here (not imported) so the contract package carries
 * no auth implementation; the server's auth layer satisfies it structurally.
 */
export interface AuthenticatedUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}
export interface AuthenticatedSession {
  /** A paired device requesting projects across its account’s memberships. */
  readonly projectScope?: "account";
  readonly user: AuthenticatedUser;
  readonly expiresAt: Date;
  /**
   * What proved this caller: a sign-in (`session:<id>`), a paired device (`device:<id>`) or an
   * access key (`key:<id>`, docs/adr/0023-access-keys.md).
   */
  readonly credential?: `session:${string}` | `device:${string}` | `key:${string}`;
}

export const deviceIdOf = (credential: AuthenticatedSession["credential"]): string | undefined =>
  credential?.startsWith("device:") ? credential.slice("device:".length) : undefined;

export const accessKeyIdOf = (credential: AuthenticatedSession["credential"]): string | undefined =>
  credential?.startsWith("key:") ? credential.slice("key:".length) : undefined;

/** Who is signed in, provided to protected endpoints by the auth middleware. */
export class CurrentUser extends Context.Service<CurrentUser, AuthenticatedSession>()(
  "@mend/api-contracts/CurrentUser",
) {}

/** Cookie session (web) or bearer token (mobile) — both resolve through better-auth. */
export class AuthMiddleware extends HttpApiMiddleware.Service<
  AuthMiddleware,
  { provides: CurrentUser }
>()("@mend/api-contracts/common/AuthMiddleware", {
  error: Unauthorized,
}) {}

/**
 * Marks an endpoint an embed grant may call (docs/adr/0031, "What a grant can do"). The
 * authentication middleware answers 401 to a grant on every endpoint without it, before the
 * handler runs, so an endpoint added later is closed to grants until someone decides otherwise.
 * `apps/api/src/routes/embed-allowlist.test.ts` pins the marked set.
 */
export const EmbedAllowed = Context.Reference<boolean>("@mend/api-contracts/EmbedAllowed", {
  defaultValue: () => false,
});

/**
 * An access key cannot create or manage credentials (access keys, paired devices, CLI sign-in
 * approvals, password reset links) or act as the operator (docs/adr/0023-access-keys.md,
 * decisions 6 and 10).
 */
export class AccessKeyRefused extends Schema.TaggedError<AccessKeyRefused>()(
  "AccessKeyRefused",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/**
 * Refuses an access-key caller with `AccessKeyRefused`. Placed after `AuthMiddleware` on every
 * endpoint that mints or manages a credential, so the rule is declared by the contract rather than
 * remembered by each handler.
 */
export class PersonCredentialOnly extends HttpApiMiddleware.Service<
  PersonCredentialOnly,
  { requires: CurrentUser }
>()("@mend/api-contracts/common/PersonCredentialOnly", {
  error: AccessKeyRefused,
}) {}

/**
 * Refuses an access-key caller with `AccessKeyRefused` on every operator route: a key acts as its
 * person in one organization, never as the operator (docs/adr/0023-access-keys.md, decision 10).
 */
export class OperatorPersonCredentialOnly extends HttpApiMiddleware.Service<
  OperatorPersonCredentialOnly,
  { requires: CurrentUser }
>()("@mend/api-contracts/common/OperatorPersonCredentialOnly", {
  error: AccessKeyRefused,
}) {}

export class HealthStatus extends Schema.Class<HealthStatus>("HealthStatus")({
  status: Schema.Literals(["ok"]),
  version: Schema.String,
  /** `local` (host + Docker) or `kubernetes` (RWX store claim, network session channel). */
  deploymentMode: Schema.Literals(["local", "kubernetes"]),
  /** The central store root this instance serves; on Kubernetes the claim's mount path. */
  storeRoot: Schema.String,
  /** How workspaces reach their session: the per-session socket, or the network endpoint. */
  sessionChannel: Schema.Struct({
    mode: Schema.Literals(["unix-socket", "network"]),
    endpoint: Schema.NullOr(Schema.String),
  }),
  /** `MEND_TENANCY` (docs/adr/0003-organizations-and-tenancy.md). */
  tenancy: TenancyMode,
  /**
   * The multi mode gate as evaluated at start: whether it passes, and the ids of the items that do
   * not. Details stay with the operator (`GET /operator/gate`).
   */
  tenancyGate: Schema.Struct({
    passed: Schema.Boolean,
    failing: Schema.Array(Schema.String),
  }),
  /**
   * True on a server that mints upgrade tickets (docs/adr/0004). A client whose mint answers 404
   * reads this before it lets its bearer ride a URL: absent means a server older than tickets,
   * true means something between the client and Mend refused the mint, and the bearer stays put.
   */
  upgradeTickets: Schema.optional(Schema.Boolean),
  /**
   * Which install answered: an HMAC of its Better Auth secret under a fixed label, which `mend
   * server setup` derives from the same secret. Setup reads it to tell the server it started from
   * another Mend on the same port (two Docker engines on one Mac). It names nothing and reveals
   * nothing about the secret. Absent on an older server, or one with no secret configured.
   */
  instance: Schema.optional(Schema.String),
  /**
   * `MEND_EXPOSURE` as declared, and the public exposure gate as evaluated at start
   * (docs/adr/0004-access-without-a-private-network.md), as two counts: the items still open,
   * and those of them that are open because no build can observe them. `/health` needs no
   * sign-in, so it says how many and never which: on an instance the Internet can reach, the ids
   * would be a list of what to try. They stay with the operator (`GET /operator/exposure`).
   * Optional on the wire so a client reads an older server.
   */
  exposure: Schema.optional(
    Schema.Struct({
      declared: Schema.Literals(["loopback", "private", "public"]),
      open: Schema.Int,
      unobservable: Schema.Int,
    }),
  ),
}) {}

export class ProcessLogChunk extends Schema.Class<ProcessLogChunk>("ProcessLogChunk")({
  sequence: Schema.String,
  dataBase64: Schema.String,
}) {}

export class ProcessLogPage extends Schema.Class<ProcessLogPage>("ProcessLogPage")({
  processId: SessionProcessId,
  sealantSessionId: Schema.String,
  sealantRunId: Schema.NullOr(SealantRunId),
  requestedFrom: Schema.String,
  firstSequence: Schema.NullOr(Schema.String),
  lastSequence: Schema.NullOr(Schema.String),
  nextFrom: Schema.String,
  status: Schema.Literals(["exited", "failed", "running", "starting"]),
  chunks: Schema.Array(ProcessLogChunk),
  telemetryLoss: Schema.Literal("unknown"),
  telemetryNote: Schema.String,
}) {}
