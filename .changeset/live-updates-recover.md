---
"@sealant/mend": patch
---

Live updates in the web app, the phone app and the t3code gateway now recover on their own:

- A conversation that stops streaming in the web app, for example while Mend restarts, is followed
  again after a short wait, and at once when you come back to the tab or the network returns. It
  picks up from where it stopped, so nothing the agent said meanwhile is missed. Before, it stayed
  stopped until the page was reloaded.
- On the phone, a stream that stops is followed again after a short wait, and at once when the app
  returns to the foreground. After more than a few seconds away it reconnects straight away rather
  than waiting a minute for a dead connection to time out.
- On the phone, a page or proof published into a conversation while its agent's words were streaming
  no longer goes missing.
- The web app now refreshes paired devices and access keys after a reconnect, and a session's
  details when its owner turns shared control off. The phone and the gateway now refresh a
  conversation's waiting line when it changes.
- After a reconnect or an event, a list that was already being read when the change arrived is read
  once more, so it no longer stays on what it held before the change.
- The t3code gateway follows a live conversation again after its stream ends for any reason, reads a
  project or conversation again when Mend did not answer the first time, and keeps an MCP app's
  capture on screen while Mend is briefly unavailable rather than clearing it.
