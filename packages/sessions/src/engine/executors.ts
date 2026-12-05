import { createHash } from "node:crypto";

import { type SessionOutcome, type AdmissionRefusal } from "@mend/db";
import { SessionId, WorktreeId, type AgentTurnId } from "@mend/domain";
import {
  type Session,
  type LinuxIdentity,
  type CheckpointTrigger,
  RollbackRefusedError,
  type SessionStatus,
  type SessionRun,
  sharesControl,
  type ServiceStartCause,
} from "@mend/domain/workbench";
import { type ProcessUser } from "@mend/sealant";
import { listCaptureFiles, readCaptureFileBytes } from "@mend/store";
import { Effect } from "effect";

import { OPENCODE_DATABASE, readOpencodeConversations } from "../opencode-state.ts";
import { type PersonPlaces } from "../person-deliveries.ts";
import { SHARED_PLACE, type ConversationPlace, underPlace } from "../person-readers.ts";
import { type PickupChannel } from "../pickup-tickets.ts";
import { type SourcedObservation } from "./capture.ts";
import { SessionBusyError } from "./refusals.ts";
import { type CaptureFlushObservation } from "./service.ts";

/**
 * opencode's database in a capture: absent, torn (sealantd read it changing every time), or
 * the conversations it lists (null: it does not open as opencode's).
 */
export const capturedOpencode = (
  manifest: Parameters<typeof listCaptureFiles>[0],
  files: ReadonlyArray<{
    readonly path: string;
    readonly entry: { readonly kind: string; readonly torn?: boolean };
  }>,
  /** Whose database: the shared home's, or a person's own (docs/adr/0016, decision 12). */
  place: ConversationPlace = SHARED_PLACE,
) =>
  Effect.gen(function* () {
    const stateFile = underPlace(place, OPENCODE_DATABASE);
    const database = files.find((file) => file.path === stateFile);
    if (database === undefined || database.entry.kind !== "file") {
      return { state: "absent" } as const;
    }
    const wal = files.find((file) => file.path === `${stateFile}-wal`);
    if (database.entry.torn === true || wal?.entry.torn === true) {
      return { state: "torn" } as const;
    }
    const bytes = yield* readCaptureFileBytes(manifest, "workspace", stateFile);
    // A log that is there but cannot be read fails the read: the database without it can be
    // missing conversations, and a snapshot short of them would hand them to the next process.
    if (wal !== undefined && wal.entry.kind !== "file") {
      return yield* Effect.fail(new Error(`${wal.path} is not a file`));
    }
    const walBytes =
      wal === undefined ? null : yield* readCaptureFileBytes(manifest, "workspace", wal.path);
    return {
      state: "read",
      conversations: yield* readOpencodeConversations(bytes, walBytes),
    } as const;
  });

/**
 * What a run left open under a session that moved on reads once the next run of the session
 * starts: its end was never recorded, and nothing of it is live (`createSessionRun`).
 */
export const RUN_SUPERSEDED_SUMMARY = "end not recorded · superseded by the next run";

/** A settled session's status is one of the three outcomes; anything else is not settled. */
export const settledOutcomeOfStatus = (status: SessionStatus): SessionOutcome | null =>
  status === "completed" || status === "failed" || status === "stopped" ? status : null;

/** A run insert refused over a run of the session that is still live (`createSessionRun`). */
export const runActiveRefusal = (activeRun: SessionRun) =>
  new SessionBusyError({
    reason: "run-open",
    message: `a run of this session is still open · ${activeRun.sealantRunId} · nothing started`,
  });

/** How many looks an agent's end gets at an executor that stops answering before it is judged. */
export const EXECUTOR_END_LOOKS = 6;

/**
 * One person's exec in a person-layout executor (docs/adr/0016, Delivery 15): as their user, into
 * their own home `R` and saved directory `P`, speaking for `sessionId` over the session channel
 * with their own Mend token (`script-transport.ts` finds it in their passwd home).
 */
export interface PersonExec {
  readonly person: LinuxIdentity;
  readonly user: ProcessUser;
  readonly sessionId: SessionId;
  readonly places: PersonPlaces;
  /**
   * A one-off write's own Mend token file (`HarnessLayoutSteps.homeForWrite`), which the exec
   * presents instead of the one in their home. Absent: their home's.
   */
  readonly tokenFile?: string;
}

/**
 * What a person's exec runs ahead of its own argv (`execAsPerson`): umask 077, so what a delivery
 * makes in their home and saved directory is theirs alone unless it says otherwise, the session it
 * speaks for over the session channel and, for a one-off write, the file of its own Mend token
 * (a path, never the token).
 */
export const personExecPrefix = (sessionId: string, tokenFile?: string): ReadonlyArray<string> => [
  "sh",
  "-c",
  'umask 077 && exec "$@"',
  "mend-as-person",
  "env",
  `MEND_SESSION_ID=${sessionId}`,
  ...(tokenFile === undefined ? [] : [`MEND_SESSION_TOKEN_FILE=${tokenFile}`]),
];

/**
 * A session whose agent uses its owner's own memory: shared control has never been turned on for
 * it, now or before (`sharedControlEverAt` is never cleared; docs/adr/0009 as amended by 0016).
 */
export const neverShared = (session: Session) =>
  !sharesControl(session) && session.sharedControlEverAt === null;

export const sourcedOf = (look: CaptureFlushObservation | SourcedObservation): SourcedObservation =>
  typeof look === "string" ? { observed: look, source: null } : look;

/**
 * A conversation turn's end, as its checkpoint is taken (SLNT-1263): the checkpoint names the turn
 * and says what Mend can't confirm (`CheckpointUnconfirmed`).
 */
export interface TurnEnd {
  readonly turnId: AgentTurnId;
  /** Flush as a landing does: a Stop's final save is not taken as caught up. */
  readonly barrier: boolean;
  /** Whether the session's next turn has been sent; read once the snapshot is taken. */
  readonly nextSent: Effect.Effect<boolean>;
}

export const worktreeIdentityFor = (worktreeId: WorktreeId, name: string | null) =>
  name === null
    ? { id: worktreeId, directory: `wt-${worktreeId}`, branch: `mend/wt/${worktreeId}` }
    : { id: worktreeId, directory: name, branch: `mend/${name}` };

export type AcceptedStart =
  | Exclude<ServiceStartCause, { readonly kind: "person" }>
  | { readonly kind: "person"; readonly userId: string; readonly seq: number };

export const rollbackRefused = (code: RollbackRefusedError["code"], message: string) =>
  new RollbackRefusedError({ code, message });

/** How long an identity pickup's answer is kept for its own channel's retry (review 4 of mend#553). */
export const IDENTITY_ANSWER_MS = 60_000;

export const ticketKeyOf = (ticket: string) => createHash("sha256").update(ticket).digest("hex");

export const channelKeyOf = (channel: PickupChannel) =>
  `${channel.sessionId}\u0000${channel.launchId ?? ""}\u0000${channel.accountId ?? ""}`;

/** A checkpoint a removal's mark or a rollback's fence refused: a gap, said in the log. */
export const checkpointRefused = (
  session: Session,
  trigger: CheckpointTrigger,
  refusal: AdmissionRefusal,
) =>
  Effect.logWarning(
    "session engine: checkpoint not taken · a removal or a rollback holds the worktree",
  ).pipe(
    Effect.annotateLogs({
      sessionId: session.id,
      trigger,
      error: String(refusal._tag === "RemovalFencedError" ? refusal.cause : refusal),
    }),
    Effect.as(null),
  );
