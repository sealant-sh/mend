import { WORKSPACE_REPO, type WorktreeCheckout } from "@mend/domain/workbench";

import { shellQuote } from "./workspace-files.ts";
import { WORKSPACE_NOTE_PROGRAM, workspaceNoteBlock } from "./workspace-note.ts";

/** The file every agent reads in its working directory, and the name Claude Code reads it by. */
const NOTE_FILE = `${WORKSPACE_REPO}/AGENTS.md`;
const NOTE_LINK = `${WORKSPACE_REPO}/CLAUDE.md`;

/**
 * What an agent starting in a worktree of several repositories is told: that the folder is no
 * repository, what is in it, and that each repository keeps its own branch and commits. It is the
 * project's context (docs/adr/0032), so it sits in the folder and in none of the repositories.
 */
export const worktreeNote = (project: string, checkouts: ReadonlyArray<WorktreeCheckout>): string =>
  `# ${project}\n\n` +
  `This folder holds ${checkouts.length === 1 ? `the repository of ${project}` : `the ${checkouts.length} repositories of ${project}, side by side`}. ` +
  `The folder itself is not a Git repository: run git inside the repository you are changing.\n\n` +
  checkouts
    .map(
      ({ worktree, repository }) =>
        `- \`${repository.name}/\` · branch \`${worktree.branch}\` · from \`${worktree.baseRef ?? worktree.baseSha}\``,
    )
    .join("\n") +
  `\n\n` +
  `Each repository has its own branch, commits and pull request. When a change spans several, ` +
  `commit in each. Read a repository's own \`AGENTS.md\` or \`CLAUDE.md\` before you change it. ` +
  `Files you write in this folder, outside the repositories, are saved with the worktree and are ` +
  `part of no repository.\n`;

/**
 * Writes the note as Mend's block, so what a person or an agent adds to the file around it stays,
 * and links `CLAUDE.md` to it unless one is there.
 */
export const worktreeNoteExec = (body: string): ReadonlyArray<string> => [
  "sh",
  "-c",
  `node -e ${shellQuote(WORKSPACE_NOTE_PROGRAM)} "$1" ${NOTE_FILE} && ` +
    `{ [ -e ${NOTE_LINK} ] || [ -L ${NOTE_LINK} ] || ln -s AGENTS.md ${NOTE_LINK}; }`,
  "mend-worktree-note",
  workspaceNoteBlock(body),
];
