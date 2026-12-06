---
"@sealant/mend": patch
---

Work that fails or is cancelled now cleans up after itself and says why:

- An adoption that fails or is cut off while Mend records the project removes its clone from the
  store, unless the project was already recorded.
- A multipart capture upload whose completion fails or is cancelled is aborted, so the executor's
  retry starts from fresh URLs.
- A server whose `MEND_MODE` names no mode (a typo such as `workr`) stops at startup instead of
  running as `all`. Unset, it still runs as `all`.
- Background work in the server and the t3 gateway logs a failure it used to drop, and a shutdown is
  no longer read as a failed stop, revocation or reconnect.
