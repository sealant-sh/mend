import { Effect, Option, Schema } from "effect";

import type { GitHubRepository } from "./github.ts";

/**
 * The `gh` calls of the pull request step, as argv for a workspace `exec`, and the parsers for
 * what `gh` answers (docs/adr/0007-landing.md, "Where each step runs"). The repository and both
 * branches are always explicit, so nothing depends on the directory `gh` runs in, and every value
 * a person chose rides as `--flag=value` so it can never read as an option. The body travels in a
 * file Mend writes first: `exec` takes no stdin.
 */

/** `gh` never prompts, never checks for updates and never colours what Mend parses. */
export const gh = (args: ReadonlyArray<string>): ReadonlyArray<string> => [
  "env",
  "GH_PROMPT_DISABLED=1",
  "GH_TELEMETRY=0",
  "GH_NO_UPDATE_NOTIFIER=1",
  "NO_COLOR=1",
  "gh",
  ...args,
];

/**
 * The fields Mend reads back from every pull request `gh` shows. The head's branch, commit and
 * repository say whether a pull request is from origin's own branch or from a fork.
 */
export const PULL_REQUEST_FIELDS =
  "number,url,state,title,body,headRefName,headRefOid,isCrossRepository,headRepositoryOwner,createdAt,mergeable";

/** How many pull requests a lookup reads: enough to see past a fork's same-named branch. */
const LIST_LIMIT = 20;

/** One pull request, by number or URL. */
export const viewArgv = (repository: GitHubRepository, pullRequest: number | string) =>
  gh([
    "pr",
    "view",
    String(pullRequest),
    `--repo=${repository.slug}`,
    `--json=${PULL_REQUEST_FIELDS}`,
  ]);

/**
 * The open pull requests from a branch name: the agent may have opened one. `--head` matches the
 * name in any repository, a fork's included, so the caller keeps the one on origin
 * (`firstOnOrigin`).
 */
export const openForBranchArgv = (repository: GitHubRepository, branch: string) =>
  gh([
    "pr",
    "list",
    `--repo=${repository.slug}`,
    `--head=${branch}`,
    "--state=open",
    `--json=${PULL_REQUEST_FIELDS}`,
    `--limit=${LIST_LIMIT}`,
  ]);

/** Every pull request from a branch name, open, closed or merged, newest first. */
export const anyForBranchArgv = (repository: GitHubRepository, branch: string) =>
  gh([
    "pr",
    "list",
    `--repo=${repository.slug}`,
    `--head=${branch}`,
    "--state=all",
    `--json=${PULL_REQUEST_FIELDS}`,
    `--limit=${LIST_LIMIT}`,
  ]);

/**
 * Every pull request into the repository that contains a commit, from any branch or fork: how a
 * pull request whose branch Mend never saw (pushed over HTTPS to a fork) is found by the agent's
 * own commit.
 */
export const anyWithCommitArgv = (repository: GitHubRepository, sha: string) =>
  gh([
    "pr",
    "list",
    `--repo=${repository.slug}`,
    `--search=${sha}`,
    "--state=all",
    `--json=${PULL_REQUEST_FIELDS}`,
    `--limit=${LIST_LIMIT}`,
  ]);

export const createArgv = (input: {
  readonly repository: GitHubRepository;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly bodyFile: string;
}) =>
  gh([
    "pr",
    "create",
    `--repo=${input.repository.slug}`,
    `--head=${input.head}`,
    `--base=${input.base}`,
    `--title=${input.title}`,
    `--body-file=${input.bodyFile}`,
  ]);

/** An update: the body always, the title only when the owner gave one for this landing. */
export const editArgv = (input: {
  readonly repository: GitHubRepository;
  readonly number: number;
  readonly title: string | null;
  readonly bodyFile: string;
  readonly attachments?: ReadonlyArray<string>;
}) =>
  gh([
    "pr",
    "edit",
    String(input.number),
    `--repo=${input.repository.slug}`,
    `--body-file=${input.bodyFile}`,
    ...(input.title === null ? [] : [`--title=${input.title}`]),
    ...(input.attachments ?? []).map((file) => `--attach=${file}`),
  ]);

