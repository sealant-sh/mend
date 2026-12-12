---
"@sealant/mend": patch
---

On a Mac, starting or resuming a workspace could leave the agent reconnecting because Docker
assigned the workspace networks in a different order. Mend now bundles sealant 0.40.3-next.1048,
which gives the Mac link a fixed name so DNS and HTTPS keep working through the workspace proxy.
