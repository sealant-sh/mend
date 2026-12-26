import type { LaunchLogEntry } from "@mend/domain/workbench";

/** How long after `start` a moment came, as a clock reads it: `0:04`, `11:02`, `1:02:09`. */
export const elapsedSince = (start: Date, at: Date): string => {
  const total = Math.max(0, Math.floor((at.getTime() - start.getTime()) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours === 0
    ? `${minutes}:${seconds}`
    : `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`;
};

/** One row of the build and boot log: how long into the launch, its words and its machine text. */
export interface LaunchLogRow {
  readonly seq: number;
  readonly elapsed: string;
  readonly words: string;
  readonly detail: string | null;
  readonly failed: boolean;
}

/**
 * A detail as one row shows it: its first line, with `…` when it has more. A failed start's reason
 * can run to a build's whole output; the banner above the conversation holds all of it.
 */
const firstLineOf = (detail: string | null): string | null => {
  if (detail === null) return null;
  const [first = "", ...rest] = detail.split("\n");
  return rest.some((line) => line.trim() !== "") ? `${first.trimEnd()} …` : first;
};

/** The log's rows, each timed from the launch's first entry. */
export const launchLogRows = (
  entries: ReadonlyArray<Pick<LaunchLogEntry, "seq" | "at" | "kind" | "words" | "detail">>,
): ReadonlyArray<LaunchLogRow> => {
  const start = entries[0]?.at;
  if (start === undefined) return [];
  return entries.map((entry) => ({
    seq: entry.seq,
    elapsed: elapsedSince(start, entry.at),
    words: entry.words,
    detail: firstLineOf(entry.detail),
    failed: entry.kind === "failed",
  }));
};
