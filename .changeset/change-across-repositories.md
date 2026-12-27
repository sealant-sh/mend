---
"@sealant/mend": minor
---

In a project of several repositories, the web app's Change view reviews all of them together: the
files are grouped by repository, with each one's branch, base and counts, and a repository with
nothing changed is one line. Mend takes each checkpoint in every repository at once, so a range
between two checkpoints shows the same moments in all of them, and going back to a checkpoint puts
all of their files back. Your comments go to the agent in one message, each naming the file's path
in the workspace, such as `/workspace/repo/api/src/orders.ts`. Mend's description, tour, draft
comments and suggested fixes read the repositories together. The inbox and the Change tab count what
every repository changed. Projects with one repository keep the Change view they had.

Going back to the checkpoint where a change starts works again; it used to say Mend couldn't read
the checkpoint's files.
