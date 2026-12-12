import { createHash, randomBytes } from "node:crypto";

import { DatabaseUrl, withDevelopmentDefault } from "@mend/domain/development-defaults";
import {
  INVITATION_HEADER,
  NetworkConfig,
  type PublicNetwork,
  routedPath,
  SESSION_COOKIE_BASE,
  type SessionCookieName,
  sessionCookieName,
  type SessionCookiePrefix,
  sessionCookiePrefix,
} from "@mend/network";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { bearer } from "better-auth/plugins";
import { Config, Effect, FiberSet, Layer, Option, Redacted, Schema } from "effect";
import * as Context from "effect/Context";
import { Pool } from "pg";

import {
  ACCESS_KEY_PREFIX,
  accessKeySecretMatches,
  bearsAccessKey,
  bearsEmbedGrant,
  bearerOf,
  parseAccessKey,
} from "./access-key.ts";

/** What the rest of the product needs to know about who is signed in. */
export interface AuthUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
}

/** A signed-in user's session as the rest of Mend consumes it. */
export interface AuthSession {
  /** A paired device requesting projects across its account’s memberships. */
  readonly projectScope?: "account";
  readonly user: AuthUser;
  readonly expiresAt: Date;
  /**
   * The row this session was proven by: `session:<id>` for a sign-in, `device:<id>` for a paired
   * device, `key:<id>` for an access key (docs/adr/0023-access-keys.md). Absent for a credential
   * with no row (the dev token). What an upgrade ticket is bound to, so it dies with the sign-in,
   * the device or the key that minted it (docs/adr/0004).
   */
  readonly credential?: `session:${string}` | `device:${string}` | `key:${string}`;
}

/** Whether an account may be created, decided before Better Auth inserts it. */
export type RegistrationDecision =
  | { readonly kind: "bootstrap" }
  | { readonly kind: "invitation"; readonly token: string }
  | { readonly kind: "refused"; readonly message: string };

/**
 * Registration is closed (docs/adr/0003-organizations-and-tenancy.md): the first account on an
 * unclaimed instance registers, and everyone after that joins through an invitation link. The
 * policy decides before the account row exists and completes the membership after; both run
 * inside Better Auth's hooks, so neither may fail or require anything.
 */
export class RegistrationPolicy extends Context.Service<
  RegistrationPolicy,
  {
    readonly decide: (input: {
      readonly email: string;
      readonly invitationToken: string | null;
    }) => Effect.Effect<RegistrationDecision>;
    /**
     * Complete a registration that `decide` admitted: make the first account owner and operator,
     * or spend the invitation. A failure here leaves an account with no organization, which
     * sees nothing; it is logged, not thrown, because the row already exists.
     */
    readonly registered: (
      user: { readonly id: string; readonly email: string },
      invitationToken: string | null,
    ) => Effect.Effect<void>;
  }
>()("@mend/auth/RegistrationPolicy") {}

/** Inputs for constructing the Better Auth request handler. */
export interface AuthHandlerOptions {
  /** The only browser origins Better Auth accepts. */
  readonly network: PublicNetwork;
  /** Better Auth's signing secret. */
  readonly secret: string;
  /** The production database, omitted to use Better Auth's in-memory adapter. */
  readonly database?: BetterAuthOptions["database"];
  /**
   * Who may register, and how Better Auth's registration hooks run its answers (with the
   * caller's context). Omitted only by tests that exercise Better Auth itself; the server always
   * supplies one through `Auth.layer`.
   */
  readonly registration?: {
    readonly policy: RegistrationPolicy["Service"];
    readonly runPromise: <A>(effect: Effect.Effect<A>) => Promise<A>;
  };
}

const invitationTokenOf = (
  context: { readonly headers?: Headers | undefined } | null,
): string | null => {
  const token = context?.headers?.get(INVITATION_HEADER)?.trim() ?? "";
  return token === "" ? null : token;
};

const registrationHooks = ({
  policy,
  runPromise,
}: NonNullable<AuthHandlerOptions["registration"]>) => ({
  user: {
    create: {
      before: async (
        user: { readonly email: string },
        context: { readonly headers?: Headers | undefined } | null,
      ) => {
        const decision = await runPromise(
          policy.decide({ email: user.email, invitationToken: invitationTokenOf(context) }),
        );
        if (decision.kind === "refused") {
          throw new APIError("FORBIDDEN", { message: decision.message });
        }
      },
      after: async (
        user: { readonly id: string; readonly email: string },
        context: { readonly headers?: Headers | undefined } | null,
      ) => {
        await runPromise(
          policy.registered({ id: user.id, email: user.email }, invitationTokenOf(context)),
        );
      },
    },
  },
});

