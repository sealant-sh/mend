---
"@sealant/mend": patch
---

Opening a T3 Code remote with many imported conversations could exhaust Mend's request limit before
the first thread opened. Mend now sends the sidebar a summary and reads the selected conversation
when you open it or send a message. Replies and tool output keep their original order, so the last
reply appears as the final answer.
