import { Context, Effect, Layer, Ref } from "effect";

import { Bridges } from "../bridges.ts";
import type { SessionUpdate } from "../protocol.ts";
import type { PathRefusal } from "./paths.ts";

/** Why one path was not copied. */
export type SkipReason =
  | { readonly _tag: "Path"; readonly refusal: PathRefusal }
  /** A parent in the folder is a symbolic link, or a file. */
  | { readonly _tag: "Parent"; readonly parent: string; readonly is: "link" | "file" }
  /** The folder ignores case and another listed path differs from this one only by case. */
  | { readonly _tag: "Case"; readonly other: string }
  | { readonly _tag: "TooLarge"; readonly bytes: number; readonly limit: number }
  /** The person's own file under a name this checkout ignores; the copy never wrote it. */
  | { readonly _tag: "Ignored" }
  /** Git could not say whether the checkout ignores it, and the person has a file there. */
  | { readonly _tag: "Unchecked" }
  /** A directory with files in it stands where the session has a file. */
  | { readonly _tag: "Directory" }
  /** Something other than a file, link or directory (a socket, a FIFO) stands there. */
  | { readonly _tag: "Special" }
  /** The bytes Mend sent did not have the blob id the listing named. */
  | { readonly _tag: "Mismatch" }
  /** The server listed it and does not hand it over: a submodule, a path or link it cannot serve. */
  | { readonly _tag: "Server"; readonly reason: "gitlink" | "path" | "link" | "too-large" };

/** Why a folder gets chat only. */
export type ChatOnlyReason =
  | { readonly _tag: "NotACheckout"; readonly words: string }
  | { readonly _tag: "NoWorktree" }
  | { readonly _tag: "Busy"; readonly holder: string }
  | {
      readonly _tag: "FolderMismatch";
      readonly baseSha: string;
      readonly head: string | null;
      readonly clean: boolean;
    }
  | { readonly _tag: "WorktreeGone" }
  /** The folder's copy state, or the worktree's base, could not be read. */
  | { readonly _tag: "Unreadable"; readonly words: string };

/** What the copy tells the thread. Each is said once per path or once per cause. */
export type MirrorReport =
  | { readonly _tag: "Kept"; readonly path: string; readonly keptAt: string }
  | { readonly _tag: "Skipped"; readonly path: string; readonly reason: SkipReason }
  | { readonly _tag: "LeftBehindChanged"; readonly path: string }
  | { readonly _tag: "Truncated" }
  | { readonly _tag: "ChatOnly"; readonly reason: ChatOnlyReason }
  | { readonly _tag: "Failing"; readonly cause: string };

/** The key a report is said once under. */
export const reportKey = (report: MirrorReport): string => {
  switch (report._tag) {
    case "Kept":
      // Kept once per path: a second local edit of the same path is kept, and not said again.
      return `kept:${report.path}`;
    case "Skipped":
      return `skipped:${report.reason._tag}:${report.path}`;
    case "LeftBehindChanged":
      return `left-behind:${report.path}`;
    case "Truncated":
      return "truncated";
    case "ChatOnly":
      return `chat-only:${report.reason._tag}`;
    case "Failing":
      return `failing:${report.cause}`;
  }
};

const skipWords = (reason: SkipReason): string => {
  switch (reason._tag) {
    case "Path":
      return reason.refusal === "git"
        ? "it names a .git folder"
        : reason.refusal === "too-long"
          ? "the path is longer than 4096 bytes"
          : "the path is not one the copy writes (absolute, empty, `.` or `..`, a backslash or NUL)";
    case "Parent":
      return reason.is === "link"
        ? `${reason.parent} is a symbolic link here, and nothing is written through one`
        : `${reason.parent} is a file here, not a folder`;
    case "Case":
      return `this folder's file system takes ${reason.other} as the same name, and that file stays as it is`;
    case "TooLarge":
      return `it is ${mib(reason.bytes)}, over the ${mib(reason.limit)} limit (MEND_ACP_FILE_BYTES)`;
    case "Ignored":
      return "this folder ignores that name and keeps its own file there, which stays as it is";
    case "Unchecked":
      return "git could not check this folder's ignore rules for it, and a file of yours is there, so it stays as it is for now";
    case "Directory":
      return "a folder with files in it stands there";
    case "Special":
      return "something that is not a file stands there";
    case "Mismatch":
      return "the bytes Mend sent were not the file it listed";
    case "Server":
      return reason.reason === "gitlink"
        ? "it is a submodule"
        : reason.reason === "link"
          ? "it is a symbolic link whose target is not text"
          : reason.reason === "too-large"
            ? "Mend does not serve a file that large"
            : "Mend cannot serve that path";
  }
};

