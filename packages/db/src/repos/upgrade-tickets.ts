import { createHash, randomBytes } from "node:crypto";

import type { UpgradeTicketTarget as ClientUpgradeTicketTarget } from "@mend/api-contracts";
import type { OrganizationId } from "@mend/domain";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { Clock, DateTime, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { upgradeTickets } from "../schema/workbench.ts";
import { credentialStanding } from "./credential-standing.ts";
import { isRemovedProject, RemovedProjectError } from "./removal-fences.ts";

/**
 * Upgrade tickets (docs/adr/0004-access-without-a-private-network.md, "Upgrade tickets"; MEND-08).
 *
 * A browser cannot set a header on a WebSocket and a WebView cannot set one on a page load, so a
 * credential has to ride those URLs. A ticket is that credential made worthless anywhere else:
 * single use, thirty seconds to live, bound to one account, one target, that target's exact
 * parameters, and the sign-in or paired device that minted it. Only its sha256 is stored, and the
 * hash is the lookup key, so the secret never meets a comparison the database could time.
 */
export const UPGRADE_TICKET_TTL_MS = 30_000;

/**
 * How long an embed page may keep reconnecting without going back to the app for a new URL,
 * counted from the moment the app minted that URL's ticket. A renewal ticket lives only in that
 * page's memory and is sent only in a request body; it is the one ticket that is not single use
 * (a lost reply would otherwise strand the page), and it ends at this deadline, however often it
 * was used, or when the credential that minted it goes, whichever is first.
 */
export const UPGRADE_RENEWAL_TTL_MS = 12 * 60 * 60 * 1000;

/**
 * What a ticket opens: every target a client may mint, plus the three only the server mints.
 * `tty-embed` opens the embed page, which exchanges it for a `tty` ticket and a `tty-renew` ticket;
 * `tty-renew` is exchanged the same way when the page reconnects. `screen-embed` and
 * `screen-renew` do the same for a screen's embed page and its `screen` socket.
 */
export type UpgradeTicketTarget =
  | ClientUpgradeTicketTarget
  | "tty-renew"
  | "screen-renew"
  | "preview";

export const hashUpgradeTicket = (ticket: string): string =>
  createHash("sha256").update(ticket, "utf8").digest("hex");

/** `mut_` + 32 random bytes, base64url: recognisable in a log, and never a session or device token. */
export const mintUpgradeTicket = (): string => `mut_${randomBytes(32).toString("base64url")}`;

export const isUpgradeTicket = (value: string): boolean => /^mut_[A-Za-z0-9_-]{43}$/.test(value);

/**
 * The parameters a ticket is bound to, as one string: sorted `key=value` pairs of the addressing
 * parameters only. The route builds the same string from its own query and the two must be equal,
 * so a ticket minted for one session or service opens no other.
 */
export const upgradeTicketScope = (params: Readonly<Record<string, string | null | undefined>>) =>
  Object.entries(params)
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .toSorted()
    .join("&");

export const previewTicketScope = (at: { readonly previewId: string; readonly origin: string }) =>
  upgradeTicketScope({ preview: at.previewId, origin: at.origin });

/**
 * The credential that minted a ticket, as stored: a sign-in (`session:<id>`), a paired device or
 * an access key (`key:<id>`, docs/adr/0023-access-keys.md).
 */
export type TicketCredential = `session:${string}` | `device:${string}` | `key:${string}`;

export const isTicketCredential = (value: string | null | undefined): value is TicketCredential =>
  typeof value === "string" && /^(session|device|key):.+$/.test(value);

/** A spent (or, for a renewal, shown) ticket: whose it was and what it inherits. */
export interface SpentUpgradeTicket {
  readonly userId: string;
  readonly credential: TicketCredential | null;
  readonly projectOrganizationId?: OrganizationId;
  readonly expiresAt: Date;
}

/** A relative lifetime or a retained absolute deadline, never both. */
type UpgradeTicketMintInput = {
  readonly userId: string;
  readonly target: UpgradeTicketTarget;
  readonly scope: string;
  /** Null only for a credential with no row, such as the dev token. */
  readonly credential: TicketCredential | null;
  readonly projectOrganizationId?: OrganizationId;
  /** Evaluation time; omitted uses the implementation's clock. */
  readonly now?: Date;
} & (
  | {
      /** Thirty seconds unless stated; renewal tickets use a longer lifetime. */
      readonly ttlMs?: number;
      readonly expiresAt?: never;
    }
  | {
      /** Preserve this cutoff regardless of when mint runs; it can already have passed. */
      readonly expiresAt: Date;
      readonly ttlMs?: never;
    }
);

export class UpgradeTicketsRepo extends Context.Service<
  UpgradeTicketsRepo,
  {
    /**
     * Mint and persist a ticket; returns the plaintext ONCE. Fails with `RemovedProjectError` when
     * the ticket's project was removed (migration 0167 refuses the insert).
     */
    readonly mint: (
      input: UpgradeTicketMintInput,
    ) => Effect.Effect<{ readonly ticket: string; readonly expiresAt: Date }, RemovedProjectError>;
    /**
     * Spend a ticket, or null. One statement deletes it only when it is unexpired, for exactly
     * this target and scope, and minted by a credential that still stands (the sign-in exists and
     * has not expired; the device is not revoked). Two requests racing the same ticket cannot both
     * win, and a wrong guess spends nothing. `keep` answers the same question without deleting:
     * how a renewal ticket is shown.
     */
    readonly consume: (input: {
      readonly ticket: string;
      readonly target: UpgradeTicketTarget;
      readonly scope: string;
      readonly keep?: boolean;
      /** Evaluation time; omitted uses the implementation's clock. */
      readonly now?: Date;
    }) => Effect.Effect<SpentUpgradeTicket | null>;
    /** Whether the credential a ticket was minted by still stands. Null always does. */
    readonly credentialStands: (credential: TicketCredential | null) => Effect.Effect<boolean>;
  }
>()("@mend/db/repos/UpgradeTicketsRepo") {
  static readonly layer: Layer.Layer<UpgradeTicketsRepo, never, MendDB> = Layer.effect(
    UpgradeTicketsRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;

      const mint = Effect.fnUntraced(
        function* (input: UpgradeTicketMintInput) {
          const now = input.now ?? (yield* DateTime.nowAsDate);
          // Expired rows are dead weight, and minting is the only thing that grows the table.
          yield* db.delete(upgradeTickets).where(lt(upgradeTickets.expiresAt, now));
          const ticket = mintUpgradeTicket();
          const expiresAt =
            input.expiresAt ?? new Date(now.getTime() + (input.ttlMs ?? UPGRADE_TICKET_TTL_MS));
          yield* db.insert(upgradeTickets).values({
            tokenHash: hashUpgradeTicket(ticket),
            userId: input.userId,
            target: input.target,
            scope: input.scope,
            credential: input.credential,
            ...(input.projectOrganizationId === undefined
              ? {}
              : { projectOrganizationId: input.projectOrganizationId }),
            expiresAt,
            createdAt: now,
          });
          return { ticket, expiresAt };
        },
        Effect.catch((error) =>
          isRemovedProject(error)
            ? Effect.fail(new RemovedProjectError({ cause: error }))
            : Effect.die(error),
        ),
      );

      const consume = Effect.fnUntraced(function* (input: {
        readonly ticket: string;
        readonly target: UpgradeTicketTarget;
        readonly scope: string;
        readonly keep?: boolean;
        readonly now?: Date;
      }) {
        const now = input.now ?? (yield* DateTime.nowAsDate);
        const live = and(
          eq(upgradeTickets.tokenHash, hashUpgradeTicket(input.ticket)),
          eq(upgradeTickets.target, input.target),
          eq(upgradeTickets.scope, input.scope),
          gt(upgradeTickets.expiresAt, now),
          credentialStanding(upgradeTickets.credential, now),
        );
        const answer = {
          userId: upgradeTickets.userId,
          credential: upgradeTickets.credential,
          projectOrganizationId: upgradeTickets.projectOrganizationId,
          expiresAt: upgradeTickets.expiresAt,
        };
        const rows =
          input.keep === true
            ? yield* db.select(answer).from(upgradeTickets).where(live).pipe(Effect.orDie)
            : yield* db.delete(upgradeTickets).where(live).returning(answer).pipe(Effect.orDie);
        const row = rows[0];
        if (row === undefined) return null;
        return {
          userId: row.userId,
          credential: isTicketCredential(row.credential) ? row.credential : null,
          ...(row.projectOrganizationId === null
            ? {}
            : { projectOrganizationId: row.projectOrganizationId }),
          expiresAt: row.expiresAt,
        };
      });

      const credentialStands = Effect.fnUntraced(function* (credential: TicketCredential | null) {
        if (credential === null) return true;
        // A typed select, not `db.execute`: on drizzle-orm 1.0.0-rc.4 `execute` over @effect/sql-pg
        // resolves to pg's raw result object while its type still says an array of rows.
        const rows = yield* db
          .select({
            stands: credentialStanding(sql`${credential}::text`, yield* DateTime.nowAsDate),
          })
          .from(sql`(SELECT 1) AS credential`)
          .pipe(Effect.orDie);
        return rows[0]?.stands === true;
      });

      return { mint, consume, credentialStands };
    }),
  );

  static readonly layerMemory: Layer.Layer<UpgradeTicketsRepo> = Layer.effect(
    UpgradeTicketsRepo,
    Clock.clockWith((clock) =>
      Effect.succeed(makeUpgradeTicketsMemory(() => clock.currentTimeMillisUnsafe())),
    ),
  );
}

