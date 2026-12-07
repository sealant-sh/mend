import { createHash } from "node:crypto";

import { CONVERSATION_BYTES_DEFAULT, HANDOFF_FILE_BYTES_DEFAULT } from "@mend/domain/workbench";
import { makeWindowLimiter, type WindowLimiter } from "@mend/network";
import { Config, Deferred, Effect, Layer, type Scope, Struct } from "effect";
import * as Context from "effect/Context";

/**
 * Budgets (docs/adr/0004-access-without-a-private-network.md, "Budgets"; MEND-05). A budget
 * refuses new work with a stated reason and a time to retry. It never stops a running session,
 * never closes a socket that is already open and never drops a capture, and every refusal happens
 * before the effect it guards. `0` turns one budget off; the public exposure gate needs them all.
 */
export interface BudgetLimits {
  /** Largest request body, in bytes, refused before a byte of it is decoded. */
  readonly bodyBytes: number;
  /** The same for the routes that take a file: a pasted image, a skills library, a folder upload. */
  readonly uploadBodyBytes: number;
  /** Largest WebSocket frame a terminal, tunnel or key bridge accepts from a client. */
  readonly frameBytes: number;
  /** Requests per minute from one client address, counted before authentication. */
  readonly addressRequestsPerMinute: number;
  /** Requests per minute presenting one credential (a session cookie or a bearer). */
  readonly credentialRequestsPerMinute: number;
  /** Sign-in, sign-up, password reset and invitation attempts per minute from one address. */
  readonly signInAttemptsPerMinute: number;
  /** Unsettled sessions one account may hold. */
  readonly accountLiveSessions: number;
  /** Unsettled sessions one organization may hold. */
  readonly organizationLiveSessions: number;
  /** Launches one account may have starting at once. */
  readonly accountLaunchesInFlight: number;
  /**
   * Largest git bundle in either direction: a `mend pull` answer, refused with its size above
   * it, and a `mend handoff` body, refused unread above it.
   */
  readonly bundleBytes: number;
  /** Largest file `mend handoff` carries; the CLI names a larger one and leaves it behind. */
  readonly handoffFileBytes: number;
  /**
   * Largest imported conversation (SLNT-895): its archive, the header line and every file's bytes.
   * `POST /projects/:id/conversations` refuses a body over it unread; the CLI names a larger one
   * with its size and leaves it behind.
   */
  readonly conversationBytes: number;
  /** Handoffs one account may have admitted at once: each holds a bundle in memory and git work. */
  readonly accountHandoffsInFlight: number;
  /** Fetches of origin's branch one account asks for per minute ("Check origin"). */
  readonly accountOriginChecksPerMinute: number;
  /** Open long-lived connections one account may hold, by kind. */
  readonly accountEventStreams: number;
  /** Open conversation streams (`GET /api/sessions/:id/stream`): one per conversation on screen. */
  readonly accountConversationStreams: number;
  /** Open process log streams (`GET /api/processes/:id/logs/stream`): one per log followed. */
  readonly accountLogStreams: number;
  readonly accountTerminals: number;
  readonly accountTunnels: number;
  readonly accountKeyBridges: number;
  /** Open viewers of screens one account holds (ADR 0020). */
  readonly accountScreenViewers: number;
  /** Open viewers of one session's screen, whoever holds them. */
  readonly screenViewers: number;
  /** Raw file reads one account may have open at once; each holds a descriptor until it ends. */
  readonly accountRawReads: number;
  /** Raw file reads open at once on this instance, whoever reads. */
  readonly rawReads: number;
  /**
   * Requests per minute from one client address to the preview gateway, counted before
   * authentication. Its own window: one page of a dev server asks for hundreds of modules.
   */
  readonly addressPreviewRequestsPerMinute: number;
  /**
   * Long-lived preview exchanges one account holds open: requests held for a start, requests
   * holding a forward, and upgrades. A request waiting for a forward is not one (ADR 0017).
   */
  readonly accountPreviewConnections: number;
  readonly accountPreviewStartsInFlight: number;
  readonly accountPreviewStartsPerMinute: number;
  /** Embed links one account mints per minute (docs/adr/0031). */
  readonly accountEmbedLinksPerMinute: number;
  /** Embed grants one account holds that still stand. */
  readonly accountEmbedGrants: number;
  /** Embed link redemptions per minute from one client address, counted before any lookup. */
  readonly addressEmbedRedeemsPerMinute: number;
}

