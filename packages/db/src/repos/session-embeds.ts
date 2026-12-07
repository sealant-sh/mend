import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  type OrganizationId,
  type ProjectId,
  SessionEmbedId,
  type SessionId,
  type WorktreeId,
} from "@mend/domain";
import { and, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { Clock, Context, DateTime, Effect, Layer, Redacted, Schema } from "effect";

import { MendDB } from "../client.ts";
import { sessionEmbeds } from "../schema/workbench.ts";
import { credentialStanding } from "./credential-standing.ts";
import { isTicketCredential, type TicketCredential } from "./upgrade-tickets.ts";

/**
 * Embed links and grants (docs/adr/0031). A link is `mel_` and 32 random bytes, works once and
 * lives a minute; the grant it is traded for is `meg_` and 32 random bytes and lives twelve hours
 * from the mint, never renewed. Both are stored only as their sha256, which is also the lookup
 * key, and both stand only while the credential that minted them stands.
 */
export const EMBED_LINK_TTL_MS = 60_000;
export const EMBED_GRANT_TTL_MS = 12 * 60 * 60 * 1000;

const LINK_PATTERN = /^mel_[A-Za-z0-9_-]{43}$/;
const GRANT_PATTERN = /^meg_[A-Za-z0-9_-]{43}$/;

export const isEmbedLinkSecret = (value: string): boolean => LINK_PATTERN.test(value);
export const isEmbedGrantSecret = (value: string): boolean => GRANT_PATTERN.test(value);

const hashSecret = (secret: Redacted.Redacted): string =>
  createHash("sha256").update(Redacted.value(secret), "utf8").digest("hex");

const mintSecret = (prefix: "mel_" | "meg_"): Redacted.Redacted =>
  Redacted.make(`${prefix}${randomBytes(32).toString("base64url")}`);

/** What a grant may reach, and as whom (docs/adr/0031, "What a grant can do"). */
export interface EmbedScope {
  readonly embedId: SessionEmbedId;
  readonly userId: string;
  /** The sign-in, device or access key that minted the link: the grant acts as it. */
  readonly credential: TicketCredential;
  readonly organizationId: OrganizationId;
  readonly projectId: ProjectId;
  readonly sessionId: SessionId;
  readonly worktreeId: WorktreeId;
  readonly frameOrigin: string;
  /** The tool that asked for the link, as it named itself. */
  readonly client: string;
  readonly expiresAt: Date;
}

/** A grant that stands, and the account it acts for. */
export interface EmbedCaller {
  readonly scope: EmbedScope;
  readonly user: { readonly id: string; readonly email: string; readonly name: string };
}

export interface NewEmbedLink {
  readonly userId: string;
  readonly credential: TicketCredential;
  readonly organizationId: OrganizationId;
  readonly projectId: ProjectId;
  readonly sessionId: SessionId;
  readonly worktreeId: WorktreeId;
  /** Already held to `embedFrameOrigin` by the caller. */
  readonly frameOrigin: string;
  readonly client: string;
}

export class SessionEmbedStorageError extends Schema.TaggedError<SessionEmbedStorageError>()(
  "SessionEmbedStorageError",
  {
    operation: Schema.Literals([
      "mint",
      "frame",
      "redeem",
      "resolve",
      "standing",
      "count",
      "revoke",
    ]),
    cause: Schema.Defect(),
  },
) {}

export class SessionEmbedsRepo extends Context.Service<
  SessionEmbedsRepo,
  {
    /** A new link for one session and one frame origin; the secret is returned once. */
    readonly mint: (input: NewEmbedLink) => Effect.Effect<
      {
        readonly id: SessionEmbedId;
        readonly link: Redacted.Redacted;
        readonly expiresAt: Date;
      },
      SessionEmbedStorageError
    >;
    /**
     * The frame origin of a live row, or null. Live: unspent and unexpired, or traded for a grant
     * that is unexpired and unrevoked; either way, its credential still stands.
     */
    readonly frameOrigin: (
      id: SessionEmbedId,
    ) => Effect.Effect<string | null, SessionEmbedStorageError>;
    /**
     * Spend a link and answer its grant; `null` when the link does not redeem, `"ceiling"` when its
     * account already holds `ceiling` live grants (the link stays unspent). A ceiling of 0 is off. One transaction, under
     * a lock per account, counts the account's live grants and then sets the grant only when the
     * row is this id, the secret matches, it is unspent and unexpired, and it stands: of racing
     * requests exactly one wins, no sequence of trades passes the ceiling, and a wrong guess spends
     * nothing.
     */
    readonly redeem: (input: {
      readonly id: SessionEmbedId;
      readonly link: Redacted.Redacted;
      readonly ceiling: number;
    }) => Effect.Effect<
      { readonly grant: Redacted.Redacted; readonly scope: EmbedScope } | "ceiling" | null,
      SessionEmbedStorageError
    >;
    /**
     * The scope of a grant that stands now, with its account, or null. Every request with a grant
     * asks this.
     */
    readonly resolve: (
      grant: Redacted.Redacted,
    ) => Effect.Effect<EmbedCaller | null, SessionEmbedStorageError>;
    /** For each id, in order, whether its grant still stands: the open streams' recheck. */
    readonly standing: (
      ids: ReadonlyArray<SessionEmbedId>,
    ) => Effect.Effect<ReadonlyArray<boolean>, SessionEmbedStorageError>;
    /** Grants of one account that stand now, counted against its budget. */
    readonly liveGrants: (userId: string) => Effect.Effect<number, SessionEmbedStorageError>;
    /**
     * Ends, for good, every link and grant of a project whose account can no longer see it: called
     * when the project turns private or changes hands, so seeing it again revives none.
     */
    readonly revokeUnseen: (projectId: ProjectId) => Effect.Effect<void, SessionEmbedStorageError>;
  }
>()("@mend/db/repos/SessionEmbedsRepo") {
  static readonly layer: Layer.Layer<SessionEmbedsRepo, never, MendDB> = Layer.effect(
    SessionEmbedsRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;

      const mint = Effect.fnUntraced(function* (input: NewEmbedLink) {
        const now = yield* DateTime.nowAsDate;
        const id = SessionEmbedId.make(randomUUID());
        const link = mintSecret("mel_");
        const expiresAt = new Date(now.getTime() + EMBED_LINK_TTL_MS);
        yield* db
          .insert(sessionEmbeds)
          .values({
            id,
            userId: input.userId,
            credential: input.credential,
            organizationId: input.organizationId,
            projectId: input.projectId,
            sessionId: input.sessionId,
            worktreeId: input.worktreeId,
            frameOrigin: input.frameOrigin,
            client: input.client,
            linkHash: hashSecret(link),
            linkExpiresAt: expiresAt,
            grantExpiresAt: new Date(now.getTime() + EMBED_GRANT_TTL_MS),
            createdAt: now,
          })
          .pipe(failed("mint"));
        return { id, link, expiresAt };
      });

      const frameOrigin = Effect.fnUntraced(function* (id: SessionEmbedId) {
        const now = yield* DateTime.nowAsDate;
        const rows = yield* db
          .select({ frameOrigin: sessionEmbeds.frameOrigin })
          .from(sessionEmbeds)
          .where(and(eq(sessionEmbeds.id, id), rowLive(now)))
          .pipe(failed("frame"));
        return rows[0]?.frameOrigin ?? null;
      });

      const redeem = Effect.fnUntraced(function* (input: {
        readonly id: SessionEmbedId;
        readonly link: Redacted.Redacted;
        readonly ceiling: number;
      }) {
        if (!isEmbedLinkSecret(Redacted.value(input.link))) return null;
        const now = yield* DateTime.nowAsDate;
        const grant = mintSecret("meg_");
        const unspent = and(
          eq(sessionEmbeds.id, input.id),
          eq(sessionEmbeds.linkHash, hashSecret(input.link)),
          isNull(sessionEmbeds.redeemedAt),
          isNull(sessionEmbeds.revokedAt),
          gt(sessionEmbeds.linkExpiresAt, now),
          stands(now),
        );
        return yield* db
          .transaction((tx) =>
            Effect.gen(function* () {
              const [row] = yield* tx
                .select({ userId: sessionEmbeds.userId })
                .from(sessionEmbeds)
                .where(unspent);
              if (row === undefined) return null;
              // One account's trades queue here, so the count below holds until this one commits.
              yield* tx.execute(
                sql`SELECT pg_advisory_xact_lock(hashtext(${`mend:embed-grants:${row.userId}`}))`,
              );
              const [held] = yield* tx
                .select({ live: count() })
                .from(sessionEmbeds)
                .where(and(eq(sessionEmbeds.userId, row.userId), grantLive(now)));
              // A ceiling of 0 is off, as `overCeiling` reads it at the mint.
              if (input.ceiling > 0 && (held?.live ?? 0) >= input.ceiling)
                return "ceiling" as const;
              const rows = yield* tx
                .update(sessionEmbeds)
                .set({ grantHash: hashSecret(grant), redeemedAt: now })
                .where(unspent)
                .returning(scopeColumns);
              const scope = scopeOf(rows[0]);
              return scope === null ? null : { grant, scope };
            }),
          )
          .pipe(failed("redeem"));
      });

      const resolve = Effect.fnUntraced(function* (grant: Redacted.Redacted) {
        if (!isEmbedGrantSecret(Redacted.value(grant))) return null;
        const now = yield* DateTime.nowAsDate;
        const rows = yield* db
          .select({
            ...scopeColumns,
            // better-auth's table has no Drizzle declaration here; `stands` already requires the row.
            email: sql<string>`(SELECT u.email FROM "user" u WHERE u.id = ${sessionEmbeds.userId})`,
            name: sql<string>`(SELECT u.name FROM "user" u WHERE u.id = ${sessionEmbeds.userId})`,
          })
          .from(sessionEmbeds)
          .where(and(eq(sessionEmbeds.grantHash, hashSecret(grant)), grantLive(now)))
          .pipe(failed("resolve"));
        const row = rows[0];
        const scope = scopeOf(row);
        return scope === null || row === undefined
          ? null
          : { scope, user: { id: scope.userId, email: row.email, name: row.name } };
      });

      const standing = Effect.fnUntraced(function* (ids: ReadonlyArray<SessionEmbedId>) {
        if (ids.length === 0) return [];
        const now = yield* DateTime.nowAsDate;
        const rows = yield* db
          .select({ id: sessionEmbeds.id })
          .from(sessionEmbeds)
          .where(and(inArray(sessionEmbeds.id, [...new Set(ids)]), grantLive(now)))
          .pipe(failed("standing"));
        const live = new Set<string>(rows.map((row) => row.id));
        return ids.map((id) => live.has(id));
      });

      const liveGrants = Effect.fnUntraced(function* (userId: string) {
        const now = yield* DateTime.nowAsDate;
        const rows = yield* db
          .select({ live: count() })
          .from(sessionEmbeds)
          .where(and(eq(sessionEmbeds.userId, userId), grantLive(now)))
          .pipe(failed("count"));
        return rows[0]?.live ?? 0;
      });

      const revokeUnseen = (projectId: ProjectId) =>
        revokeUnseenEmbeds(projectId).pipe(Effect.provideService(MendDB, db), failed("revoke"));

      return { mint, frameOrigin, redeem, resolve, standing, liveGrants, revokeUnseen };
    }),
  );

  /** Rows held in memory, for route tests; every credential stands (`makeSessionEmbedsMemory`). */
  static readonly layerMemory: Layer.Layer<SessionEmbedsRepo> = Layer.effect(
    SessionEmbedsRepo,
    Clock.clockWith((clock) =>
      Effect.succeed(makeSessionEmbedsMemory(() => clock.currentTimeMillisUnsafe())),
    ),
  );
}

