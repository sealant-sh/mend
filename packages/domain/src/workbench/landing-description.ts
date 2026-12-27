import type { PullRequestMediaItem, PullRequestMediaReport } from "./landing-description-schema.ts";
import type { LandedIssue } from "./landing.ts";

export * from "./landing-description-schema.ts";

/**
 * The pull request's description and title, and Mend's commit message (docs/adr/0007-landing.md,
 * "The pull request's description"). Pure: the landing service gathers the facts and these
 * render them, and the web's Land panel renders the same preview from the facts it has.
 *
 * The description is evidence, not a verdict. It says what changed and what the record shows, and
 * never that the change is ready, tested or safe. Checks appear only as the record shows them.
 */

/** Where Mend's section starts and ends. Text outside the markers is the person's and is kept. */
export const DESCRIPTION_START = "<!-- mend:landing:start -->";
export const DESCRIPTION_END = "<!-- mend:landing:end -->";

/**
 * Where the line naming the worktree's other pull requests sits (docs/adr/0032). It has markers of
 * its own so a sibling opened later can be added without writing the rest of the section again.
 */
export const SIBLINGS_START = "<!-- mend:siblings:start -->";
export const SIBLINGS_END = "<!-- mend:siblings:end -->";

/** More files than this are counted, not listed, so the description stays within GitHub's limit. */
export const DESCRIPTION_FILE_LIMIT = 200;

/** GitHub refuses a pull request body longer than this. */
export const GITHUB_BODY_LIMIT = 65_536;

/**
 * How git names a file's change in a range, as `git diff --name-status` spells it. Kept here, not
 * in the store, so every client can render a description preview.
 */
export type DescribedFileStatus =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "type-changed"
  | "unmerged"
  | "unknown";

export interface DescribedFile {
  readonly path: string;
  /** The path before a rename; null otherwise. */
  readonly oldPath: string | null;
  readonly status: DescribedFileStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

/** A check as the record shows it: the command and its exit code, observed. */
export interface DescribedCheck {
  readonly command: string;
  readonly exitCode: number;
}

/** One short delivery line shared by landing clients. */
export const pullRequestMediaLine = (media: PullRequestMediaReport | undefined): string | null => {
  if (media === undefined) return null;
  const count = media.delivered + media.reused;
  const parts =
    count === 0 ? [] : [`${count} ${count === 1 ? "capture" : "captures"} in the pull request`];
  if (media.unavailable !== undefined) parts.push(`media unavailable · ${media.unavailable}`);
  else
    for (const failure of media.failed)
      parts.push(`${failure.artifactId} not delivered · ${failure.reason}`);
  return parts.length === 0 ? null : parts.join(" · ");
};

export interface DescriptionInput {
  readonly media?: ReadonlyArray<PullRequestMediaItem>;
  /** The review tour's summary and approach; null when no tour exists. */
  readonly tour: { readonly summary: string; readonly approach: string | null } | null;
  /** The changed files with their line counts; null when they could not be read. */
  readonly files: ReadonlyArray<DescribedFile> | null;
  readonly checks: ReadonlyArray<DescribedCheck>;
  /**
   * The landed checkpoint; null in a preview, before the landing has taken it. The section then
   * says it is taken when the change lands.
   */
  readonly checkpoint: { readonly ordinal: number; readonly sha: string } | null;
  /** Links back to Mend; null where the install has no web origin to build one from. */
  readonly links: {
    readonly session: string | null;
    readonly review: string | null;
    readonly checkpoint: string | null;
  };
  /** Only for a repository of a worktree of several (docs/adr/0032). */
  readonly worktree?: {
    /** The other repositories' pull requests, as GitHub links them: `org/web#41`. */
    readonly siblings: ReadonlyArray<string>;
    readonly issue: LandedIssue | null;
  };
}

const plural = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

/** A path in Markdown code; a backtick in the name widens the fence so it cannot break out. */
const code = (text: string): string => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
};

