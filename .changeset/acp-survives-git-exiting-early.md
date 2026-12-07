---
"@sealant/mend": patch
---

`mend acp` no longer exits when git stops before reading its input, for example when the live copy's
ignore check fails. Before, the broken pipe became an uncaught exception that ended `mend acp` and
the tool's chat with it. Now the ignore check fails with git's own words, and the live copy leaves
those files alone as it already does when the check fails. An ACP handoff whose copy process exits
early now reports its exit code instead of taking `mend acp` down.