export type BudgetName = keyof BudgetLimits;

/** Sized for a small team on one machine. Every one is configuration. */
export const DEFAULT_BUDGET_LIMITS: BudgetLimits = {
  bodyBytes: 1024 * 1024,
  uploadBodyBytes: 24 * 1024 * 1024,
  frameBytes: 1024 * 1024,
  addressRequestsPerMinute: 1200,
  credentialRequestsPerMinute: 1200,
  signInAttemptsPerMinute: 20,
  accountLiveSessions: 24,
  organizationLiveSessions: 120,
  accountLaunchesInFlight: 4,
  bundleBytes: 64 * 1024 * 1024,
  handoffFileBytes: HANDOFF_FILE_BYTES_DEFAULT,
  conversationBytes: CONVERSATION_BYTES_DEFAULT,
  accountHandoffsInFlight: 2,
  accountOriginChecksPerMinute: 30,
  accountEventStreams: 12,
  accountConversationStreams: 24,
  accountLogStreams: 24,
  accountTerminals: 24,
  accountTunnels: 24,
  accountKeyBridges: 4,
  accountScreenViewers: 8,
  screenViewers: 16,
  // Above all the t3code gateway reads at once (96), so a person meets its wait, never this.
  accountRawReads: 128,
  // Two descriptors each (the file and the socket): bounded well inside the process's table.
  rawReads: 512,
  addressPreviewRequestsPerMinute: 12_000,
  accountPreviewConnections: 48,
  accountPreviewStartsInFlight: 4,
  accountPreviewStartsPerMinute: 4,
  accountEmbedLinksPerMinute: 20,
  accountEmbedGrants: 50,
  addressEmbedRedeemsPerMinute: 30,
};

const ENV: Readonly<Record<BudgetName, string>> = {
  bodyBytes: "MEND_BUDGET_BODY_BYTES",
  uploadBodyBytes: "MEND_BUDGET_UPLOAD_BODY_BYTES",
  frameBytes: "MEND_BUDGET_FRAME_BYTES",
  addressRequestsPerMinute: "MEND_BUDGET_ADDRESS_REQUESTS_PER_MINUTE",
  credentialRequestsPerMinute: "MEND_BUDGET_CREDENTIAL_REQUESTS_PER_MINUTE",
  signInAttemptsPerMinute: "MEND_BUDGET_SIGN_IN_ATTEMPTS_PER_MINUTE",
  accountLiveSessions: "MEND_BUDGET_ACCOUNT_LIVE_SESSIONS",
  organizationLiveSessions: "MEND_BUDGET_ORGANIZATION_LIVE_SESSIONS",
  accountLaunchesInFlight: "MEND_BUDGET_ACCOUNT_LAUNCHES_IN_FLIGHT",
  bundleBytes: "MEND_BUDGET_BUNDLE_BYTES",
  handoffFileBytes: "MEND_BUDGET_HANDOFF_FILE_BYTES",
  conversationBytes: "MEND_BUDGET_CONVERSATION_BYTES",
  accountHandoffsInFlight: "MEND_BUDGET_ACCOUNT_HANDOFFS_IN_FLIGHT",
  accountOriginChecksPerMinute: "MEND_BUDGET_ACCOUNT_ORIGIN_CHECKS_PER_MINUTE",
  accountEventStreams: "MEND_BUDGET_ACCOUNT_EVENT_STREAMS",
  accountConversationStreams: "MEND_BUDGET_ACCOUNT_CONVERSATION_STREAMS",
  accountLogStreams: "MEND_BUDGET_ACCOUNT_LOG_STREAMS",
  accountTerminals: "MEND_BUDGET_ACCOUNT_TERMINALS",
  accountTunnels: "MEND_BUDGET_ACCOUNT_TUNNELS",
  accountKeyBridges: "MEND_BUDGET_ACCOUNT_KEY_BRIDGES",
  accountScreenViewers: "MEND_BUDGET_ACCOUNT_SCREEN_VIEWERS",
  screenViewers: "MEND_BUDGET_SCREEN_VIEWERS",
  accountRawReads: "MEND_BUDGET_ACCOUNT_RAW_READS",
  rawReads: "MEND_BUDGET_RAW_READS",
  addressPreviewRequestsPerMinute: "MEND_BUDGET_ADDRESS_PREVIEW_REQUESTS_PER_MINUTE",
  accountPreviewConnections: "MEND_BUDGET_ACCOUNT_PREVIEW_CONNECTIONS",
  accountPreviewStartsInFlight: "MEND_BUDGET_ACCOUNT_PREVIEW_STARTS_IN_FLIGHT",
  accountPreviewStartsPerMinute: "MEND_BUDGET_ACCOUNT_PREVIEW_STARTS_PER_MINUTE",
  accountEmbedLinksPerMinute: "MEND_BUDGET_ACCOUNT_EMBED_LINKS_PER_MINUTE",
  accountEmbedGrants: "MEND_BUDGET_ACCOUNT_EMBED_GRANTS",
  addressEmbedRedeemsPerMinute: "MEND_BUDGET_ADDRESS_EMBED_REDEEMS_PER_MINUTE",
};