const mib = (bytes: number): string => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MiB`;

const chatOnlyWords = (reason: ChatOnlyReason): string => {
  switch (reason._tag) {
    case "NotACheckout":
      return `This folder is not a git checkout, so the session's files are not copied here; chat goes on. ${reason.words}`;
    case "NoWorktree":
      return "This session has no worktree, so there are no files to copy here; chat goes on.";
    case "Busy":
      return `Another mend acp (${reason.holder}) is already copying a session's files into this folder, so this one does not; chat goes on.`;
    case "FolderMismatch":
      return `This folder ${reason.clean ? `is at ${reason.head?.slice(0, 12) ?? "no commit"}` : "has uncommitted changes"}, not the session's base commit, so the session's files are not copied here; chat goes on. To see them here, open a clean checkout of ${reason.baseSha} (\`git switch --detach ${reason.baseSha}\`) and load the session again.`;
    case "WorktreeGone":
      return "The session's worktree is gone, so the copy stopped. The files already here stay.";
    case "Unreadable":
      return `The session's files are not copied here, because the copy could not get started: ${reason.words}. Chat goes on.`;
  }
};

/** One report as the thread says it. */
export const reportWords = (report: MirrorReport): string => {
  switch (report._tag) {
    case "Kept":
      return `${report.path}: your version was changed here, so it was moved to ${report.keptAt} before the session's version was written.`;
    case "Skipped":
      return `${report.path} was not copied: ${skipWords(report.reason)}.`;
    case "LeftBehindChanged":
      return `${report.path} was left behind when the folder was handed off, and the session changed it; the copy leaves your version here.`;
    case "Truncated":
      return "The session changed more than 20,000 files, so the copy stopped writing; chat goes on.";
    case "ChatOnly":
      return chatOnlyWords(report.reason);
    case "Failing":
      return `The copy could not write here: ${report.cause}. It tries again on the next change.`;
  }
};

/** A tool call's title for one batch of reports: what happened, short. */
export const reportTitle = (reports: ReadonlyArray<MirrorReport>): string => {
  const [only] = reports;
  if (only === undefined || reports.length > 1)
    return `The session's files here: ${reports.length} notes`;
  switch (only._tag) {
    case "Kept":
      return `Kept your version of ${only.path}`;
    case "Skipped":
      return `Not copied: ${only.path}`;
    case "LeftBehindChanged":
      return `Left your ${only.path} as it is`;
    case "Truncated":
      return "Stopped copying the session's files";
    case "ChatOnly":
      return "Not copying the session's files here";
    case "Failing":
      return "Could not copy the session's files";
  }
};

/** One batch of reports as the tool call the thread shows. */
export const reportUpdate = (
  toolCallId: string,
  reports: ReadonlyArray<MirrorReport>,
): SessionUpdate => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title: reportTitle(reports),
  kind: "other",
  status: "completed",
  content: [
    {
      type: "content",
      content: { type: "text", text: reports.map(reportWords).join("\n") },
    },
  ],
});

/**
 * Where the copy's reports go: a tool call in the tool's thread, titled for the copy (the bridge
 * in `mend acp`). Never stdout, which carries the protocol.
 */
export class MirrorReports extends Context.Service<
  MirrorReports,
  {
    readonly report: (localId: string, reports: ReadonlyArray<MirrorReport>) => Effect.Effect<void>;
  }
>()("@mend/acp/mirror/MirrorReports") {
  /** Each batch as one tool call in the thread of its ACP session, through the session bridge. */
  static readonly layer: Layer.Layer<MirrorReports, never, Bridges> = Layer.effect(
    MirrorReports,
    Effect.gen(function* () {
      const bridges = yield* Bridges;
      const sent = yield* Ref.make(0);
      return MirrorReports.of({
        report: (localId, reports) =>
          Ref.updateAndGet(sent, (n) => n + 1).pipe(
            Effect.flatMap((n) =>
              bridges.post(localId, reportUpdate(`mend-copy:${localId}:${n}`, reports)),
            ),
            // The thread is gone (the tool closed it): nobody is left to tell.
            Effect.catchTag("RpcFailure", (error) =>
              Effect.logWarning("mirror: a report found no thread to go to", error),
            ),
          ),
      });
    }),
  );
}
