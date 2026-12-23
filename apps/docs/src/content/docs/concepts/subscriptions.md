---
title: Managing subscriptions
description:
  How Mend connects, stores, refreshes, and delivers your Claude, ChatGPT, and Google subscriptions
  across workspaces.
sidebar:
  order: 4
---

Mend runs official coding-agent CLIs inside your workspaces using the subscriptions or API keys you
already hold. You connect each provider once on your self-hosted Mend server, and Mend handles
encryption, refresh coordination, and delivery across sessions without disturbing the logins on your
own computer.

## Per-provider summary

Every subscription is connected through the provider's own CLI and browser or device-code sign-in
flow. Mend never calls provider OAuth endpoints directly and never mints or refreshes tokens itself.

| Provider    | Connect command            | What Mend stores                                              | How it stays valid                                                                      | What a workspace gets                                                   |
| ----------- | -------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Claude      | `mend connect claude`      | Long-lived token from `claude setup-token` (valid for 1 year) | Never refreshed; reconnect when it expires                                              | `CLAUDE_CODE_OAUTH_TOKEN`                                               |
| Codex       | `mend connect codex`       | Codex `auth.json` from `codex login --device-auth`            | Refreshed on a schedule by your server through the Codex CLI                            | `~/.codex/auth.json` with a placeholder refresh token                   |
| Antigravity | `mend connect antigravity` | Google login from `agy`                                       | Refreshed on demand while an active workspace or held home uses it, within 5m of expiry | `antigravity-oauth-token` with no refresh token                         |
| opencode    | `mend connect opencode`    | Only the `openai` entry from `opencode auth login`            | Refreshed on a schedule by your server, separate from Codex                             | `~/.local/share/opencode/auth.json` `openai` entry, placeholder refresh |
| pi          | `mend connect pi`          | Only the `openai-codex` entry from `pi auth login`            | Refreshed on a schedule by your server, separate from Codex                             | `~/.pi/agent/auth.json` `openai-codex` entry, placeholder refresh       |

## Separate logins from your computer

When you run `mend connect <provider>`, the CLI starts the provider's own sign-in in a temporary
directory under `~/.config/mend`, uploads the resulting credential to your Mend server, and deletes
the temporary directory immediately.

- Your computer keeps no copy of the server's login.
- The logins your local Claude Code, Codex, Antigravity, opencode, or pi installations use are left
  untouched.
- For opencode and pi, only the ChatGPT entry travels to your server. Any other provider logins in
  your local `auth.json` stay on your computer.

You can pass `--use-my-login` to upload the credential already on your computer instead. For Codex,
Antigravity, opencode, and pi, that shares one rotating grant between your computer and your Mend
server, so whichever refreshes second is signed out. The default fresh sign-in avoids that
collision.

## Storage and encryption

Connected logins belong to your Mend account and are encrypted at rest in your server's database
using AES-256-GCM.

- Nobody else on the server can view your credentials, read their values, or pick them for another
  person's session.
- `mend accounts` and **Settings → Agent logins and Git** show account metadata and status, never
  token values.
- You can store an Anthropic API key for Claude or an OpenAI API key for Codex beside a
  subscription, with one explicit default per provider. Mend never switches automatically between a
  subscription and an API key. See
  [Connect an API key](/guides/provider-accounts/#connect-an-api-key).

## One refresher per login

Concurrent sessions across multiple containers or virtual machines cannot safely refresh the same
rotating OAuth token. Mend avoids refresh collisions by keeping every refresh token in one place,
your server's encrypted database, and giving workspaces copies that cannot refresh.

- **Claude.** `claude setup-token` produces a one-year token that does not rotate, so no refresher
  runs for Claude.
- **Codex, opencode, and pi.** Your server refreshes each grant independently before its access
  token expires and pushes the updated access token to every running workspace that uses it.
  Workspaces hold a placeholder refresh token that the provider does not accept, so a workspace
  never rotates the grant.
- **Antigravity.** Your server refreshes an Antigravity login only when it is needed: before
  launching a workspace or placing a home, and while an active workspace or held home is using that
  login (within five minutes of its one-hour access token expiry). Idle Antigravity logins are not
  refreshed in the background. Workspaces hold a copy with no refresh token.

When a refresh completes, your server writes the updated copy into each running workspace on that
login so active sessions continue without restarting.

## Independent opencode and pi logins

opencode and pi each have their own connected account in Mend (`mend connect opencode` and
`mend connect pi`), kept completely separate from your Codex login.

- Connecting, refreshing, or disconnecting one never affects the others.
- Neither tool borrows your Codex login if its own login is missing.
- Both tools start even without a connected ChatGPT login, so you can use an API key or sign in
  directly inside the session.
- When a connected opencode or pi login is written into a workspace, Mend updates only the tool's
  ChatGPT entry (`openai` or `openai-codex`) and leaves any other entries in `auth.json` alone.

## Per-person workspaces and session boundaries

In the default [per-person workspace](/operate/per-person-workspaces/), Mend creates a Linux user
and home directory for each person who runs a session or sends a steered turn there.

- Your processes run under your Linux user on your own connected logins.
- Under shared control, each turn runs on the login of the person who sent it.
- Mend's own reads of a change (such as a change tour or suggested fixes) run on the login of the
  person who asked for them.
- Everyone inside a workspace has passwordless `sudo`, so a per-person workspace separates logins by
  owner without acting as a security boundary between teammates in the same workspace. See
  [What sudo means here](/operate/per-person-workspaces/#what-sudo-means-here).

By default, Claude, Codex, and Antigravity sessions also receive your other connected agent logins
so an agent can invoke another CLI as you. To give each session only its own agent's login, run
`mend agent-logins selected` or turn on **Selected agent's login only** in **Settings → Agent logins
and Git**.

When a workspace stops, Mend saves agent conversation state with the worktree so resumed sessions
keep their history, and strips every login, token, and secret file before saving. See
[What a session never saves](/concepts/provider-logins/#what-a-session-never-saves) for the full
path list.

## Expiry, reconnection, and removal

A subscription login stops working when it expires (after one year for a Claude setup token) or when
you revoke the session at the provider.

- `mend accounts`, `mend doctor`, and **Settings → Agent logins and Git** mark the account as
  needing reconnection with the error returned by the provider.
- New sessions that require that provider are refused before a workspace starts.
- Run `mend connect <provider>` again to replace it with a fresh login.

To disconnect an account from Mend, run `mend connect <provider> --remove` or choose **Disconnect**
in **Settings → Agent logins and Git**. Removing an account deletes it from your server, stops all
refreshes, and stops Mend from delivering it to new workspaces. For pi, `mend connect pi --remove`
disconnects only the ChatGPT login and keeps any saved [pi profile](/guides/pi/) intact; removing
the profile uses `mend connect pi --profile --remove`.

## See also

- [Connect provider accounts](/guides/provider-accounts/) for CLI commands, API keys, and custom
  endpoints.
- [How Mend handles your logins](/concepts/provider-logins/) for the full list of paths excluded
  from saved workspace state.
- [Per-person workspaces](/operate/per-person-workspaces/) for how workspaces separate user homes.