export const budgetEnvName = (name: BudgetName): string => ENV[name];

const WORDS: Readonly<Record<BudgetName, string>> = {
  bodyBytes: "bytes in one request body",
  uploadBodyBytes: "bytes in one uploaded body",
  frameBytes: "bytes in one WebSocket frame",
  addressRequestsPerMinute: "requests per minute from one address",
  credentialRequestsPerMinute: "requests per minute for one credential",
  signInAttemptsPerMinute: "sign-in attempts per minute from one address",
  accountLiveSessions: "unsettled sessions for one account",
  organizationLiveSessions: "unsettled sessions for one organization",
  accountLaunchesInFlight: "launches starting at once for one account",
  bundleBytes: "bytes in one git bundle",
  handoffFileBytes: "bytes in one handed-off file",
  conversationBytes: "bytes in one imported conversation",
  accountHandoffsInFlight: "handoffs admitted at once for one account",
  accountOriginChecksPerMinute: "fetches of origin per minute for one account",
  accountEventStreams: "open event streams for one account",
  accountConversationStreams: "open conversation streams for one account",
  accountLogStreams: "open log streams for one account",
  accountTerminals: "open terminals for one account",
  accountTunnels: "open service tunnels for one account",
  accountKeyBridges: "open key bridges for one account",
  accountScreenViewers: "open screen viewers for one account",
  screenViewers: "open viewers of one screen",
  accountRawReads: "open raw file reads for one account",
  rawReads: "open raw file reads on this instance",
  addressPreviewRequestsPerMinute: "preview requests per minute from one address",
  accountPreviewConnections: "open preview requests for one account",
  accountPreviewStartsInFlight: "preview starts at once for one account",
  accountPreviewStartsPerMinute: "preview starts per minute for one account",
  accountEmbedLinksPerMinute: "embed links per minute for one account",
  accountEmbedGrants: "open embed views for one account",
  addressEmbedRedeemsPerMinute: "embed link redemptions per minute from one address",
};

export const ceilingMessage = (limit: number, words: string): string =>
  `budget reached · ${limit} ${words} · nothing running was stopped`;

/** What a refusal says. Plain facts: which budget, its limit, and that nothing running was touched. */
export const budgetMessage = (name: BudgetName, limit: number): string =>
  ceilingMessage(limit, WORDS[name]);

/** The budgets that are off on this instance (`0`), for the gate and the start-up log. */
export const budgetsOff = (limits: BudgetLimits): ReadonlyArray<BudgetName> =>
  Struct.keys(ENV).filter((name) => limits[name] <= 0);

/** A credential's subject: a digest, so a window never holds a cookie or a bearer. */
export const credentialSubject = (credential: string): string =>
  createHash("sha256").update(credential).digest("hex").slice(0, 24);

/** A ceiling read against a current count. Off at `0`. */
export const overCeiling = (current: number, limit: number): boolean =>
  limit > 0 && current >= limit;

