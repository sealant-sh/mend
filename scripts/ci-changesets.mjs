import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

// A changeset the release tool cannot use merges green, then fails the Version workflow on every
// push to main until someone edits it (SLNT-1659, SLNT-1685). When a pull request changes
// .changeset/, this runs `changeset version` on a scratch copy of the checkout and requires two
// things: the command exits 0, and every changeset the pull request added or changed is gone
// afterwards. A changeset naming a private package beside @sealant/mend makes it exit 1 ("Mixed
// changesets ... are not allowed"); one naming only private packages bumps nothing and is left in
// place, so Version finds it pending on every push and asks for a pull request with no commits.
// Changesets already on the base are not this pull request's to answer for.

const root = fileURLToPath(new URL("../", import.meta.url));
const sha = /^[a-f0-9]{40,64}$/i;
const changeset = /^\.changeset\/(?!README\.md$)[^/]+\.md$/;

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// Every .changeset/ path the pull request touched, and the changesets among them it added or
// changed. A config change alone still runs the tool: it can make a pending changeset unusable.
export const changes = (cwd, base, head) => {
  const diff = (filter) =>
    git(cwd, [
      "diff",
      "--no-ext-diff",
      "--no-renames",
      "--name-only",
      "-z",
      ...filter,
      `${base}...${head}`,
      "--",
      ".changeset/",
    ])
      .split("\0")
      .filter(Boolean);
  return {
    touched: diff([]),
    changesets: diff(["--diff-filter=AM"]).filter((path) => changeset.test(path)),
  };
};

// The tool's message without its colours (it colours them on a GitHub runner), its line prefix, or
// the stack trace it prints after the message.
const toolError = (output) =>
  stripVTControlCharacters(output)
    .split("\n")
    .map((line) => line.replace(/^🦋\s+error\s?/u, "").replace(/^Error: /, ""))
    .filter((line) => line.trim() !== "" && !/^\s+at /.test(line))
    .join("\n")
    .trim();

// Runs the tool on a copy of HEAD's tree, so the checkout the job's other steps read is untouched.
// The copy borrows this repository's node_modules: the CLI and the changelog module the config
// names resolve from there.
export const check = (cwd, changesets) => {
  const scratch = mkdtempSync(join(tmpdir(), "mend-changesets-"));
  try {
    const tree = join(scratch, "tree");
    mkdirSync(tree);
    git(cwd, ["archive", "--format=tar", "-o", join(scratch, "tree.tar"), "HEAD"]);
    execFileSync("tar", ["-xf", join(scratch, "tree.tar"), "-C", tree]);
    symlinkSync(join(root, "node_modules"), join(tree, "node_modules"), "dir");
    const run = spawnSync(
      process.execPath,
      [join(root, "node_modules/@changesets/cli/bin.js"), "version"],
      { cwd: tree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    if (run.error) throw run.error;
    if (run.status !== 0) {
      const message = toolError(`${run.stderr}\n${run.stdout}`);
      const ours = changesets.length === 0 ? "none" : changesets.join(", ");
      return [
        {
          file: undefined,
          reason: `changeset version refused the pending changesets (exit ${run.status}):\n${message}\nChangesets this pull request added or changed: ${ours}`,
        },
      ];
    }
    return changesets
      .filter((file) => existsSync(join(tree, file)))
      .map((file) => ({
        file,
        reason:
          "changeset version bumped nothing for it and left it in place: it names only packages " +
          "the release does not version (private ones, or ones .changeset/config.json ignores). " +
          "Version would find it pending on every push to main. Name @sealant/mend, or delete it.",
      }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const annotate = ({ file, reason }) => {
  const text = reason.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  return file === undefined
    ? `::error title=Changeset::${text}`
    : `::error file=${file},title=Changeset::${text}`;
};

const main = () => {
  const args = process.argv.slice(2);
  if (args.length !== 2 || !args.every((id) => sha.test(id))) {
    console.error("usage: node scripts/ci-changesets.mjs <base-sha> <head-sha>");
    process.exit(2);
  }
  const cwd = process.cwd();
  const { touched, changesets } = changes(cwd, args[0], args[1]);
  if (touched.length === 0) {
    console.log("No .changeset/ path changed; nothing to check.");
    return;
  }
  const problems = check(cwd, changesets);
  if (problems.length === 0) {
    console.log(
      changesets.length === 0
        ? "changeset version exited 0; this pull request added or changed no changeset."
        : `changeset version exited 0 and consumed ${changesets.join(", ")}.`,
    );
    return;
  }
  for (const problem of problems) {
    console.error(`${problem.file ?? ".changeset/"}: ${problem.reason}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(annotate(problem));
  }
  process.exitCode = 1;
};

if (import.meta.main) main();
