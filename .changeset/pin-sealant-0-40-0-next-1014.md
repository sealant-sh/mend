---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1014, with the sealantd 0.21.0-next.241 workspace runtime and
its 0.21.0-next.242 client. It carries sealant's Effect rework: idle Boat controls are released,
secrets and streams survive an interrupted request, and every queue, child process and sweeper the
API and workers start is released when they stop.