export class Budgets extends Context.Service<
  Budgets,
  {
    readonly limits: BudgetLimits;
    /** One window per concern, so a flood of sign-ins does not spend the address's page loads. */
    readonly addresses: WindowLimiter;
    readonly credentials: WindowLimiter;
    readonly signIns: WindowLimiter;
    /** Fetches of origin's branch a viewer asks for, by account. */
    readonly originChecks: WindowLimiter;
    readonly previewStarts: WindowLimiter;
    readonly previewAddresses: WindowLimiter;
    /** Embed links an account mints, by account; redemptions, by client address. */
    readonly embedLinks: WindowLimiter;
    readonly embedRedeems: WindowLimiter;
    /**
     * Hold one launch slot for the account while `effect` runs, or null when the account has
     * `accountLaunchesInFlight` starting already. The slot is released however `effect` ends.
     */
    readonly withLaunchSlot: <A, E, R>(
      userId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | null, E, R>;
    /**
     * As `withLaunchSlot`, but when the account has `accountLaunchesInFlight` starting already it
     * waits for one of them to end instead of answering null: for starts nobody is waiting on, such
     * as the sessions queued on a clone, which all start together when it finishes.
     */
    readonly withLaunchSlotWhenFree: <A, E, R>(
      userId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly withHandoffSlot: <A, E, R>(
      userId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A | null, E, R>;
    /**
     * Hold a raw read slot of the account and of the instance until the scope closes, or name
     * the budget that is full.
     */
    readonly rawReadSlot: (
      userId: string,
    ) => Effect.Effect<"accountRawReads" | "rawReads" | null, never, Scope.Scope>;
    /**
     * Hold one slot for a request-triggered preview start, paid by the account whose request
     * claimed it, until the scope closes; false when the account has
     * `accountPreviewStartsInFlight` starting already.
     */
    readonly previewStartSlot: (userId: string) => Effect.Effect<boolean, never, Scope.Scope>;
  }
>()("@mend/api-server/Budgets") {
  static readonly layer: Layer.Layer<Budgets, Config.ConfigError> = Layer.effect(
    Budgets,
    Effect.gen(function* () {
      const limits = yield* budgetLimitsConfig;
      const off = budgetsOff(limits);
      yield* Effect.logInfo("budgets").pipe(
        Effect.annotateLogs({
          off: off.length === 0 ? "none" : off.map(budgetEnvName).join(","),
        }),
      );
      return makeBudgets(limits);
    }),
  );
}

const makeSlots = (ceiling: number) => {
  const held = new Map<string, number>();
  /** Who waits for one of the account's slots to come back (`whenFree`). */
  const waiting = new Map<string, Set<Deferred.Deferred<void>>>();
  /** Takes a slot when the account has room; synchronous, so nothing lands between look and take. */
  const tryTake = (userId: string): boolean => {
    const current = held.get(userId) ?? 0;
    if (overCeiling(current, ceiling)) return false;
    held.set(userId, current + 1);
    return true;
  };
  /** Gives a slot back, and tells every waiter of the account to look again. */
  const giveBack = (userId: string) =>
    Effect.sync(() => {
      const now = (held.get(userId) ?? 1) - 1;
      if (now <= 0) held.delete(userId);
      else held.set(userId, now);
      const waiters = waiting.get(userId);
      waiting.delete(userId);
      for (const waiter of waiters ?? []) Deferred.doneUnsafe(waiter, Effect.void);
    });
  /** Runs `effect` in a slot taken now, given back however it ends; null when there is none. */
  const takeNow = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() =>
        tryTake(userId)
          ? restore(effect).pipe(
              Effect.map((value) => ({ value })),
              Effect.ensuring(giveBack(userId)),
            )
          : Effect.succeed(null),
      ),
    );
  const now = <A, E, R>(userId: string, effect: Effect.Effect<A, E, R>) =>
    takeNow(userId, effect).pipe(Effect.map((ran) => (ran === null ? null : ran.value)));
  const whenFree = <A, E, R>(
    userId: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      if (!overCeiling(held.get(userId) ?? 0, ceiling))
        return takeNow(userId, effect).pipe(
          Effect.flatMap((ran) =>
            ran === null ? whenFree(userId, effect) : Effect.succeed(ran.value),
          ),
        );
      // Registered in the same synchronous step as the look that found no room: a slot given back
      // after it wakes this waiter.
      const freed = Deferred.makeUnsafe<void>();
      const waiters = waiting.get(userId) ?? new Set();
      waiters.add(freed);
      waiting.set(userId, waiters);
      return Deferred.await(freed).pipe(
        Effect.ensuring(Effect.sync(() => waiting.get(userId)?.delete(freed))),
        Effect.andThen(whenFree(userId, effect)),
      );
    });
  return { now, whenFree };
};