/** One row of the memory repo. */
interface MemoryRow {
  readonly input: NewEmbedLink;
  readonly id: SessionEmbedId;
  readonly linkHash: string;
  readonly linkExpiresAt: number;
  readonly grantExpiresAt: number;
  grantHash: string | null;
}

const scopeOfRow = (row: MemoryRow): EmbedScope => ({
  embedId: row.id,
  userId: row.input.userId,
  credential: row.input.credential,
  organizationId: row.input.organizationId,
  projectId: row.input.projectId,
  sessionId: row.input.sessionId,
  worktreeId: row.input.worktreeId,
  frameOrigin: row.input.frameOrigin,
  client: row.input.client,
  expiresAt: new Date(row.grantExpiresAt),
});

/**
 * Embed links and grants held in memory, with the Postgres repo's rules on use, expiry and
 * revocation. A credential stands unless `revoked` names it; accounts are named by `users`.
 */
export const makeSessionEmbedsMemory = (
  clock: () => number = Date.now,
  revoked: ReadonlySet<string> = new Set(),
  users: ReadonlyMap<string, { readonly email: string; readonly name: string }> = new Map(),
): SessionEmbedsRepo["Service"] => {
  const rows = new Map<string, MemoryRow>();
  const stands = (row: MemoryRow) => !revoked.has(row.input.credential);
  const grantLive = (row: MemoryRow) =>
    row.grantHash !== null && row.grantExpiresAt > clock() && stands(row);
  return {
    mint: (input) =>
      Effect.sync(() => {
        const id = SessionEmbedId.make(randomUUID());
        const link = mintSecret("mel_");
        const now = clock();
        rows.set(id, {
          input,
          id,
          linkHash: hashSecret(link),
          linkExpiresAt: now + EMBED_LINK_TTL_MS,
          grantExpiresAt: now + EMBED_GRANT_TTL_MS,
          grantHash: null,
        });
        return { id, link, expiresAt: new Date(now + EMBED_LINK_TTL_MS) };
      }),
    frameOrigin: (id) =>
      Effect.sync(() => {
        const row = rows.get(id);
        if (row === undefined) return null;
        const unspent = row.grantHash === null && row.linkExpiresAt > clock() && stands(row);
        return unspent || grantLive(row) ? row.input.frameOrigin : null;
      }),
    redeem: ({ id, link, ceiling }) =>
      Effect.sync(() => {
        const row = rows.get(id);
        if (
          row === undefined ||
          row.grantHash !== null ||
          row.linkHash !== hashSecret(link) ||
          row.linkExpiresAt <= clock() ||
          !stands(row)
        ) {
          return null;
        }
        const held = [...rows.values()].filter(
          (each) => each.input.userId === row.input.userId && grantLive(each),
        ).length;
        if (ceiling > 0 && held >= ceiling) return "ceiling" as const;
        const grant = mintSecret("meg_");
        row.grantHash = hashSecret(grant);
        return { grant, scope: scopeOfRow(row) };
      }),
    resolve: (grant) =>
      Effect.sync(() => {
        const hash = hashSecret(grant);
        const row = [...rows.values()].find((candidate) => candidate.grantHash === hash);
        if (row === undefined || !grantLive(row)) return null;
        const user = users.get(row.input.userId) ?? { email: "", name: "" };
        return { scope: scopeOfRow(row), user: { id: row.input.userId, ...user } };
      }),
    standing: (ids) =>
      Effect.sync(() =>
        ids.map((id) => {
          const row = rows.get(id);
          return row !== undefined && grantLive(row);
        }),
      ),
    liveGrants: (userId) =>
      Effect.sync(
        () =>
          [...rows.values()].filter((row) => row.input.userId === userId && grantLive(row)).length,
      ),
    // The memory repo holds no projects: every account it knows sees every project.
    revokeUnseen: () => Effect.void,
  };
};

