---
"@sealant/mend": patch
---

In T3 Code, a turn Claude or Codex starts on its own, such as after a background agent finishes,
now shows as a notification row with Claude's summary instead of a user message reading "Claude
started a turn on its own". Sub-agent cards now match T3 Code's own:

- they show the Claude logo;
- while an agent runs, the card says what it is doing;
- once it finishes, the card shows its answer;
- calls an agent left open settle when it ends.