/** One changed file: `path` · added · +12 −0. */
const fileLine = (file: DescribedFile): string => {
  const name =
    file.oldPath !== null && file.oldPath !== file.path
      ? `${code(file.oldPath)} → ${code(file.path)}`
      : code(file.path);
  const counts = file.binary ? "binary" : `+${file.additions} −${file.deletions}`;
  const status = file.status === "modified" ? "" : ` · ${file.status}`;
  return `- ${name}${status} · ${counts}`;
};

const filesSection = (
  files: ReadonlyArray<DescribedFile> | null,
  limit: number,
): ReadonlyArray<string> => {
  if (files === null) return ["## Changed files", "", "Not read · Mend could not list the files."];
  if (files.length === 0) return ["## Changed files", "", "No files differ from the base."];
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const listed = files.slice(0, limit).map(fileLine);
  const rest = files.length - listed.length;
  return [
    "## Changed files",
    "",
    `${plural(files.length, "file", "files")} · +${additions} −${deletions}`,
    "",
    ...listed,
    ...(rest > 0 ? [`- and ${plural(rest, "more file", "more files")}`] : []),
  ];
};

const link = (label: string, url: string | null, fallback: string): string =>
  url === null ? `- ${label}: ${fallback}` : `- ${label}: [${fallback}](${url})`;

const escapeLabel = (label: string): string =>
  label
    .replace(/\\/g, "\\\\")
    .replace(/([[\]`*_<>])/g, "\\$1")
    .replace(/[\r\n]+/g, " ");

/** Stable item markers let the attachment reader associate GitHub's rewritten URL. */
export const proofMarker = (id: string): string =>
  `<!-- mend:proof:${id.replace(/[^a-zA-Z0-9_-]/g, "")} -->`;

/** Captures are images first, with each video reference alone in its paragraph for GitHub. */
export const describeProofMedia = (
  items: ReadonlyArray<PullRequestMediaItem>,
  landedOrdinal: number | null,
): string => {
  if (items.length === 0) return "";
  return [
    "## Captures",
    "",
    ...items
      .toSorted((a, b) => Number(a.kind === "video") - Number(b.kind === "video"))
      .flatMap((item) => {
        const older =
          item.checkpointOrdinal !== null &&
          landedOrdinal !== null &&
          item.checkpointOrdinal < landedOrdinal
            ? ` · landed checkpoint #${landedOrdinal}`
            : "";
        const label = `${escapeLabel(item.label)}${older}`;
        if ("missing" in item.ref)
          return [
            proofMarker(item.artifactId),
            `${label} · not delivered · ${escapeLabel(item.ref.missing)}`,
            "",
          ];
        const ref = "url" in item.ref ? item.ref.url : item.ref.path;
        return [
          proofMarker(item.artifactId),
          label,
          "",
          item.kind === "video" && "url" in item.ref
            ? ref
            : `![${item.kind === "video" ? "" : escapeLabel(item.label)}](${ref})`,
          "",
        ];
      }),
  ].join("\n");
};

/** The words that tie a pull request to its Linear issue; null when it names none. */
export const issueLine = (issue: LandedIssue | null): string | null => {
  if (issue === null || issue.relation === "none") return null;
  return `${issue.relation === "fixes" ? "Fixes" : "Part of"} ${issue.key}`;
};

/** Empty but for its markers while there is no sibling, so one can be added later. */
const siblingsBlock = (siblings: ReadonlyArray<string>): string =>
  [
    SIBLINGS_START,
    ...(siblings.length === 0 ? [] : [`Also in this worktree: ${siblings.join(", ")}`]),
    SIBLINGS_END,
  ].join("\n");

const siblingsRange = (body: string): readonly [number, number] | null => {
  const start = body.indexOf(SIBLINGS_START);
  const end = start === -1 ? -1 : body.indexOf(SIBLINGS_END, start);
  return end === -1 ? null : [start, end + SIBLINGS_END.length];
};