const scopeColumns = {
  id: sessionEmbeds.id,
  userId: sessionEmbeds.userId,
  credential: sessionEmbeds.credential,
  organizationId: sessionEmbeds.organizationId,
  projectId: sessionEmbeds.projectId,
  sessionId: sessionEmbeds.sessionId,
  worktreeId: sessionEmbeds.worktreeId,
  frameOrigin: sessionEmbeds.frameOrigin,
  client: sessionEmbeds.client,
  grantExpiresAt: sessionEmbeds.grantExpiresAt,
};

type ScopeRow = {
  readonly id: SessionEmbedId;
  readonly userId: string;
  readonly credential: string;
  readonly organizationId: OrganizationId;
  readonly projectId: ProjectId;
  readonly sessionId: SessionId;
  readonly worktreeId: WorktreeId;
  readonly frameOrigin: string;
  readonly client: string;
  readonly grantExpiresAt: Date;
};

const scopeOf = (row: ScopeRow | undefined): EmbedScope | null =>
  row === undefined || !isTicketCredential(row.credential)
    ? null
    : {
        embedId: row.id,
        userId: row.userId,
        credential: row.credential,
        organizationId: row.organizationId,
        projectId: row.projectId,
        sessionId: row.sessionId,
        worktreeId: row.worktreeId,
        frameOrigin: row.frameOrigin,
        client: row.client,
        expiresAt: row.grantExpiresAt,
      };

