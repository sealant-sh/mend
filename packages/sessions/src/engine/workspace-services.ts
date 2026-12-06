import { type SessionNotFoundError } from "@mend/db";
import { type SessionId, type ServiceId } from "@mend/domain";
import {
  type Session,
  type SessionProcess,
  ServiceStartProgress,
  type ServiceView,
  type SessionProcessKind,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { SealantPlatformError } from "@mend/sealant";
import { Effect, Deferred, Duration, Schedule } from "effect";

import { ServiceBindError } from "../service-host.ts";
import { SetupNotRun } from "../setup-run.ts";
import { LegacyBenchReadOnlyError, ServiceStartError, SessionNotLiveError } from "./errors.ts";
import { type EngineRefusal } from "./refusals.ts";

/**
 * Every report that changes nothing spends from this bound instead. It is read only once a report
 * is known to change nothing, so it can never refuse a change, and refusing a no-op loses nothing.
 */
export const AGENT_HOOK_NO_OPS_PER_MINUTE = 600;

/**
 * Between the words pasted into a terminal and the Enter that sends them: a TUI reads an Enter that
 * comes right after text as more of the paste (Codex's TUI did, at 0.160), so it waits a moment.
 */
export const TERMINAL_ENTER_AFTER = Duration.millis(500);

/**
 * The owner's words as a bracketed paste (SLNT-1235): one block the TUI takes as typed text, never
 * as keys. An escape inside could end the paste early, so none is kept.
 */
export const terminalPaste = (words: string): string =>
  `\x1b[200~${words.replaceAll("\x1b", "")}\x1b[201~`;

export type StartOutcome =
  | { readonly _tag: "Ready" }
  /** Still running, and its `ready` rule never held within its timeout. */
  | { readonly _tag: "NotReady"; readonly reason: string }
  /** Stopped or replaced before it answered. */
  | { readonly _tag: "Ended" };

export type PlanFailure =
  | SessionNotFoundError
  | SessionNotLiveError
  | LegacyBenchReadOnlyError
  | SealantPlatformError
  | EngineRefusal
  | ServiceBindError
  | ServiceStartError
  | HistoryAdmissionRefusedError;

export type PlanRefusal = "stopped" | "taken" | "claim-lost";

/**
 * Who follows an automatic start (a preview preparation): it hears each change of the plan's
 * progress and admits the Service's attempt, under the lifecycle permit, just before it begins.
 */
export interface PlanFollower {
  readonly progress: (progress: ServiceStartProgress) => Effect.Effect<void>;
  readonly admit: Effect.Effect<PlanRefusal | null>;
}

export interface PlanEnd {
  readonly view: ServiceView;
  readonly outcome: StartOutcome;
}

/** A recipe start's plan: it runs to its end or a Stop, whatever happens to its request. */
export interface ServicePlan {
  readonly sessionId: SessionId;
  readonly names: ReadonlySet<string>;
  progress: ServiceStartProgress;
  /** A Stop of one of its Services, or of all the session's: it starts nothing more. */
  stopped: boolean;
  readonly stopping: Deferred.Deferred<void>;
  target: ServiceId | null;
  readonly done: Deferred.Deferred<PlanEnd, PlanFailure>;
  /** Whether its Service would get a preview. */
  readonly previewable: boolean;
  /** The caller following it now; a caller that joins the plan by its start id takes over. */
  follower: PlanFollower | null;
  refused: PlanRefusal | null;
}

export const progressTo = (plan: ServicePlan, progress: ServiceStartProgress) =>
  Effect.suspend(() => {
    plan.progress = progress;
    return plan.follower === null ? Effect.void : plan.follower.progress(progress);
  });

/**
 * The mark that keys a refusal's words to one process, by id: a rename does not strand them, and
 * after a restart they mark exactly that process as refused, never a healthy sibling or a later
 * process that took its label (reviews 4 and 5 of mend#558).
 */
const refusalMark = (processId: string) => `(${processId.slice(0, 8)}) could not be stopped`;

const PROCESS_NOUNS: Readonly<Record<SessionProcessKind, string>> = {
  shell: "shell",
  "agent-pty": "agent",
  "agent-protocol": "agent",
  "agent-external": "agent",
  service: "Service",
  screen: "screen",
};

/** What the session line says for one process the platform would not close. */
export const notStoppedWords = (process: Pick<SessionProcess, "id" | "kind" | "label">) => {
  const kind = PROCESS_NOUNS[process.kind];
  const named = process.label === null ? kind : `${kind} "${process.label}"`;
  return `the ${named} ${refusalMark(process.id)} · the platform did not close it · stop again`;
};

/** The words a refusal of `processId` left on `summary`, whatever the label was then; null if none. */
export const refusalWordsIn = (summary: string | null, processId: string): string | null => {
  if (summary === null) return null;
  const at = summary.indexOf(refusalMark(processId));
  if (at < 0) return null;
  const tail = " · stop again";
  const end = summary.indexOf(tail, at);
  if (end < 0) return null;
  const before = summary.lastIndexOf(" · the ", at);
  const start = before < 0 ? 0 : before + 3;
  return summary.slice(start, end + tail.length);
};

/** A PTY close that failed is tried again twice, a little later each time. */
export const PTY_CLOSE_RETRY = Schedule.max([
  Schedule.exponential("250 millis"),
  Schedule.recurs(2),
]);

/** Hidden shell sessions created by the retired desktop bench path. */
export const isLegacyBench = (session: Session): boolean =>
  session.harness === "shell" && session.label === "bench";

export const setupErrorOf = (error: { readonly _tag: string; readonly message: string }) =>
  error instanceof ServiceStartError
    ? error
    : new ServiceStartError({
        message:
          error._tag === "SessionNotLiveError"
            ? "This session has no live workspace, so setup cannot run. Resume it, then run the recipe."
            : error instanceof SetupNotRun
              ? error.message
              : `setup did not run · ${error.message}`,
        ...(error instanceof SetupNotRun && error.failed !== undefined
          ? { setupFailed: error.failed }
          : {}),
      });
