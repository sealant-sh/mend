---
"@sealant/mend": minor
---

pi and opencode each run on a ChatGPT login of their own instead of a copy of your Codex login.
`mend connect pi` and `mend connect opencode` run the tool's own device-code sign-in in a throwaway
directory and send only the ChatGPT entry of the `auth.json` it writes, so your own pi and opencode
logins stay as they are and Codex is never signed out by them. `--use-my-login`, `--from-stdin`,
`--remove` and `--json` work as for the other providers, and `mend accounts` and Settings → Agent
logins and Git list both. pi and opencode sessions still start without one, on an API key or a
sign-in inside the session.

Your pi setup now goes with `mend connect pi --profile`. `--dir` and `--dry-run` still mean the
profile, but `mend connect pi --remove` now disconnects pi's login: remove the profile with
`mend connect pi --profile --remove`.