/** Argument chunks stay well under Linux's 128 KiB limit for one argument. */
const CHUNK = 60_000;

/**
 * Write `content` to `file` inside the workspace, readable by its owner only. The content rides
 * base64-encoded in argument chunks, since `exec` has no stdin.
 */
export const writeFileArgv = (file: string, content: string): ReadonlyArray<string> => {
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const chunks: Array<string> = [];
  for (let offset = 0; offset < encoded.length; offset += CHUNK) {
    chunks.push(encoded.slice(offset, offset + CHUNK));
  }
  const script =
    'umask 077; file="$1"; shift; for chunk; do printf %s "$chunk"; done | base64 -d > "$file"';
  return ["sh", "-c", script, "sh", file, ...chunks];
};

export const removeFileArgv = (file: string): ReadonlyArray<string> => ["rm", "-f", "--", file];

/** Create a private directory without adopting an existing one. */
export const createDirectoryArgv = (directory: string): ReadonlyArray<string> => [
  "mkdir",
  "-m",
  "700",
  "--",
  directory,
];

/** Remove an owned directory, so a late child-file open cannot recreate its pathname. */
export const removeDirectoryArgv = (directory: string): ReadonlyArray<string> => [
  "rm",
  "-rf",
  "--",
  directory,
];

// ─── What gh answers ────────────────────────────────────────────────────────

const GhPullRequest = Schema.Struct({
  number: Schema.Int,
  url: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  title: Schema.String,
  body: Schema.String,
  // Asked for in PULL_REQUEST_FIELDS; a `gh` that leaves one out reads as origin's own branch.
  headRefName: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  headRefOid: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  isCrossRepository: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  headRepositoryOwner: Schema.NullOr(Schema.Struct({ login: Schema.String })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(null)),
  ),
  createdAt: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  // `UNKNOWN` while GitHub works it out, as it does just after a push.
  mergeable: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("UNKNOWN"))),
});

/** A pull request as `gh` showed it, in Mend's words for its state. */
export interface PullRequestView {
  readonly number: number;
  readonly url: string;
  readonly state: "open" | "closed" | "merged";
  readonly title: string;
  readonly body: string;
  /** The branch its head is, in whichever repository holds it. */
  readonly headRefName: string;
  /** The commit its head is at; empty when `gh` did not say. */
  readonly headRefOid: string;
  /** Its head is in another repository than the one it merges into: a fork. */
  readonly crossRepository: boolean;
  /** Who owns the repository its head is in, when `gh` said. */
  readonly headOwner: string | null;
  /** When it was opened, when `gh` said. */
  readonly createdAt: Date | null;
  /** GitHub says it can't merge without someone resolving a conflict. */
  readonly conflict: boolean;
}

const dateOf = (value: string | null): Date | null => {
  if (value === null) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const toView = (wire: typeof GhPullRequest.Type): PullRequestView => ({
  number: wire.number,
  url: wire.url,
  state: wire.state === "OPEN" ? "open" : wire.state === "CLOSED" ? "closed" : "merged",
  title: wire.title,
  body: wire.body,
  headRefName: wire.headRefName,
  headRefOid: wire.headRefOid,
  crossRepository: wire.isCrossRepository,
  headOwner: wire.headRepositoryOwner?.login ?? null,
  createdAt: dateOf(wire.createdAt),
  conflict: wire.state === "OPEN" && wire.mergeable === "CONFLICTING",
});

const decodeView = Schema.decodeUnknownOption(Schema.fromJsonString(GhPullRequest));
const decodeList = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(GhPullRequest)));

/** `gh pr view --json`; null when the output is not the JSON asked for. */
export const parsePullRequest = (stdout: string): PullRequestView | null =>
  Option.match(decodeView(stdout.trim()), { onNone: () => null, onSome: toView });

/** `gh pr list --json`: every pull request, in `gh`'s order; null when the output is not JSON. */
export const parsePullRequests = (stdout: string): ReadonlyArray<PullRequestView> | null =>
  Option.match(decodeList(stdout.trim()), {
    onNone: () => null,
    onSome: (list) => list.map(toView),
  });

