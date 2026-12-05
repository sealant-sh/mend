import { createHash } from "node:crypto";

import { WorktreeId } from "@mend/domain";
import {
  HarnessLayout,
  HarnessLayoutSource,
  WorkspaceRetirementState,
  WorkspaceRetirementStopKind,
} from "@mend/domain/workbench";
import { Schema } from "effect";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/**
 * The login name Mend proposes for an account (docs/adr/0016, decision 1): `m` and 8 base32
 * characters of a hash of its id. `attempt` 0 is every account's first proposal; a later attempt
 * is asked only when that name is already another account's, and is stable for the same
 * (account, attempt), so the allocation is deterministic.
 */
export const linuxLoginNameOf = (accountId: string, attempt = 0): string => {
  const digest = createHash("sha256")
    .update(attempt === 0 ? accountId : `${accountId}\u0000${attempt}`)
    .digest();
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of digest) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5 && out.length < 8) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length === 8) break;
  }
  return `m${out}`;
};

/** One launch's layout, as recorded before its executor was created. */
export interface ExecutorLayoutRecord {
  readonly launchId: string;
  readonly worktreeId: WorktreeId;
  readonly sessionId: string;
  readonly layout: HarnessLayout;
  readonly source: HarnessLayoutSource;
  /** Why, in the words the session line takes; null when nothing needs saying. */
  readonly reason: string | null;
  /** The image the decision read the capability of; null when none was read. */
  readonly imageKey: string | null;
  /** Prepare found the executor runs this layout (or recorded the fallback). */
  readonly confirmed: boolean;
}

/** What a worktree's row says about its layout (decision 14). */
export interface WorktreeLayoutRecord {
  /** `person` once it has had a person launch; never cleared. */
  readonly layout: "person" | null;
  /** The operator-only `harnessLayout` the start that made it asked for. */
  readonly requested: HarnessLayout | null;
}

/** What an executor's prepare found about an image on a runtime (decision 1). */
export interface ImageLayoutCapabilityRecord {
  readonly imageKey: string;
  readonly runtime: string;
  /** The executor could run the person layout. */
  readonly person: boolean;
  /** What it lacked, each in a word the refusal line names (`sudo`, `uid 40001 is taken`, …). */
  readonly missing: ReadonlyArray<string>;
  /**
   * Observed in a per-person executor (its prepare, or sealant's create refusing the owner map). A
   * shared launch's probe records an unconfirmed answer, which never replaces one already
   * recorded: it cannot see what only a per-person executor meets (Delivery 21).
   */
  readonly confirmed: boolean;
  readonly observedAt: Date;
}

/** A capability to record (`HarnessLayoutsRepo.recordCapability`). */
export type CapabilityWrite = Omit<ImageLayoutCapabilityRecord, "observedAt"> & {
  /**
   * The reasons of the recorded "no" this unconfirmed answer replaces, or `unconfirmed`: it
   * replaces any answer but a confirmed one.
   */
  readonly replacing?: ReadonlyArray<string> | "unconfirmed";
};

/** A conversation moved into its owner's shared directory (docs/adr/0016, decision 6). */
export interface SharedConversationRecord {
  readonly owner: string;
  readonly movedAt: Date;
}

/** Who holds a conversation's one live agent process (docs/adr/0016, decision 6). */
export interface ConversationHolder {
  /** The launch of the executor the process runs in; null once released. */
  readonly launchId: string | null;
  /** The process, once bound; null while its start runs. */
  readonly processId: string | null;
  readonly fence: number;
}

/**
 * A take of a conversation's one live agent process: `taken` with the fence a bind must name, or
 * held by another start or a process the platform has not reported exited.
 */
export type ConversationTake =
  | { readonly taken: true; readonly fence: number }
  | {
      readonly taken: false;
      readonly launchId: string | null;
      readonly processId: string | null;
    };

/** A start that took a conversation and never bound a process is taken as gone after this. */
export const CONVERSATION_TAKE_STALE_MS = 2 * 60_000;

/**
 * The server-side migration of a worktree's old shared home (docs/adr/0016, decision 14): the
 * capture its last run read, and what every run credited.
 */
export interface PreReleaseMigrationRecord {
  readonly worktreeId: WorktreeId;
  readonly captureId: string;
  readonly captureN: number;
  /** The capture read was the worktree's last `shared`-layout capture: nothing comes after it. */
  readonly final: boolean;
  readonly creditedTo: string | null;
  readonly decidedBy: "home-record" | "only-person" | "nobody" | "nothing";
  /** Every memory path any run credited, with the digest it credited: never credited twice. */
  readonly credited: Readonly<Record<string, string>>;
  /** Memory paths read and credited to nobody. */
  readonly notCredited: ReadonlyArray<string>;
}

/** One thing that would stop if a retiring executor were replaced now. */
export interface RetirementStopRecord {
  readonly kind: WorkspaceRetirementStopKind;
  readonly label: string;
}

/** A live `shared` executor whose worktree's next launch would be `person` (decision 14). */
export interface ExecutorRetirementRecord {
  readonly workspaceId: string;
  readonly worktreeId: WorktreeId;
  /** The lease holder: the session whose launch made the executor. */
  readonly sessionId: string;
  /** Its owner, the only person whose joins and turns the executor takes until replaced. */
  readonly launcher: string | null;
  /** Launched before Mend 0.36: no layout recorded for its launch. */
  readonly preRelease: boolean;
  readonly state: WorkspaceRetirementState;
  readonly stops: ReadonlyArray<RetirementStopRecord>;
  /** Why the last automatic replacement did not go ahead; null when none was tried. */
  readonly reason: string | null;
  /**
   * When what runs in the executor was last checked beyond Mend's own records (processes Mend did
   * not start, the sidecar's containers); null while only the records were read.
   */
  readonly checkedAt: Date | null;
  /**
   * The holder's `mend.toml` Services a replacement under way starts again once the holder runs
   * per person, kept so a replacement taken up after a restart starts them too.
   */
  readonly restart: ReadonlyArray<string>;
  /** When the row last changed: a `retiring` row not moved for long was left by a crash. */
  readonly updatedAt: Date;
}

/** Every account that ever had a session in a worktree, and whether that record is complete. */
export interface WorktreeSessionOwners {
  readonly owners: ReadonlyArray<string>;
  /** False for a worktree from before the record: sessions deleted then are not in it. */
  readonly complete: boolean;
}

export class LinuxIdentityExhaustedError extends Schema.TaggedError<LinuxIdentityExhaustedError>()(
  "LinuxIdentityExhaustedError",
  { accountId: Schema.String, message: Schema.String },
) {}
