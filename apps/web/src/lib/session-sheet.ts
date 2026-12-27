import {
  pullRequestsState,
  recordedPullRequest,
  worktreePullRequests,
} from "@mend/domain/workbench";
import type { LumpPr, LumpStatus } from "@mend/ui/components/lump";

import type { SessionDetailDto, SessionStatusDto, WorktreePullRequestDto } from "./api.ts";
import type { RestoreMark } from "./checkpoint-restores.ts";
import type { ConversationRow } from "./conversation-rows.ts";
import type { CheckpointMark } from "./turn-checkpoints.ts";

/** The address of a session's page, the conversation tab of its workspace's sheet. */
export const sessionLink = (sessionId: string) =>
  ({ to: "/sessions/$sessionId", params: { sessionId } }) as const;

/** The lump's shape for a session's status: running, waiting on you, done, failed, stopped, idle. */
export const lumpStatusOf = (status: SessionStatusDto): LumpStatus => {
  switch (status) {
    case "starting":
    case "running":
      return "run";
    case "waiting":
      return "wait";
    case "idle":
      return "idle";
    case "completed":
      return "done";
    case "failed":
      return "fail";
    case "stopping":
    case "stopped":
      return "stop";
  }
};

/**
 * The worktree's pull requests, one for each repository that has one, from the session's detail:
 * what the lump's colour reads together and its tab lists.
 */
export const pullRequestsOf = (
  detail: Pick<SessionDetailDto, "landings" | "repositoryLandings">,
): ReadonlyArray<WorktreePullRequestDto> => {
  if (detail.repositoryLandings !== undefined)
    return worktreePullRequests(detail.repositoryLandings);
  const pullRequest = recordedPullRequest(detail.landings);
  return pullRequest === null ? [] : [{ ...pullRequest, repository: null }];
};

/** The lump's colour: the worktree's pull requests as `gh` last reported them. */
export const lumpPrOf = (
  detail: Pick<SessionDetailDto, "landings" | "repositoryLandings">,
): LumpPr => pullRequestsState(pullRequestsOf(detail));

/** A session's status as the tab says it to a screen reader: the words the inbox rows use. */
export const STATUS_WORDS: Readonly<Record<SessionStatusDto, string>> = {
  starting: "Starting",
  running: "Running",
  waiting: "Waiting on you",
  idle: "Replied",
  stopping: "Saving",
  completed: "Completed",
  failed: "Failed",
  stopped: "Stopped",
};

const sameDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * When a message was sent, for its byline: the clock time today ("10:42"), the day and the time
 * before today ("13 Nov, 10:42"), and the year too when it isn't this year.
 */
export const messageTime = (at: Date, now: Date): string => {
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (sameDay(at, now)) return time;
  const day = at.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
  return `${day}, ${time}`;
};

/** A landing as the conversation marks it (`landingMarks` in `lib/landing.ts`). */
export interface LandingEntryMark {
  readonly key: string;
  readonly label: string;
  /** Null for a landing of several repositories, which pushed a commit in each. */
  readonly sha: string | null;
  readonly at: string;
  /** Its pull requests, each a link in these words. */
  readonly pullRequests: ReadonlyArray<{ readonly label: string; readonly url: string }>;
}

/**
 * One entry of the conversation: a message, or a checkpoint, a landing or a going back to a
 * checkpoint between messages.
 */
export type ConversationEntry =
  | { readonly kind: "row"; readonly row: ConversationRow }
  | { readonly kind: "checkpoint"; readonly key: string; readonly mark: CheckpointMark }
  | { readonly kind: "landing"; readonly key: string; readonly mark: LandingEntryMark }
  | { readonly kind: "restore"; readonly key: string; readonly mark: RestoreMark };

/**
 * The turns' checkpoints laid into the conversation (`checkpointMarks` in `lib/turn-checkpoints.ts`
 * says which), each right after its turn's reply: after the turn's last reply row, else after the
 * last row older than the checkpoint. So none comes before the first message, and a turn has one
 * at most. One with no row before it in the held window belongs to an earlier window.
 */
export const withCheckpoints = (
  rows: ReadonlyArray<ConversationRow>,
  marks: ReadonlyArray<CheckpointMark>,
): ReadonlyArray<ConversationEntry> => {
  const after = new Map<number, Array<CheckpointMark>>();
  for (const mark of marks.toSorted((a, b) => a.ordinal - b.ordinal)) {
    const reply = rows.findLastIndex((row) => row.kind === "agent" && row.turn?.id === mark.turnId);
    const index = reply === -1 ? rows.findLastIndex((row) => row.at <= mark.at) : reply;
    if (index === -1) continue;
    const held = after.get(index) ?? [];
    held.push(mark);
    after.set(index, held);
  }
  return rows.flatMap(
    (row, index): ReadonlyArray<ConversationEntry> => [
      { kind: "row", row },
      ...(after.get(index) ?? []).map(
        (mark): ConversationEntry => ({ kind: "checkpoint", key: mark.key, mark }),
      ),
    ],
  );
};

const entryAt = (entry: ConversationEntry): string =>
  entry.kind === "row" ? entry.row.at : entry.mark.at;

/** A line between messages, placed by when it happened. */
type TimedLine = Extract<ConversationEntry, { readonly kind: "landing" | "restore" }>;

/**
 * Lines laid into the conversation, each after the last entry that came before it. A line older
 * than every entry held belongs to an earlier window, as checkpoints do.
 */
const withTimedLines = (
  entries: ReadonlyArray<ConversationEntry>,
  lines: ReadonlyArray<TimedLine>,
  fromStart: boolean,
): ReadonlyArray<ConversationEntry> => {
  const out = [...entries];
  for (const line of lines.toSorted((a, b) => a.mark.at.localeCompare(b.mark.at))) {
    const index = out.findLastIndex((entry) => entryAt(entry) <= line.mark.at) + 1;
    if (index === 0 && out.length > 0 && !fromStart) continue;
    out.splice(index, 0, line);
  }
  return out;
};

/**
 * The session's landings laid into its conversation (Doop "Session · landed": "Checkpoint 9
 * landed as pull request #412" after checkpoint 9).
 */
export const withLandings = (
  entries: ReadonlyArray<ConversationEntry>,
  marks: ReadonlyArray<LandingEntryMark>,
  fromStart: boolean,
): ReadonlyArray<ConversationEntry> =>
  withTimedLines(
    entries,
    marks.map((mark) => ({ kind: "landing", key: mark.key, mark })),
    fromStart,
  );

/** The worktree's restores (SLNT-1259) laid into the conversation the same way. */
export const withRestores = (
  entries: ReadonlyArray<ConversationEntry>,
  marks: ReadonlyArray<RestoreMark>,
  fromStart: boolean,
): ReadonlyArray<ConversationEntry> =>
  withTimedLines(
    entries,
    marks.map((mark) => ({ kind: "restore", key: mark.key, mark })),
    fromStart,
  );
