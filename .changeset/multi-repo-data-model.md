---
"@sealant/mend": patch
---

Mend's database can now hold several repositories per project, ahead of multi-repository projects.
The first start after an upgrade adds the new tables and fills them from the projects, worktrees,
sessions and checkpoints already there. Every project still has one repository, its files stay where
they are, and nothing else changes.