/**
 * `body` naming `siblings` as the worktree's other pull requests, and otherwise as it was: the line
 * is replaced where it is, else added at the end of Mend's section, else after what is there. The
 * same siblings give the same body.
 */
export const withSiblings = (body: string, siblings: ReadonlyArray<string>): string => {
  const block = siblingsBlock(siblings);
  const range = siblingsRange(body);
  if (range !== null) return `${body.slice(0, range[0])}${block}${body.slice(range[1])}`;
  const end = body.indexOf(DESCRIPTION_END);
  if (end !== -1) return `${body.slice(0, end)}${block}\n${body.slice(end)}`;
  return body.trim() === "" ? block : `${body.trimEnd()}\n\n${block}`;
};

const renderSection = (input: DescriptionInput, fileLimit: number): string => {
  const summary =
    input.tour === null
      ? ["No summary · Mend has not composed a review tour for this change."]
      : [
          "## Summary",
          "",
          input.tour.summary.trim(),
          ...(input.tour.approach === null || input.tour.approach.trim() === ""
            ? []
            : ["", "## Approach", "", input.tour.approach.trim()]),
        ];
  const checks =
    input.checks.length === 0
      ? []
      : [
          "",
          "## Checks in the record",
          "",
          ...input.checks.map(
            (check) => `- ${code(check.command)} · exit ${check.exitCode} · observed`,
          ),
        ];
  const issue = issueLine(input.worktree?.issue ?? null);
  return [
    DESCRIPTION_START,
    ...(issue === null ? [] : [issue, ""]),
    ...summary,
    "",
    ...filesSection(input.files, fileLimit),
    ...checks,
    "",
    ...(input.media === undefined || input.media.length === 0
      ? []
      : [
          "<!-- mend:captures:start -->",
          describeProofMedia(input.media, input.checkpoint?.ordinal ?? null),
          "<!-- mend:captures:end -->",
          "",
        ]),
    "## In Mend",
    "",
    link("Session", input.links.session, "session"),
    link("Review", input.links.review, "review"),
    input.checkpoint === null
      ? "- Landed checkpoint: taken when this lands"
      : link(
          "Landed checkpoint",
          input.links.checkpoint,
          `checkpoint ${input.checkpoint.ordinal} · ${input.checkpoint.sha.slice(0, 7)}`,
        ),
    "",
    ...(input.worktree === undefined ? [] : [siblingsBlock(input.worktree.siblings), ""]),
    "<sub>Mend writes this section from the session record and replaces it on each landing. Text outside it is kept.</sub>",
    DESCRIPTION_END,
  ].join("\n");
};

/**
 * Mend's section of the description, between its markers: the tour's summary and approach, the
 * changed files with their line counts, the checks the record shows, and links back to Mend.
 */
export const describePullRequest = (input: DescriptionInput): string => {
  const full = renderSection(input, DESCRIPTION_FILE_LIMIT);
  // A long list of long paths can outgrow GitHub's limit: the counts stay, the list goes.
  return full.length <= GITHUB_BODY_LIMIT / 2 ? full : renderSection(input, 0);
};

/**
 * The body to send: Mend's section in place of the one it wrote before, so anything a person
 * wrote above or below it survives. A body with no markers (a person rewrote it, or the agent
 * opened the pull request) keeps its text, with Mend's section after it.
 */
