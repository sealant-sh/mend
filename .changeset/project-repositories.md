---
"@sealant/mend": minor
---

A project can own several Git repositories, and its sessions work in all of them. Add one from a Git
URL, or copy one from another project without fetching it, in Settings → a project → Repositories or
with `mend project repo add`. Each repository has its own default branch, Git access and install
command. `mend project repo list` shows them and `mend project repo remove` removes one, refused
while a worktree of it has a live session or an unlanded change; `--force` drops the changes you
started and names each.
