---
"@sealant/mend": patch
---

A Mend server that sends traces now shows more of a session's launch and end in them: waiting for
`install.sh`, laying in dotfiles, Codex conversations and agent memory, relinking repositories,
adding a repository, saving the agent's own state when it ends, and accepting an organization
invitation. When one of the server's background checks on a workspace hits an unexpected error, it
now leaves a warning in the server log instead of carrying on without a word. Nothing else a person
sees changes.
