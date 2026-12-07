---
"@sealant/mend": minor
---

`mend acp --approvals <ask|bypass>` lets the tool's own permission setting decide Ask before acting
for every turn. With it, the tool is not offered a separate Ask before acting option, and a reopened
session follows the flag rather than what its last turn ran with. bb's Mend plugin starts
`--approvals ask` under Accept Edits and `--approvals bypass` under Full Access. Without the flag,
nothing changes.