export const mergeDescription = (existing: string | null, section: string): string => {
  const body = existing ?? "";
  const start = body.indexOf(DESCRIPTION_START);
  const end = start === -1 ? -1 : body.indexOf(DESCRIPTION_END, start);
  const capturesStart = start === -1 ? -1 : body.indexOf("<!-- mend:captures:start -->", start);
  const capturesEnd = body.indexOf("<!-- mend:captures:end -->", capturesStart);
  if (
    !section.includes("<!-- mend:captures:start -->") &&
    capturesStart !== -1 &&
    capturesEnd !== -1 &&
    capturesEnd < end
  ) {
    section = section.replace(
      "## In Mend",
      `${body.slice(capturesStart, capturesEnd + "<!-- mend:captures:end -->".length)}\n\n## In Mend`,
    );
  }
  if (body.trim() === "") return section;
  if (start === -1 || end === -1) {
    // A pull request opened outside Mend may carry the line alone; the section has its own.
    const range = section.includes(SIBLINGS_START) ? siblingsRange(body) : null;
    const kept = range === null ? body : `${body.slice(0, range[0])}${body.slice(range[1])}`;
    return kept.trim() === "" ? section : `${kept.trimEnd()}\n\n${section}`;
  }
  return `${body.slice(0, start)}${section}${body.slice(end + DESCRIPTION_END.length)}`;
};

/**
 * The body when the owner wrote the description themselves: their words, then Mend's section.
 * What sat outside the section on GitHub is replaced, since the owner asked for these words.
 */
export const ownerDescription = (text: string, section: string): string => {
  const own = text.trim();
  return own === "" ? section : `${own}\n\n${section}`;
};

/**
 * The title Mend opens a pull request with: the owner's own when they gave one, else the
 * session's label. On an update Mend sends only a title the owner gave for that landing, so a
 * title edited on GitHub is kept.
 */
export const pullRequestTitle = (input: {
  readonly explicit: string | null;
  readonly label: string | null;
  readonly sessionId: string;
}): string => {
  const explicit = input.explicit?.trim() ?? "";
  if (explicit !== "") return explicit;
  const label = input.label?.trim() ?? "";
  if (label !== "") return label;
  return `Mend session ${input.sessionId.slice(0, 8)}`;
};

const SUBJECT_LIMIT = 72;

/** The first line cut at a word boundary to fit a commit subject. */
const subjectOf = (line: string): { readonly subject: string; readonly cut: boolean } => {
  if (line.length <= SUBJECT_LIMIT) return { subject: line, cut: false };
  const room = line.slice(0, SUBJECT_LIMIT - 1);
  const space = room.lastIndexOf(" ");
  return { subject: `${(space > 20 ? room.slice(0, space) : room).trimEnd()}…`, cut: true };
};

/**
 * The message of the commit Mend writes for work the agent left uncommitted: the tour's summary
 * when a tour exists, the session's label otherwise, and a `Mend-Session:` trailer that links to
 * the session (its id when the install has no web origin).
 */
export const landingCommitMessage = (input: {
  readonly tourSummary: string | null;
  readonly label: string | null;
  readonly sessionId: string;
  readonly sessionUrl: string | null;
}): string => {
  const trailer = `Mend-Session: ${input.sessionUrl ?? input.sessionId}`;
  const summary = input.tourSummary?.trim() ?? "";
  if (summary === "") {
    const title = pullRequestTitle({
      explicit: null,
      label: input.label,
      sessionId: input.sessionId,
    });
    const { subject, cut } = subjectOf(title.split("\n")[0] ?? title);
    return `${subject}\n\n${cut ? `${title}\n\n` : ""}${trailer}\n`;
  }
  const [first = "", ...rest] = summary.split("\n");
  const { subject, cut } = subjectOf(first.trim());
  const body = (cut ? summary : rest.join("\n")).trim();
  return `${subject}\n\n${body === "" ? "" : `${body}\n\n`}${trailer}\n`;
};

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The branch a pull request merges into: the session's base as a branch name. A base recorded as
 * a remote-tracking or full ref is reduced to the branch; a base that was a commit, or none,
 * falls back to the project's default branch.
 */
export const pullRequestBase = (baseRef: string | null, defaultBranch: string): string => {
  if (baseRef === null) return defaultBranch;
  const branch = baseRef
    .trim()
    .replace(/^refs\/heads\//, "")
    .replace(/^refs\/remotes\/origin\//, "")
    .replace(/^origin\//, "");
  if (branch === "" || branch === "HEAD" || FULL_SHA.test(branch)) return defaultBranch;
  return branch;
};