/**
 * Ticket expiry and use held in memory, for route tests. Explicit `now` takes precedence over
 * `clock` for mint and consume. `clock` supplies the time when omitted: standalone callers get host
 * time, and `UpgradeTicketsRepo.layerMemory` injects the Effect Clock it was built under. Credential
 * validity is supplied by `revoked`: credentials stand unless that test registry marks them revoked.
 * `admit` runs before each mint, as migration 0167's trigger does: it fails with
 * `RemovedProjectError` for a removed project, as `mint` does.
 */
export const makeUpgradeTicketsMemory = (
  clock: () => number = Date.now,
  revoked: ReadonlySet<string> = new Set(),
  admit: (scope: string) => Effect.Effect<void, RemovedProjectError> = () => Effect.void,
): UpgradeTicketsRepo["Service"] => {
  const rows = new Map<
    string,
    {
      readonly userId: string;
      readonly target: UpgradeTicketTarget;
      readonly scope: string;
      readonly credential: TicketCredential | null;
      readonly projectOrganizationId?: OrganizationId;
      readonly expiresAt: number;
    }
  >();
  const standing = (credential: TicketCredential | null) =>
    credential === null || !revoked.has(credential);
  return {
    mint: (input) =>
      Effect.andThen(
        admit(input.scope),
        Effect.sync(() => {
          const ticket = mintUpgradeTicket();
          const expiresAt =
            input.expiresAt?.getTime() ??
            (input.now?.getTime() ?? clock()) + (input.ttlMs ?? UPGRADE_TICKET_TTL_MS);
          rows.set(hashUpgradeTicket(ticket), {
            userId: input.userId,
            target: input.target,
            scope: input.scope,
            credential: input.credential,
            ...(input.projectOrganizationId === undefined
              ? {}
              : { projectOrganizationId: input.projectOrganizationId }),
            expiresAt,
          });
          return { ticket, expiresAt: new Date(expiresAt) };
        }),
      ),
    consume: (input) =>
      Effect.sync(() => {
        const key = hashUpgradeTicket(input.ticket);
        const row = rows.get(key);
        if (
          row === undefined ||
          row.expiresAt <= (input.now?.getTime() ?? clock()) ||
          row.target !== input.target ||
          row.scope !== input.scope ||
          !standing(row.credential)
        ) {
          return null;
        }
        if (input.keep !== true) rows.delete(key);
        return {
          userId: row.userId,
          credential: row.credential,
          ...(row.projectOrganizationId === undefined
            ? {}
            : { projectOrganizationId: row.projectOrganizationId }),
          expiresAt: new Date(row.expiresAt),
        };
      }),
    credentialStands: (credential) => Effect.sync(() => standing(credential)),
  };
};
