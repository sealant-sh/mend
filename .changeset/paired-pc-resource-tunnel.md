---
"@sealant/mend": minor
---

Sessions on a paired computer can now reach linked server project resources (such as databases) over
an encrypted tunnel, using the same resource names as server sessions. Servers without a configured
resource gateway now refuse paired-computer launches that depend on project resources instead of
starting without them.
