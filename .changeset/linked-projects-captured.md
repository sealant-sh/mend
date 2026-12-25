---
"@sealant/mend": minor
---

On a server with captured workspaces, a project's linked projects (Settings → the project → General
→ Linked projects) now reach its sessions. When a session starts, Mend adds each linked project to
it at `/workspace/repos/<name>` on a branch of the session's own, the same way `mend repo add` does,
and the session lists it under Repositories. Before, links did nothing on such a server. The Linked
projects section says what happens there and no longer asks for a worktree.
