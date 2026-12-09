---
"@sealant/mend": patch
---

An image pasted into a stopped session no longer waits for the session's workspace to start.

- **The paste answers once the restart has begun.** Mend keeps the image and answers with the path
  it will have, so a workspace that takes minutes to build no longer ends the paste in a transport
  error after five minutes.
- **The image reaches the agent before its message does.** Once the workspace is up, Mend places
  every kept image into it before the agent is sent anything, each image once.
- **A restart that fails loses nothing.** The message reads `Not sent. The session didn't start.` as
  before. Mend still keeps the image, and sending the message again restarts the session and places
  it.