const makeScopedSlots = (ceiling: number) => {
  const held = new Map<string, number>();
  return (userId: string) =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        const current = held.get(userId) ?? 0;
        if (overCeiling(current, ceiling)) return Effect.succeed(false);
        held.set(userId, current + 1);
        return Effect.as(
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              const now = (held.get(userId) ?? 1) - 1;
              if (now <= 0) held.delete(userId);
              else held.set(userId, now);
            }),
          ),
          true,
        );
      }),
    );
};

const makeRawReadSlots = (limits: BudgetLimits) => {
  const held = new Map<string, number>();
  let open = 0;
  return (userId: string) =>
    Effect.uninterruptible(
      Effect.suspend(() => {
        const current = held.get(userId) ?? 0;
        if (overCeiling(current, limits.accountRawReads))
          return Effect.succeed("accountRawReads" as const);
        if (overCeiling(open, limits.rawReads)) return Effect.succeed("rawReads" as const);
        held.set(userId, current + 1);
        open++;
        return Effect.as(
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              open--;
              const now = (held.get(userId) ?? 1) - 1;
              if (now <= 0) held.delete(userId);
              else held.set(userId, now);
            }),
          ),
          null,
        );
      }),
    );
};

const launchSlotsOf = (slots: ReturnType<typeof makeSlots>) => ({
  withLaunchSlot: slots.now,
  withLaunchSlotWhenFree: slots.whenFree,
});

export const makeBudgets = (limits: BudgetLimits) => ({
  limits,
  addresses: makeWindowLimiter(),
  credentials: makeWindowLimiter(),
  signIns: makeWindowLimiter(),
  originChecks: makeWindowLimiter(),
  embedLinks: makeWindowLimiter(),
  embedRedeems: makeWindowLimiter(),
  previewStarts: makeWindowLimiter(),
  previewAddresses: makeWindowLimiter(),
  ...launchSlotsOf(makeSlots(limits.accountLaunchesInFlight)),
  withHandoffSlot: makeSlots(limits.accountHandoffsInFlight).now,
  rawReadSlot: makeRawReadSlots(limits),
  previewStartSlot: makeScopedSlots(limits.accountPreviewStartsInFlight),
});

const limit = (name: BudgetName) =>
  Config.Int(ENV[name]).pipe(Config.withDefault(DEFAULT_BUDGET_LIMITS[name]));

export const budgetLimitsConfig = Config.all({
  bodyBytes: limit("bodyBytes"),
  uploadBodyBytes: limit("uploadBodyBytes"),
  frameBytes: limit("frameBytes"),
  addressRequestsPerMinute: limit("addressRequestsPerMinute"),
  credentialRequestsPerMinute: limit("credentialRequestsPerMinute"),
  signInAttemptsPerMinute: limit("signInAttemptsPerMinute"),
  accountLiveSessions: limit("accountLiveSessions"),
  organizationLiveSessions: limit("organizationLiveSessions"),
  accountLaunchesInFlight: limit("accountLaunchesInFlight"),
  bundleBytes: limit("bundleBytes"),
  handoffFileBytes: limit("handoffFileBytes"),
  conversationBytes: limit("conversationBytes"),
  accountHandoffsInFlight: limit("accountHandoffsInFlight"),
  accountOriginChecksPerMinute: limit("accountOriginChecksPerMinute"),
  accountEventStreams: limit("accountEventStreams"),
  accountConversationStreams: limit("accountConversationStreams"),
  accountLogStreams: limit("accountLogStreams"),
  accountTerminals: limit("accountTerminals"),
  accountTunnels: limit("accountTunnels"),
  accountKeyBridges: limit("accountKeyBridges"),
  accountScreenViewers: limit("accountScreenViewers"),
  screenViewers: limit("screenViewers"),
  accountRawReads: limit("accountRawReads"),
  rawReads: limit("rawReads"),
  addressPreviewRequestsPerMinute: limit("addressPreviewRequestsPerMinute"),
  accountPreviewConnections: limit("accountPreviewConnections"),
  accountPreviewStartsInFlight: limit("accountPreviewStartsInFlight"),
  accountPreviewStartsPerMinute: limit("accountPreviewStartsPerMinute"),
  accountEmbedLinksPerMinute: limit("accountEmbedLinksPerMinute"),
  accountEmbedGrants: limit("accountEmbedGrants"),
  addressEmbedRedeemsPerMinute: limit("addressEmbedRedeemsPerMinute"),
});
