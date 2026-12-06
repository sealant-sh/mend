---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1016. A cancelled MicroVM launch now aborts its in-flight
requests, inference scratch directories are removed however a call ends, and each background job
releases what it opened as soon as that job finishes.
