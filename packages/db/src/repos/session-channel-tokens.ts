import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { and, eq, isNull, lt } from "drizzle-orm";
import { Clock, DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { failTransientStorage, type StorageUnavailable } from "../errors.ts";
import { sessionChannelTokens } from "../schema/workbench.ts";

/**
 * Per-session capability tokens for the network session channel (docs/KUBERNETES.md).
 *
 * Possession of `/run/mend/mend.sock` is what authorises a Docker workspace to operate on its
 * session. A Kubernetes workspace cannot mount a socket across nodes, so it holds a token that
 * grants EXACTLY the same scope — the closures pre-bound to that one session — and nothing
 * else: no user, no project, no other session. Only the sha256 of the token is stored, so a
 * Mend restart verifies deterministically and a database read never yields the secret.
 *
 * One token per launch — one physical executor, named by its create's idempotency key (cross-repo
 * decision 5, migration 0083): issued before the create (cold or hot-pool; the pooled id becomes
 * the session id at claim, so the token follows), revoked once that executor's end is observed.
 * A new launch never reuses or rotates another's token: an executor whose stop was kept for
 * recovery, or whose create was never answered, still ships with its own. A revoked row stays.
 */
export const hashSessionChannelToken = (token: string): string =>
  createHash("sha256").update(token, "utf8").digest("hex");

/**
 * The session a person's token row names (docs/adr/0016, decision 4): no session's id, ever
 * (session ids carry no colon), so a server that predates person tokens never matches it.
 */
export const personTokenSession = (accountId: string): string => `person:${accountId}`;

/**
 * The session a one-off write's token row names (a pasted image, mend#615 review 3): the person's,
 * marked apart, so nothing that revokes a person's tokens in bulk (`revokePerson`) ever reaches
 * it. Only its own write revokes it (`revokeToken`), and it lapses `WRITE_TOKEN_TTL_MS` after it
 * was issued whatever happens to that write.
 */
export const writeTokenSession = (accountId: string): string => `person-write:${accountId}`;
const isWriteTokenSession = (sessionId: string): boolean => sessionId.startsWith("person-write:");

/**
 * How long a one-off write's token is accepted after it is issued: the longest a write waits for
 * its exec on a busy instance (sealant's run-exec queue) and runs, with room to spare. A revocation
 * lost to a store outage or a restart is bounded by it.
 */
export const WRITE_TOKEN_TTL_MS = 15 * 60_000;

/** 32 random bytes, base64url: 43 characters, no padding, safe in env and headers. */
export const mintSessionChannelToken = (): string => randomBytes(32).toString("base64url");

const constantTimeEquals = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

export class SessionChannelTokensRepo extends Context.Service<
  SessionChannelTokensRepo,
  {
    /**
     * Mint and persist a fresh token for one physical executor of the session — its launch
     * (`launchId`, the create's idempotency key; cross-repo decision 5) — and return the plaintext
     * ONCE. Every other token stays as it is: an executor that may still need its own token is
     * never cut off by another launch's.
     */
    readonly issue: (sessionId: string, launchId: string) => Effect.Effect<string>;
    /**
     * Mint one person's token in a launch (docs/adr/0016, decision 4): what the SSH shim and the
     * `mend` helper of that person's processes present, from `~/.mend/session-token`, so the
     * server signs and acts as `accountId`. The token is good for any session live in the launch
     * that the person may act on, which the server checks per request; its row names no session
     * but `personTokenSession(accountId)`, so a server that predates person tokens (and ignores
     * `account_id`) never takes it for any session's own token. Revoked with the launch.
     */
    readonly issuePerson: (launchId: string, accountId: string) => Effect.Effect<string>;
    /**
     * Mint one person's token for one one-off write in a launch (a pasted image, mend#615 review
     * 3): accepted only to redeem pickups, for `WRITE_TOKEN_TTL_MS`, and never revoked by anything
     * but `revokeToken` or the launch's end (`revokeLaunch`).
     */
    readonly issueWrite: (launchId: string, accountId: string) => Effect.Effect<string>;
    /**
     * The launch a live (unrevoked) launch token of that session was issued for, or null. The
     * token is verified before anything is resolved from it. A person's token never verifies
     * here: it is resolved (`resolve`) and checked against the session it names.
     */
    readonly verify: (sessionId: string, token: string) => Effect.Effect<string | null>;
    /**
     * The session, the launch and the person (null for the launch's own token) a bare token
     * belongs to, or null. sealantd's capture registrar presents the token alone (ADR-0002
     * "Session channel routes": one token, two names); the hash is the lookup key, so the secret
     * never meets a comparison the database could time.
     */
    readonly resolve: (token: string) => Effect.Effect<{
      readonly sessionId: string;
      readonly launchId: string;
      readonly accountId: string | null;
      /**
       * A one-off write's token (`issueWrite`): it redeems that write's pickups and nothing else.
       * One past `WRITE_TOKEN_TTL_MS` resolves to null, as a revoked one does.
       */
      readonly writeOnly: boolean;
    } | null>;
    /** Revoke every token of the session. Idempotent. */
    readonly revoke: (sessionId: string) => Effect.Effect<void>;
    /** Revoke the tokens of one launch — its executor's end was observed. Idempotent. */
    readonly revokeLaunch: (launchId: string) => Effect.Effect<void>;
    /**
     * Revoke one person's tokens in one launch issued before `issuedBefore` (docs/adr/0016,
     * decision 4): their logins there were released, with their last process, or their start was
     * refused. A token minted for a start after that moment stays, and so do the launch's own
     * token and everyone else's. Idempotent.
     */
    readonly revokePerson: (
      launchId: string,
      accountId: string,
      issuedBefore: Date,
    ) => Effect.Effect<void>;
    /**
     * Revoke exactly this token, whoever's it is: a one-off write's own person token (a pasted
     * image, mend#615 review), whose end must leave every other token of that person, a concurrent
     * write's included, as it was. Idempotent. Storage that is briefly unreachable fails typed,
     * for a caller that tries again; any other failure is a defect.
     */
    readonly revokeToken: (token: string) => Effect.Effect<void, StorageUnavailable>;
  }
>()("@mend/db/repos/SessionChannelTokensRepo") {
  static readonly layer: Layer.Layer<SessionChannelTokensRepo, never, MendDB> = Layer.effect(
    SessionChannelTokensRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;

      const issue = Effect.fnUntraced(function* (sessionId: string, launchId: string) {
        const token = mintSessionChannelToken();
        const tokenHash = hashSessionChannelToken(token);
        yield* db
          .insert(sessionChannelTokens)
          .values({
            tokenHash,
            sessionId,
            launchId,
            createdAt: yield* DateTime.nowAsDate,
            revokedAt: null,
          })
          .pipe(Effect.orDie);
        return token;
      });

      const issuePerson = Effect.fnUntraced(function* (launchId: string, accountId: string) {
        const token = mintSessionChannelToken();
        const tokenHash = hashSessionChannelToken(token);
        yield* db
          .insert(sessionChannelTokens)
          .values({
            tokenHash,
            sessionId: personTokenSession(accountId),
            launchId,
            accountId,
            createdAt: yield* DateTime.nowAsDate,
            revokedAt: null,
          })
          .pipe(Effect.orDie);
        return token;
      });

      const issueWrite = Effect.fnUntraced(function* (launchId: string, accountId: string) {
        const token = mintSessionChannelToken();
        yield* db
          .insert(sessionChannelTokens)
          .values({
            tokenHash: hashSessionChannelToken(token),
            sessionId: writeTokenSession(accountId),
            launchId,
            accountId,
            createdAt: yield* DateTime.nowAsDate,
            revokedAt: null,
          })
          .pipe(Effect.orDie);
        return token;
      });

      const liveRowOf = (token: string) =>
        db
          .select({
            sessionId: sessionChannelTokens.sessionId,
            launchId: sessionChannelTokens.launchId,
            accountId: sessionChannelTokens.accountId,
            createdAt: sessionChannelTokens.createdAt,
          })
          .from(sessionChannelTokens)
          .where(
            and(
              eq(sessionChannelTokens.tokenHash, hashSessionChannelToken(token)),
              isNull(sessionChannelTokens.revokedAt),
            ),
          )
          .limit(1)
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows[0] ?? null),
          );

      const verify = Effect.fnUntraced(function* (sessionId: string, token: string) {
        const row = yield* liveRowOf(token);
        return row !== null &&
          row.accountId === null &&
          constantTimeEquals(row.sessionId, sessionId)
          ? row.launchId
          : null;
      });

      const resolve = Effect.fnUntraced(function* (token: string) {
        const row = yield* liveRowOf(token);
        if (row === null) return null;
        const writeOnly = isWriteTokenSession(row.sessionId);
        if (
          writeOnly &&
          row.createdAt.getTime() + WRITE_TOKEN_TTL_MS <= (yield* Clock.currentTimeMillis)
        )
          return null;
        return {
          sessionId: row.sessionId,
          launchId: row.launchId,
          accountId: row.accountId,
          writeOnly,
        };
      });

      const revoke = Effect.fnUntraced(function* (sessionId: string) {
        yield* db
          .update(sessionChannelTokens)
          .set({ revokedAt: yield* DateTime.nowAsDate })
          .where(
            and(
              eq(sessionChannelTokens.sessionId, sessionId),
              isNull(sessionChannelTokens.revokedAt),
            ),
          )
          .pipe(Effect.orDie);
      });

      const revokeLaunch = Effect.fnUntraced(function* (launchId: string) {
        yield* db
          .update(sessionChannelTokens)
          .set({ revokedAt: yield* DateTime.nowAsDate })
          .where(
            and(
              eq(sessionChannelTokens.launchId, launchId),
              isNull(sessionChannelTokens.revokedAt),
            ),
          )
          .pipe(Effect.orDie);
      });

      const revokePerson = Effect.fnUntraced(function* (
        launchId: string,
        accountId: string,
        issuedBefore: Date,
      ) {
        yield* db
          .update(sessionChannelTokens)
          .set({ revokedAt: yield* DateTime.nowAsDate })
          .where(
            and(
              eq(sessionChannelTokens.launchId, launchId),
              eq(sessionChannelTokens.sessionId, personTokenSession(accountId)),
              eq(sessionChannelTokens.accountId, accountId),
              lt(sessionChannelTokens.createdAt, issuedBefore),
              isNull(sessionChannelTokens.revokedAt),
            ),
          )
          .pipe(Effect.orDie);
      });

      const revokeToken = Effect.fnUntraced(function* (token: string) {
        yield* db
          .update(sessionChannelTokens)
          .set({ revokedAt: yield* DateTime.nowAsDate })
          .where(
            and(
              eq(sessionChannelTokens.tokenHash, hashSessionChannelToken(token)),
              isNull(sessionChannelTokens.revokedAt),
            ),
          )
          .pipe(failTransientStorage("revokeToken"));
      });

      return {
        issue,
        issuePerson,
        issueWrite,
        verify,
        resolve,
        revoke,
        revokeLaunch,
        revokePerson,
        revokeToken,
      };
    }),
  );

  /**
   * In-memory implementation with the same contract — for tests and for deployments that never
   * enable the network channel (no table traffic).
   */
  static readonly layerMemory: Layer.Layer<SessionChannelTokensRepo> = Layer.sync(
    SessionChannelTokensRepo,
    () => {
      const rows = new Map<
        string,
        {
          readonly sessionId: string;
          readonly launchId: string;
          readonly accountId: string | null;
          readonly createdAt: number;
          revoked: boolean;
        }
      >();
      const liveRowOf = (token: string) => {
        const row = rows.get(hashSessionChannelToken(token));
        return row === undefined || row.revoked ? null : row;
      };
      const revokeWhere = (
        matches: (row: {
          readonly sessionId: string;
          readonly launchId: string;
          readonly accountId: string | null;
          readonly createdAt: number;
        }) => boolean,
      ) =>
        Effect.sync(() => {
          for (const row of rows.values()) if (matches(row)) row.revoked = true;
        });
      return {
        issue: (sessionId, launchId) =>
          Effect.map(Clock.currentTimeMillis, (createdAt) => {
            const token = mintSessionChannelToken();
            rows.set(hashSessionChannelToken(token), {
              sessionId,
              launchId,
              accountId: null,
              createdAt,
              revoked: false,
            });
            return token;
          }),
        issuePerson: (launchId, accountId) =>
          Effect.map(Clock.currentTimeMillis, (createdAt) => {
            const token = mintSessionChannelToken();
            rows.set(hashSessionChannelToken(token), {
              sessionId: personTokenSession(accountId),
              launchId,
              accountId,
              createdAt,
              revoked: false,
            });
            return token;
          }),
        issueWrite: (launchId, accountId) =>
          Effect.map(Clock.currentTimeMillis, (createdAt) => {
            const token = mintSessionChannelToken();
            rows.set(hashSessionChannelToken(token), {
              sessionId: writeTokenSession(accountId),
              launchId,
              accountId,
              createdAt,
              revoked: false,
            });
            return token;
          }),
        verify: (sessionId, token) =>
          Effect.sync(() => {
            const row = liveRowOf(token);
            return row !== null && row.accountId === null && row.sessionId === sessionId
              ? row.launchId
              : null;
          }),
        resolve: (token) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const row = liveRowOf(token);
            if (row === null) return null;
            const writeOnly = isWriteTokenSession(row.sessionId);
            if (writeOnly && row.createdAt + WRITE_TOKEN_TTL_MS <= now) return null;
            return {
              sessionId: row.sessionId,
              launchId: row.launchId,
              accountId: row.accountId,
              writeOnly,
            };
          }),
        revoke: (sessionId) => revokeWhere((row) => row.sessionId === sessionId),
        revokeLaunch: (launchId) => revokeWhere((row) => row.launchId === launchId),
        revokePerson: (launchId, accountId, issuedBefore) =>
          revokeWhere(
            (row) =>
              row.launchId === launchId &&
              row.accountId === accountId &&
              row.sessionId === personTokenSession(accountId) &&
              row.createdAt < issuedBefore.getTime(),
          ),
        revokeToken: (token) =>
          Effect.sync(() => {
            const row = rows.get(hashSessionChannelToken(token));
            if (row !== undefined) row.revoked = true;
          }),
      };
    },
  );
}
