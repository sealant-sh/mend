---
"@sealant/mend": minor
---

In a project of several repositories, every worktree has a checkout of each one, side by side in
`/workspace/repo/<repository>`, each on its own branch of the same name. The agent starts in the
folder that holds them and reads an `AGENTS.md` Mend writes there. A start branch applies to each
repository that has it. A repository added later joins a worktree when its next session starts. Each
repository keeps its own `.mend/mend.toml`: its Services are named `<repository>/<service>` and can
depend on another repository's. Commands without `--project` and `mend handoff` find the project
from a checkout of any of its repositories. The Change view and Land… still cover the first
repository.

A repository's install command is now set in Settings → a project → Repositories, and no longer on
the Workspace page.
