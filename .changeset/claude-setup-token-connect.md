---
"@sealant/mend": minor
---

`mend connect claude` now runs `claude setup-token`. You sign in to Claude in the browser, and Mend
sends the token Claude prints without showing it on screen. The token lasts a year and is never
refreshed, so it can't race the Claude login on your machine, which stays as it is. When you sign in
on another machine, paste the code the page shows and press Enter. `mend connect claude --json` does
the same and emits the sign-in link as its `authorize` event.
`claude setup-token | mend connect claude --from-stdin` sends only the token from what Claude
printed, and `--use-my-login` still sends this machine's own login.