/**
 * `gh pr list --json`: the first pull request whose head is on origin, null when there is none or
 * the output is not JSON. A fork's pull request from a branch of the same name is not the one
 * Mend pushed.
 */
export const firstOnOrigin = (stdout: string): PullRequestView | null =>
  parsePullRequests(stdout)?.find((pullRequest) => !pullRequest.crossRepository) ?? null;

/**
 * What `gh pr create` printed as the new pull request's URL: its last line that is one. `gh`
 * prints warnings before it on stderr, and some versions echo progress to stdout.
 */
export const createdUrl = (stdout: string): string | null =>
  stdout
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => /^https:\/\/\S+\/pull\/\d+$/.test(line)) ?? null;

// ─── What the agent ran ─────────────────────────────────────────────────────

/** One thing the agent did in a turn, as much of it as the opened-pull-request scan reads. */
export interface TurnItemText {
  readonly kind: string;
  readonly title: string | null;
  readonly text: string | null;
  readonly data: unknown;
}

const GH_PR_CREATE = /\bgh\s+pr\s+create\b/;
const PULL_REQUEST_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g;

const textOf = (item: TurnItemText): string =>
  [item.title ?? "", item.text ?? "", JSON.stringify(item.data ?? null)].join("\n");

/**
 * The pull request URLs a turn mentions, when one of its commands ran `gh pr create`
 * (docs/adr/0007-landing.md, "Pull requests opened outside Mend"); empty when none did. The URL
 * is read from the whole turn because not every harness records a command's output: Claude's
 * agent says the URL in its own message. Whether a URL is the change's pull request is for the
 * look to decide, by the repository and when `gh` says it was opened.
 */
export const pullRequestUrlsOpenedIn = (
  items: ReadonlyArray<TurnItemText>,
): ReadonlyArray<string> => {
  const ran = items.some(
    (item) =>
      (item.kind === "command-execution" || item.kind === "tool-call") &&
      GH_PR_CREATE.test(textOf(item)),
  );
  if (!ran) return [];
  const urls = new Set<string>();
  for (const item of items) {
    for (const match of textOf(item).matchAll(PULL_REQUEST_URL)) urls.add(match[0]);
  }
  return [...urls];
};

/** The numbers of the URLs that name a pull request of `repository`, newest first. */
export const pullRequestNumbersIn = (
  repository: GitHubRepository,
  urls: ReadonlyArray<string>,
): ReadonlyArray<number> => {
  const prefix = `https://github.com/${repository.slug}/pull/`.toLowerCase();
  const numbers = new Set<number>();
  for (const url of urls) {
    if (!url.toLowerCase().startsWith(prefix)) continue;
    const number = Number(url.slice(prefix.length));
    if (Number.isSafeInteger(number) && number > 0) numbers.add(number);
  }
  return [...numbers].toSorted((left, right) => right - left);
};

const nonEmptyLines = (text: string): ReadonlyArray<string> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** A failed `gh` call in its own words: its stderr, else its stdout, else the exit code. */
export const ghWords = (result: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}): string => {
  const stderr = nonEmptyLines(result.stderr);
  if (stderr.length > 0) return stderr.slice(-4).join(" · ");
  const stdout = nonEmptyLines(result.stdout);
  if (stdout.length > 0) return stdout.slice(-4).join(" · ");
  return `gh exited ${result.exitCode}`;
};

/** Append one bounded binary chunk; argument chunks remain below Linux's per-argument limit. */
export const appendBinaryFileArgv = (file: string, content: Uint8Array): ReadonlyArray<string> => {
  const encoded = Buffer.from(content).toString("base64");
  const chunks: Array<string> = [];
  for (let offset = 0; offset < encoded.length; offset += CHUNK)
    chunks.push(encoded.slice(offset, offset + CHUNK));
  return [
    "sh",
    "-c",
    'umask 077; file="$1"; shift; for chunk; do printf %s "$chunk"; done | base64 -d >> "$file"',
    "sh",
    file,
    ...chunks,
  ];
};
