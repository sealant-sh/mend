# Mend for pi

A [pi](https://pi.dev) extension that puts Mend in pi's model list. Pick a Mend model and type: a
Mend session's agent does the work in its workspace, and its replies, reasoning, edits and commands
show in pi's own boxes. pi's own model never thinks and pi's own tools never run while a Mend model
is selected: pi is the window onto the session (ADR 0029, "pi").

The extension holds no Mend login. It starts `mend acp --client pi` (the same adapter bb, Paseo and
Zed use) and speaks the Agent Client Protocol to it; the `mend` CLI signs in with `mend login`.

## Install

You need pi 1.5.2 or later, and the `mend` CLI on pi's `PATH`, signed in. From a clone of this
repository:

```sh
pi install ./integrations/pi
```

or for one run: `pi -e ./integrations/pi`. The package is not published yet.

Using it is described in the docs:
[Mend in pi](../../apps/docs/src/content/docs/integrations/acp.md#mend-in-pi).

## How it works

| Part                | Does                                                                                                                                                                                                                                                                  |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`      | Registers the `mend` provider, the tools, `/mend` and the event handlers.                                                                                                                                                                                             |
| `src/session.ts`    | The `mend acp` child of one pi session: started when first needed, ended with the pi session (stdin closed, then SIGTERM, then SIGKILL). Resumes the stored ACP session.                                                                                              |
| `src/requests.ts`   | Tells pi's requests apart: the person's new message (from pi's `message_end`), a continuation of the running turn (results of its calls), or anything else, which never reaches Mend.                                                                                 |
| `src/stream.ts`     | One part of a Mend turn as one of pi's assistant messages. A part ends at the session's next tool calls; pi then asks for the next part of the same turn.                                                                                                             |
| `src/tools.ts`      | Mend's own `mend_bash`, `mend_edit`, `mend_write`, `mend_read` and `mend_tool`, drawn with pi's renderers, active only on a Mend model; each waits for the same call in the session and returns its result in the built-in's shape. pi's own tools are never touched. |
| `src/tool-calls.ts` | Which of pi's tools draws a session call, its arguments, and the result fields read from what Mend recorded.                                                                                                                                                          |
| `src/protocol.ts`   | The ACP messages `mend acp` sends, as schemas; every line is checked before it is read.                                                                                                                                                                               |
| `src/acp-client.ts` | The child's stdio: one JSON-RPC message per line, bounded; every string in it has URL credentials and Mend tokens taken out before anything reads it.                                                                                                                 |
| `src/launch.ts`     | How `mend` starts with no shell; on Windows, npm's `mend.cmd` runs as its own script under Node (not run on Windows yet).                                                                                                                                             |

Quitting pi never stops the Mend turn. pi aborts the running turn when it quits, and an abort says
nothing of why, so an abort alone never reaches Mend. Only the person's interrupt key (pi's
`app.interrupt`, Esc by default), seen in the same input dispatch as the abort, and `/mend stop`
send `session/cancel`. Either one while the session is still starting keeps the message from being
sent.

What the agent says, runs and writes is shown in pi and saved in pi's session file, as pi saves any
conversation, with a URL's user name and password and Mend's own tokens taken out first.

Settings (`/mend agent`, `/mend approvals`, `/mend copy`) and the last model list are kept in pi's
agent folder, `mend/settings.json`.

## Develop

```sh
pnpm --filter @sealant/pi-mend test
pnpm --filter @sealant/pi-mend typecheck
```

`test/fake-mend.mjs` stands in for the `mend` CLI and replays recorded turns; point a pi at it with
`PI_MEND_COMMAND=<path>` (run pi with its own `HOME` and `PI_CODING_AGENT_DIR` so your pi is not
touched). `.agents/skills/verify/scripts/pi-client.mjs` drives pi in RPC mode against a real Mend.
