---
"@sealant/mend": patch
---

`mend pair` checks the T3 Code gateway from the machine where you run it and leaves out links that
fail. If you already serve the gateway over HTTPS, save its address with
`mend server setup --t3-gateway-url <origin>`.