export interface SessionCookiePolicy {
  readonly name: SessionCookieName;
  readonly prefix: SessionCookiePrefix;
  readonly secure: boolean;
  readonly httpOnly: true;
  readonly sameSite: "lax";
}

/**
 * The session cookie's name and attributes, stated and not inferred (docs/adr/0004, "The access
 * model"). `Secure` follows the scheme of the one primary origin (`APP_URL`): over https the cookie
 * never travels in clear, and the public exposure gate reads this same answer. Over https it is
 * also `__Host-` (`sessionCookiePrefix`). `HttpOnly` keeps it from
 * scripts. `SameSite=Lax` keeps it off cross-site subrequests, and every state-changing request
 * also has to name an exact allowed Origin (`publicNetworkPolicy`).
 */
export const sessionCookiePolicy = (network: { readonly appUrl: string }): SessionCookiePolicy => {
  return {
    name: sessionCookieName(network.appUrl),
    prefix: sessionCookiePrefix(network.appUrl),
    secure: network.appUrl.startsWith("https://"),
    httpOnly: true,
    sameSite: "lax",
  };
};

/**
 * Better Auth puts `__Secure-` before any name it is given, so `__Host-` rides its cookie prefix
 * with that switch off and `Secure` set as an attribute.
 */
const betterAuthCookies = (network: { readonly appUrl: string }) => {
  const cookie = sessionCookiePolicy(network);
  return {
    useSecureCookies: false,
    cookiePrefix: `${cookie.prefix}${SESSION_COOKIE_BASE}`,
    defaultCookieAttributes: {
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite,
    },
  };
};

/**
 * Better Auth writes what a request carried into its own lines, a rejected `callbackURL` whole
 * among them (`Invalid callbackURL: https://…/join/<token>?code=…`), and an email or an origin
 * after a colon too. It passes an error as the message at times, hence `String`.
 */
const betterAuthLog = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  ...rest: Array<unknown>
) => {
  const errors = rest.flatMap((value) => (value instanceof Error ? [value.name] : []));
  const words = message.split(":", 1)[0]?.trim().slice(0, 160) ?? "";
  const line = `[Better Auth] ${level}: ${words}${errors.length === 0 ? "" : ` (${errors.join(", ")})`}`;
  if (level === "error") console.error(line);
  else console.warn(line);
};

const createBetterAuth = (options: AuthHandlerOptions) =>
  betterAuth({
    logger: { log: betterAuthLog },
    ...(options.database === undefined ? {} : { database: options.database }),
    ...(options.registration === undefined
      ? {}
      : { databaseHooks: registrationHooks(options.registration) }),
    secret: options.secret,
    baseURL: options.network.appUrl,
    basePath: "/api/auth",
    // A reset ends every session of the account: whoever held the old password is signed out.
    emailAndPassword: { enabled: true, revokeSessionsOnPasswordReset: true },
    // Accounts are deactivated, never deleted (docs/adr/0003); sessions of one are refused.
    user: {
      additionalFields: {
        deactivatedAt: { type: "date", required: false, input: false, fieldName: "deactivatedAt" },
      },
    },
    advanced: {
      disableOriginCheck: false,
      ...betterAuthCookies(options.network),
    },
    plugins: [bearer()],
    trustedOrigins: [...options.network.allowedOrigins],
  });

/**
 * Better Auth's `GET /reset-password/:token` checks a reset token named in its path and redirects
 * with it in the query. Spelled the way the API's router matches it: case, repeated slashes and
 * percent-escapes do not reach past this.
 */
const isResetLinkCallback = (pathname: string): boolean =>
  routedPath(pathname).startsWith("/api/auth/reset-password/");

const refusingResetLinkCallback =
  (handler: (request: Request) => Promise<Response>) =>
  (request: Request): Promise<Response> =>
    isResetLinkCallback(new URL(request.url).pathname)
      ? Promise.resolve(new Response(null, { status: 404 }))
      : handler(request);

/** Construct the real Better Auth handler with Mend's fixed origin policy. */
export const createAuthHandler = (
  options: AuthHandlerOptions,
): ((request: Request) => Promise<Response>) =>
  refusingResetLinkCallback(createBetterAuth(options).handler);

/**
 * better-auth mounted behind an Effect contract: cookie sessions for the web
 * app, bearer tokens (via the bearer plugin) for mobile and CLI-ish use later.
 * The server entry routes `/api/auth/*` to `handler`.
 */