/** The minting credential still stands for its own account, and that account is active. */
/**
 * Ends, for good, every link and grant of a project whose account no longer sees it. The access
 * change that caused it runs this in its own transaction (a project turning private or changing
 * hands), so the change and the revocation commit together or not at all (docs/adr/0031).
 */
export const revokeUnseenEmbeds = (projectId: ProjectId) =>
  Effect.gen(function* () {
    const db = yield* MendDB;
    const now = yield* DateTime.nowAsDate;
    yield* db
      .update(sessionEmbeds)
      .set({ revokedAt: now })
      .where(
        and(
          eq(sessionEmbeds.projectId, projectId),
          isNull(sessionEmbeds.revokedAt),
          sql`NOT ${seesProject}`,
        ),
      );
  });

/**
 * The account still sees the row's project as `canSeeProject` says: a member of its organization,
 * the project not being removed, and shared or theirs. Per request, `ProjectAccess` applies the
 * credential's own rules on top.
 */
const seesProject = sql<boolean>`EXISTS (SELECT 1 FROM projects p
  JOIN organization_members m ON m.organization_id = p.organization_id
    AND m.user_id = ${sessionEmbeds.userId}
  WHERE p.id = ${sessionEmbeds.projectId}
    AND p.organization_id = ${sessionEmbeds.organizationId}
    AND p.removed_at IS NULL
    AND (p.visibility = 'shared' OR p.created_by_user_id = ${sessionEmbeds.userId}))`;

