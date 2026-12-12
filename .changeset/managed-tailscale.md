---
"@sealant/mend": minor
---

Run `mend server setup --tailscale` to give Mend and T3 Code their own private HTTPS addresses on
your tailnet. Docker runs Tailscale for each one, so the server needs no domain or host Tailscale
installation. Use `--no-t3-gateway` for Mend alone.
