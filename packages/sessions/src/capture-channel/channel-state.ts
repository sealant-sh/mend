import type { CaptureUploadAuthorityRepo } from "@mend/db";
import { Effect } from "effect";
import * as Semaphore from "effect/Semaphore";

import { LEDGERS_KEPT } from "./policy.ts";
import { type PlanGetRequest, UPLOAD_ANSWER_PRESENT, UPLOAD_ANSWER_SHA256 } from "./wire.ts";

/** How many keys of one launch `upload.urls` remembers as handed out (re-mints of them are free). */
export const MINTED_KEYS_REMEMBERED = 200_000;

/** Bytes priced in a ledger (key → bytes). */
export const sumOf = (ledger: ReadonlyMap<string, number>): number => {
  let total = 0;
  for (const bytes of ledger.values()) total += bytes;
  return total;
};

/**
 * What the channel keeps in memory for every session's routes, per launch and per capture row
 * (`makeChannelState` says what each holds). A Mend restart forgets all of it, which only ever
 * relaxes a quota or asks again.
 */
export interface ChannelState {
  readonly urlLog: Map<string, Array<number>>;
  readonly homeUplinkBytesLog: Map<string, Array<{ readonly at: number; readonly bytes: number }>>;
  readonly unexplainedChecks: Map<string, { readonly detail: string; readonly count: number }>;
  readonly minted: Map<string, Set<string>>;
  readonly readsPresent: ReadonlyMap<string, boolean>;
  readonly sendsSha256: ReadonlyMap<string, boolean>;
  readonly noteUploadAnswers: (launch: string, input: PlanGetRequest) => Effect.Effect<void>;
  readonly recallUploadAnswers: (launch: string) => Effect.Effect<void>;
  readonly ledgerOf: (launch: string) => Map<string, number>;
  readonly publicationGateOf: (ledger: Map<string, number>) => Semaphore.Semaphore;
}

export const makeChannelState = (
  uploadAuthority: CaptureUploadAuthorityRepo["Service"],
): ChannelState => {
  /**
   * Per-executor (per launch) rolling counters of `upload.urls` calls that asked for a key the
   * executor had not been handed before; a Mend restart forgets them, which only ever relaxes.
   * Keyed by launch, never by session: one executor's failed uploads never refuse the next
   * executor of the session (e2e run 5).
   */
  const urlLog = new Map<string, Array<number>>();
  /** Per-launch rolling non-final uploaded bytes on paired-node home uplinks (ADR 0030 §5.A). */
  const homeUplinkBytesLog = new Map<
    string,
    Array<{ readonly at: number; readonly bytes: number }>
  >();
  /**
   * Per capture row: the words of the latest check that ended with git exiting on its own in
   * words nothing here explains (`GitVerification.unexplained`), and how many checks in a row
   * ended so (review 2026-09-28 (14) #4). Any other outcome forgets the row. A Mend restart
   * forgets them all, which only ever asks again.
   */
  const unexplainedChecks = new Map<string, { readonly detail: string; readonly count: number }>();
  /**
   * The keys each launch was handed URLs for (bounded): a call that asks only for those again
   * — an upload retried after its URLs lapsed or its PUT failed — costs no call.
   */
  const minted = new Map<string, Set<string>>();
  /**
   * Whether each launch's latest `plan.get` listed `present` in `upload_answers` (cross-repo
   * decision 20): only such a launch is answered `present`; any other — an older daemon —
   * gets the legacy answer, a write-once URL for a stored key whose bytes were verified. Bound
   * to the launch its token names. Kept on record too (`capture_launch_answers`, 0100), and
   * read from there by a process that never saw the launch plan: an executor plans once, at
   * boot, and after a Mend restart it was answered as an older daemon, with unbound URLs its
   * Stop then waited 10.5 minutes on (measured on a self-hosted box, 2026-10-02).
   */
  const readsPresent = new Map<string, boolean>();
  /** Whether each launch's latest `plan.get` listed `sha256` (`UPLOAD_ANSWER_SHA256`). */
  const sendsSha256 = new Map<string, boolean>();
  const rememberUploadAnswers = (launch: string, answers: ReadonlyArray<string>) => {
    if (readsPresent.size > MINTED_KEYS_REMEMBERED) readsPresent.clear();
    if (sendsSha256.size > MINTED_KEYS_REMEMBERED) sendsSha256.clear();
    readsPresent.set(launch, answers.includes(UPLOAD_ANSWER_PRESENT));
    sendsSha256.set(launch, answers.includes(UPLOAD_ANSWER_SHA256));
  };
  const noteUploadAnswers = (launch: string, input: PlanGetRequest) =>
    Effect.gen(function* () {
      const answers = input.upload_answers ?? [];
      rememberUploadAnswers(launch, answers);
      yield* uploadAuthority.noteLaunchAnswers(launch, answers);
    });
  /** What `launch` listed when it planned, from the record when this process never saw it. */
  const recallUploadAnswers = (launch: string) =>
    Effect.gen(function* () {
      if (readsPresent.has(launch)) return;
      const answers = yield* uploadAuthority.launchAnswers(launch);
      if (answers !== null) rememberUploadAnswers(launch, answers);
    });
  /**
   * The byte ledger, per physical launch: object key → bytes priced for it, once. `upload.urls`
   * reserves a sized key at its declared size; `capture.register` prices every pack under the
   * caller's epoch at the size the bucket reports, replacing a reservation. A key never
   * counts twice, whatever the manifests that list it. A new launch — a new executor, under a
   * fresh epoch — starts a ledger of its own (review 2026-09-28 (10) #6): the budget bounds
   * the new work one executor admits, never what a session wrote across every executor it ever
   * had. Only a successfully prepared upload response charges its declared bytes. The ledgers of the
   * launches least recently asked about are dropped past `LEDGERS_KEPT`.
   */
  const ledgers = new Map<string, Map<string, number>>();
  /** Serialize final quota preparation, SQL commit and local accounting per ledger/launch. */
  const publicationGates = new WeakMap<Map<string, number>, Semaphore.Semaphore>();
  const publicationGateOf = (ledger: Map<string, number>) => {
    const existing = publicationGates.get(ledger);
    if (existing !== undefined) return existing;
    const gate = Semaphore.makeUnsafe(1);
    publicationGates.set(ledger, gate);
    return gate;
  };
  const ledgerOf = (launch: string): Map<string, number> => {
    const found = ledgers.get(launch);
    if (found !== undefined) {
      ledgers.delete(launch);
      ledgers.set(launch, found);
      return found;
    }
    const fresh = new Map<string, number>();
    ledgers.set(launch, fresh);
    for (const oldest of ledgers.keys()) {
      if (ledgers.size <= LEDGERS_KEPT) break;
      ledgers.delete(oldest);
    }
    return fresh;
  };
  return {
    urlLog,
    homeUplinkBytesLog,
    unexplainedChecks,
    minted,
    readsPresent,
    sendsSha256,
    noteUploadAnswers,
    recallUploadAnswers,
    ledgerOf,
    publicationGateOf,
  };
};