export class Auth extends Context.Service<
  Auth,
  {
    readonly handler: (request: Request) => Effect.Effect<Response>;
    readonly getSession: (headers: Headers) => Effect.Effect<Option.Option<AuthSession>>;
    /**
     * A one-time password reset for an account (docs/adr/0003, "Recovery"): Mend sends no email,
     * so an owner or the operator hands the link over. Stored through Better Auth's own
     * verification storage and consumed by its `POST /api/auth/reset-password`, which also ends
     * the account's sessions.
     */
    readonly issuePasswordReset: (
      userId: string,
    ) => Effect.Effect<{ readonly token: string; readonly expiresAt: Date }>;
  }
>()("@mend/auth/Auth") {
  /** Postgres-backed Better Auth and paired-device authentication. */
  static readonly layer: Layer.Layer<Auth, Config.ConfigError, NetworkConfig | RegistrationPolicy> =
    Layer.effect(
      Auth,
      Effect.gen(function* () {
        const databaseUrl = yield* DatabaseUrl;
        const secret = yield* authSecret;
        // Better Auth otherwise reads this ambient variable in addition to its
        // options, which would create a second, unvalidated origin allowlist.
        yield* Config.schema(Schema.Literal(""), "BETTER_AUTH_TRUSTED_ORIGINS").pipe(
          Config.withDefault(""),
        );
        const network = yield* NetworkConfig;
        const registration = yield* RegistrationPolicy;
        // Better Auth's hooks and the pool's listener run their effects with this layer's logger
        // and tracer, and end with its scope.
        const runPromise = yield* FiberSet.makeRuntimePromise();
        const runFork = yield* FiberSet.makeRuntime();

        const poolMax = yield* Config.Int("MEND_AUTH_DATABASE_POOL_MAX").pipe(
          Config.withDefault(3),
        );
        const pool = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const created = new Pool({
              connectionString: Redacted.value(databaseUrl),
              application_name: "mend-auth",
              max: poolMax,
            });
            // An idle client that loses its connection emits `error` on the pool; with no listener
            // Node exits the process. The pool drops that client and opens another on next use.
            created.on("error", (error) => {
              runFork(
                Effect.logError("auth: database pool error").pipe(
                  Effect.annotateLogs({ error: error.message }),
                ),
              );
            });
            return created;
          }),
          (p) => Effect.promise(() => p.end()),
        );

        // Registration is closed after the first account (docs/adr/0003).
        const auth = createBetterAuth({
          database: pool,
          secret: Redacted.value(secret),
          network,
          registration: { policy: registration, runPromise },
        });
        const handle = refusingResetLinkCallback(auth.handler);

        // Better Auth logs a sign-in it failed to delete on sign-out and answers success anyway,
        // which would leave every grant and ticket of that sign-in standing (docs/adr/0017). So a
        // sign-out it admitted is answered only once that sign-in's row is gone.
        const signInOf = (headers: Headers) =>
          Effect.promise(() =>
            auth.api.getSession({ headers, query: { disableRefresh: true } }),
          ).pipe(
            Effect.map((found) =>
              found === null ? null : { id: found.session.id, userId: found.user.id },
            ),
          );

        const handler = Effect.fnUntraced(function* (request: Request) {
          // An access key never reaches Better Auth (docs/adr/0023, decision 4), and it signs
          // nothing in or out.
          if (bearsAccessKey(request.headers)) {
            return Response.json(
              { message: "An access key does not sign in. Send it to Mend's API instead." },
              { status: 401, headers: { "cache-control": "no-store" } },
            );
          }
          // Nor does an embed grant (docs/adr/0031): it never reaches Better Auth either.
          if (bearsEmbedGrant(request.headers)) {
            return Response.json(
              { message: "This view's grant does not sign in." },
              { status: 401, headers: { "cache-control": "no-store" } },
            );
          }
          const signingOut =
            request.method === "POST" && new URL(request.url).pathname === "/api/auth/sign-out";
          const signIn = signingOut ? yield* signInOf(request.headers) : null;
          const response = yield* Effect.promise(() => handle(request));
          if (signIn === null || !response.ok) return response;
          const gone = yield* Effect.tryPromise(async () => {
            await pool.query(`DELETE FROM "session" WHERE id = $1 AND "userId" = $2`, [
              signIn.id,
              signIn.userId,
            ]);
            const left = await pool.query(`SELECT 1 FROM "session" WHERE id = $1`, [signIn.id]);
            return left.rowCount === 0;
          }).pipe(Effect.orElseSucceed(() => false));
          if (gone) return response;
          yield* Effect.logError("auth: a sign-out could not delete its sign-in");
          return Response.json(
            { message: "Signing out did not complete. Try again." },
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        });

        // A fixed operator token for dev/device testing: MEND_STATIC_TOKEN=xyz
        // makes `Bearer xyz` authenticate as the FIRST user. Opt-in via env,
        // never set in anything deployed.
        const staticToken = yield* Config.String("MEND_STATIC_TOKEN").pipe(
          Config.orElse(() => Config.succeed("")),
        );

        // A paired device authenticates with its own bearer token (mdt_…): only the
        // sha256 is stored, so the check is a hash and a lookup. `last_used_at` is
        // a fact about the device, not a session clock — one write a minute is enough.
        const DEVICE_LAST_USED_INTERVAL_MS = 60_000;

        const deviceSession = Effect.fnUntraced(function* (headers: Headers) {
          const authorization = headers.get("authorization");
          if (authorization === null || !authorization.startsWith("Bearer ")) {
            return Option.none<AuthSession>();
          }
          const token = authorization.slice("Bearer ".length).trim();
          if (token === "") return Option.none<AuthSession>();
          const tokenHash = createHash("sha256").update(token).digest("hex");

          const rows = yield* Effect.promise(() =>
            pool.query<{
              readonly device_id: string;
              readonly last_used_at: Date | null;
              readonly user_id: string;
              readonly email: string;
              readonly name: string;
            }>(
              `SELECT d.id AS device_id, d.last_used_at, u.id AS user_id, u.email, u.name
               FROM device_tokens d
               JOIN "user" u ON u.id = d.user_id
              WHERE d.token_hash = $1 AND d.kind = 'device' AND d.revoked_at IS NULL
                AND u."deactivatedAt" IS NULL
              LIMIT 1`,
              [tokenHash],
            ),
          );
          const row = rows.rows[0];
          if (row === undefined) return Option.none<AuthSession>();

          const stale =
            row.last_used_at === null ||
            Date.now() - row.last_used_at.getTime() >= DEVICE_LAST_USED_INTERVAL_MS;
          if (stale) {
            yield* Effect.promise(() =>
              pool.query("UPDATE device_tokens SET last_used_at = now() WHERE id = $1", [
                row.device_id,
              ]),
            );
          }

          return Option.some<AuthSession>({
            user: { id: row.user_id, email: row.email, name: row.name },
            expiresAt: new Date(Date.now() + 86_400_000),
            credential: `device:${row.device_id}`,
            ...(headers.get("x-mend-project-scope") === "account"
              ? { projectScope: "account" }
              : {}),
          });
        });

        // An access key (docs/adr/0023-access-keys.md) is found by its id and proven by its secret's
        // hash. It works only while its person is active and still a member of the organization it
        // was created in. The stamp and the `access_key.used` audit row are one statement on the
        // database's clock: a minute between stamps, an hour between audit rows.
        const accessKeySession = Effect.fn("Auth.accessKeySession")(function* (presented: string) {
          const key = parseAccessKey(presented);
          if (key === null) return Option.none<AuthSession>();
          const rows = yield* Effect.promise(() =>
            pool.query(
              `SELECT d.token_hash, d.expires_at, u.id AS user_id, u.email, u.name,
                    (d.last_used_at IS NULL OR d.last_used_at <= now() - interval '1 minute') AS stale
               FROM device_tokens d
               JOIN "user" u ON u.id = d.user_id
               JOIN organization_members m
                 ON m.organization_id = d.organization_id AND m.user_id = d.user_id
              WHERE d.id = $1 AND d.kind = 'access_key' AND d.revoked_at IS NULL
                AND (d.expires_at IS NULL OR d.expires_at > now())
                AND u."deactivatedAt" IS NULL
              LIMIT 1`,
              [key.id],
            ),
          );
          const row = decodeAccessKeyRow(rows.rows[0]);
          if (Option.isNone(row) || !accessKeySecretMatches(key.secret, row.value.token_hash)) {
            return Option.none<AuthSession>();
          }
          if (row.value.stale) {
            yield* Effect.promise(() =>
              pool.query(
                `WITH previous AS (
                 SELECT id, user_id, organization_id, name, last_used_at FROM device_tokens
                  WHERE id = $1 FOR UPDATE
               ), stamped AS (
                 UPDATE device_tokens d SET last_used_at = now()
                   FROM previous p
                  WHERE d.id = p.id
                    AND (p.last_used_at IS NULL OR p.last_used_at <= now() - interval '1 minute')
                 RETURNING p.user_id, p.organization_id, p.name, p.last_used_at AS previous_use
               )
               INSERT INTO audit_events
                 (id, organization_id, actor_user_id, action, subject_type, subject_id, data, access_key_id)
               SELECT $2, organization_id, user_id, 'access_key.used', 'access_key', $1,
                      jsonb_build_object('name', name), $1
                 FROM stamped
                WHERE previous_use IS NULL OR previous_use <= now() - interval '1 hour'`,
                [key.id, crypto.randomUUID()],
              ),
            );
          }
          return Option.some<AuthSession>({
            user: { id: row.value.user_id, email: row.value.email, name: row.value.name },
            expiresAt: row.value.expires_at ?? new Date(Date.now() + 86_400_000),
            credential: `key:${key.id}`,
          });
        });

        const getSession = Effect.fn("Auth.getSession")(function* (headers: Headers) {
          // An embed grant is the API's to resolve, narrowed to one session (docs/adr/0031); here
          // any attempt at one, well-formed or not, is nobody, and a cookie beside it is never
          // read in its place.
          if (bearsEmbedGrant(headers)) return Option.none<AuthSession>();
          const presented = bearerOf(headers);
          if (presented?.startsWith(ACCESS_KEY_PREFIX) === true) {
            return yield* accessKeySession(presented);
          }
          if (staticToken !== "" && headers.get("authorization") === `Bearer ${staticToken}`) {
            // The machine token acts as the longest-standing active operator (docs/adr/0003), never
            // as whichever account happens to be oldest.
            const rows = yield* Effect.promise(() =>
              pool.query<{ readonly id: string; readonly email: string; readonly name: string }>(
                `SELECT u.id, u.email, u.name FROM "user" u
               JOIN instance_roles r ON r.user_id = u.id AND r.role = 'operator'
               WHERE u."deactivatedAt" IS NULL
               ORDER BY r.granted_at ASC, u.id ASC LIMIT 1`,
              ),
            );
            const row = rows.rows[0];
            if (row !== undefined) {
              return Option.some<AuthSession>({
                user: { id: row.id, email: row.email, name: row.name },
                expiresAt: new Date(Date.now() + 86_400_000),
              });
            }
          }
          const result = yield* Effect.promise(() => auth.api.getSession({ headers }));
          // Not a better-auth session: it may still be a paired device's token.
          if (result === null) return yield* deviceSession(headers);
          // A deactivated account keeps no working session (docs/adr/0003).
          if (result.user.deactivatedAt !== null && result.user.deactivatedAt !== undefined) {
            return Option.none<AuthSession>();
          }
          return Option.some<AuthSession>({
            user: {
              id: result.user.id,
              email: result.user.email,
              name: result.user.name,
            },
            expiresAt: result.session.expiresAt,
            credential: `session:${result.session.id}`,
          });
        });

        const issuePasswordReset = Effect.fnUntraced(function* (userId: string) {
          const token = randomBytes(32).toString("base64url");
          const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
          // Only the newest link works: an earlier one for the same account is spent now, so the
          // audit log's latest issue is the one that can set the password.
          yield* Effect.promise(() =>
            pool.query(
              `DELETE FROM "verification" WHERE "value" = $1 AND "identifier" LIKE 'reset-password:%'`,
              [userId],
            ),
          );
          const context = yield* Effect.promise(() => auth.$context);
          yield* Effect.promise(() =>
            context.internalAdapter.createVerificationValue({
              value: userId,
              identifier: `reset-password:${token}`,
              expiresAt,
            }),
          );
          return { token, expiresAt };
        });

        return { handler, getSession, issuePasswordReset };
      }),
    );
}

const decodeAccessKeyRow = Schema.decodeUnknownOption(
  Schema.Struct({
    token_hash: Schema.String,
    expires_at: Schema.NullOr(Schema.Date),
    user_id: Schema.String,
    email: Schema.String,
    name: Schema.String,
    stale: Schema.Boolean,
  }),
);

/** How long a handed-over reset link works. */
export const PASSWORD_RESET_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The secret sign-in sessions and page-view tokens are signed with. Required outside development:
 * a deployment that forgot it refuses to start rather than sign with a value anyone can read here.
 */
export const authSecret: Config.Config<Redacted.Redacted> = Config.Redacted(
  "BETTER_AUTH_SECRET",
).pipe(withDevelopmentDefault(Redacted.make("mend-dev-secret-do-not-deploy")));