/**
 * A row stands while the credential that minted it does, its account is active, and that account
 * still sees the project: the frame lookup, the trade, every request and the streams' recheck all
 * read this one rule (docs/adr/0031).
 */
const stands = (now: Date) => sql<boolean>`(
  ${credentialStanding(sessionEmbeds.credential, now, sessionEmbeds.userId)}
  AND EXISTS (SELECT 1 FROM "user" u
    WHERE u.id = ${sessionEmbeds.userId} AND u."deactivatedAt" IS NULL)
  AND ${seesProject})`;

const grantLive = (now: Date) => sql<boolean>`(${sessionEmbeds.grantHash} IS NOT NULL
  AND ${sessionEmbeds.revokedAt} IS NULL
  AND ${sessionEmbeds.grantExpiresAt} > ${now.toISOString()}::timestamptz
  AND ${stands(now)})`;

const rowLive = (now: Date) =>
  sql<boolean>`((${sessionEmbeds.redeemedAt} IS NULL AND ${sessionEmbeds.revokedAt} IS NULL
    AND ${sessionEmbeds.linkExpiresAt} > ${now.toISOString()}::timestamptz AND ${stands(now)})
    OR ${grantLive(now)})`;

const failed =
  (operation: SessionEmbedStorageError["operation"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new SessionEmbedStorageError({ operation, cause })));
