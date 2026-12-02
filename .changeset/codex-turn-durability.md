---
"@sealant/mend": patch
---

Codex conversations no longer lose or stall turns when a sub-agent runs, Mend restarts, a
conversation changes hands or the database has a moment's trouble:

- A Codex sub-agent's messages, streamed text and tool calls no longer show up in the conversation's
  own turn. A sub-agent's approval or question, which nobody in Mend could answer, is declined at
  once, so the sub-agent carries on and reports back instead of waiting for good.
- After Mend restarts, a turn Codex starts on its own, such as a goal carrying on, is recorded with
  its messages and its end. Before, it was dropped.
- When another person's turn waits for a Codex that keeps failing to say whether its background
  terminals have finished, the turn now fails with words after a minute, as it does for a Codex that
  refuses to say. Before, it could wait for good.
- A turn that ends while the database is briefly unavailable is saved once the database answers
  again, for up to about a minute. Before, the Codex process ended and its turn was cancelled.
- Mend now recognises a database that restarted or could not be reached as a passing failure
  wherever it retries a write. Before, a failed query reached those retries in a wrapper they did
  not look inside, so a database restart ended a running agent's process instead of being waited
  out.
