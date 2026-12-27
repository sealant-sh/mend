---
"@sealant/mend": minor
---

In a project of several repositories, Land… lands every repository of the worktree that has a
change, each as its own branch and pull request. One dialog lists them with their branches, what
each changed and one title for all, which a repository can override. If one push is refused the
others still land: the dialog and the conversation say which landed, and Land… again offers only
what didn't. Each pull request names the others, and Mend adds one that opens later without touching
what people wrote. When the worktree is for a Linear issue, the first pull request says "Fixes" and
the others "Part of", and you can change that for each repository. `mend land`, automatic landing
and Slack follow the same rules.

A session's icon now shows a merge conflict in its pull request, and with several pull requests it
reads them together: conflict, else open, else merged once all are. Its tab lists them when you rest
the pointer on it. Projects with one repository land as before.
