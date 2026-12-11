---
title: Environment variables and secrets
description:
  Load project configuration, write-only secrets, and cluster bindings into future Mend workspaces.
sidebar:
  order: 4
---

Mend stores project environment input in two lanes. Both become environment variables in future
workspace processes, but they have different storage and read behavior.

| Lane          | Storage                            | Read behavior                            | Use for                                                  |
| ------------- | ---------------------------------- | ---------------------------------------- | -------------------------------------------------------- |
| Configuration | Plaintext                          | Names and values can be read back        | Ports, modes, feature switches, public URLs              |
| Secrets       | Encrypted with a machine-local key | Names are visible; values are write-only | Passwords, tokens, private keys, credential-bearing URLs |

A secret can also be [Brokered](#direct-and-brokered-secrets): the workspace gets a placeholder, and
the value goes only into one header of HTTPS requests to the hosts you name.

On a Kubernetes install a third source exists, [cluster bindings](#cluster-bindings): names of
cluster Secrets and ConfigMaps whose contents Mend never stores at all.

Changes apply from the next workspace launch. Running agents, shells, and Services keep the values
their workspace started with.

Anyone who can see the project can read its names. Only the people who manage it, its creator and
the organization's owners, can add, change, or remove entries, from the web app or the CLI.
Organization defaults do not include environment variables; each project holds its own.

## Load a `.env` file

From an adopted project:

```sh
mend env load
```

The default file is `.env`. Pass another path when needed:

```sh
mend env load .env.development
```

Use `--project` when the current directory does not identify the target project:

```sh
mend env load .env.development --project api
```

Mend parses the file, upserts accepted names, and reports malformed or rejected lines. Existing
entries with the same name are replaced.

## Secret routing

During import, names containing common secret markers such as `TOKEN`, `SECRET`, `PASSWORD`,
`PASSWD`, `CREDENTIAL`, or `APIKEY` go to Secrets. Names ending in `_KEY`, and the exact name `KEY`,
also go to Secrets.

Send the whole file to Secrets:

```sh
mend env load .env --secret
```

Send named values to Secrets while leaving the rest to automatic routing:

```sh
mend env load .env --secret DATABASE_URL,SENTRY_DSN
```

This is useful for URLs that embed a password but do not look secret from their name.

## Inspect stored names

```sh
mend env show
```

The command prints configuration names, secret names, and any cluster bindings, with a revision per
lane. It labels configuration as plaintext and never prints secret values. Cluster bindings show as
`secret/<name>` or `configmap/<name>` because the object names are all Mend knows.

## Edit in the web app

Open the project's **Variables and secrets** settings page. Its **Environment variables** section
holds the configuration lane and its **Secrets** section the secrets; both support add, rename,
replace, and remove, and **Import .env file…** loads a file. Secret rows only show whether a value
is set. Members who do not manage the project read the page under a line that names who can change
it.

Renaming a secret without entering another value preserves the stored value. Replacing it writes a
new encrypted value.

## Direct and Brokered secrets

Each secret is either Direct or Brokered. You choose when you add it, under **Delivery** in the
**Add secret** dialog, and change it later from the secret's **Delivery…** action.

| Delivery | What the workspace gets                           | Who can read the value                             |
| -------- | ------------------------------------------------- | -------------------------------------------------- |
| Direct   | The value, as an environment variable             | The agent and any program in the workspace         |
| Brokered | A placeholder, `mend_sec_` and 24 more characters | Nobody in the workspace: the value never enters it |

A Brokered secret's variable holds the placeholder. When a program in the workspace sends an HTTPS
request to one of the secret's hosts with the placeholder in the secret's header, the workspace's
egress proxy swaps the placeholder for the real value on the way out. A program uses the variable as
it would use the value:

```sh
curl -H "Authorization: Bearer $VERCEL_TOKEN" https://api.vercel.com/v2/user
```

The proxy leaves the placeholder as it is in any other header, and on a request to any other host.

A Brokered secret names:

- **Header**: the one header the value goes into, such as `Authorization`.
- **Hosts**: the exact host names the value may go to, such as `api.vercel.com`. No wildcards and no
  IP addresses.
- **Methods (optional)**: uppercase HTTP methods, such as `GET POST`. Left empty, any method.
- **Path prefixes (optional)**: each starts with `/` and holds no query, such as `/v1/`. Left empty,
  any path.

The secret's row reads `Brokered to api.vercel.com`. Sessions that start after you save get the
secret the new way. Running sessions keep how they got it until they stop.

Whoever manages the project can make a secret Brokered. Turning a Brokered secret back to Direct, or
changing its header, hosts, methods or path prefixes, takes an Organization Owner: the dialog says
**Only an owner can save this.**

### The project's policy must allow them

A Brokered secret reaches workspaces only when the project's
[Access policy](/organizations/access-policies/) allows Brokered secrets. Standard does not. When a
project has a Brokered secret and its policy doesn't allow them, the page warns **Sessions won't
start.**, and no session in the project starts until one side changes:

```text
api's Access policy (Standard) doesn't let Brokered secrets reach its workspaces, so no session in api starts while a secret here is Brokered. An owner can assign a policy that allows them on the Workspace page.
```

A launch never falls back to putting a Brokered secret's value in the environment. A policy that
allows Brokered secrets is elevated, so only an Organization Owner can assign it. An Organization
Owner can also [revoke a secret](/organizations/access-policies/#revoke-access) from every running
workspace at once.

## Cluster bindings

On a Kubernetes install a project can bind cluster objects: each binding names a Kubernetes Secret
or ConfigMap in the platform's workspaces namespace whose keys become workspace environment. Mend
stores the binding itself, a kind plus an object name, and never the keys or values inside the
object. The Sealant worker resolves the object at each fresh workspace launch, so rotating a Secret
with `kubectl` applies from the next launch without touching Mend, and no value ever crosses Mend's
database.

The boundaries:

- Only objects the operator labeled for workspace environment resolve.
- Object names follow Kubernetes DNS-1123 subdomain grammar, and a project holds at most 16
  bindings.
- A project can also name a workspace service account, the Pod identity its workspaces run as. The
  operator allowlists which accounts may be requested.
- On a local-runner install, bindings do not resolve. A declared binding blocks launches there
  rather than shipping an incomplete environment; remove the bindings to launch on that install.

`mend env show` lists bindings and the service account alongside configuration and secret names. Add
and remove bindings and set the service account in the **Cluster bindings** section of the same
page, or from the terminal:

```sh
mend env cluster add secret app-env
mend env cluster add configmap app-config
mend env cluster remove secret/app-env
mend env cluster sa workspace-runner
mend env cluster sa --clear
```

Each command takes `--project` like `mend env load`. At each fresh workspace launch Mend forwards
the declared bindings to the platform verbatim; the worker resolves the objects server-side and
their keys become workspace environment. An install that cannot resolve them refuses the launch with
a failure naming every binding; remove the bindings in project setup to launch there.

## Set by Mend

Every workspace also starts with a few variables of Mend's own, for every process in it, each
person's processes in a [per-person workspace](/operate/per-person-workspaces/) included:

| Variable                                                                            | Why                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PAGER=cat`                                                                         | The workspace images carry no `less`, so `git log` in a terminal would fail with `unable to execute pager 'less'`                                                                          |
| `DISABLE_AUTOUPDATER=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`, `PI_SKIP_VERSION_CHECK=1` | The image owns each harness; an update inside a running workspace can break it for every later launch                                                                                      |
| `MEND_ORIGIN`                                                                       | The server's `APP_URL`, the address people open Mend at. The workspace note tells the agent to link people there when they need to do something in Mend itself, such as adopting a project |

A project variable with the name of `PAGER` or an updater switch wins over Mend's, and so does what
a shell profile exports. The one exception is Claude Code's updater, which Mend turns off again when
it starts `claude`. `GIT_PAGER` is left unset on purpose: git reads it before `core.pager`, so it
would override the pager you name in your own git config. A project can't set `MEND_ORIGIN`: names
beginning with `MEND_` are reserved.

A workspace keeps the `MEND_ORIGIN` it launched with. After you change `APP_URL`, a running
workspace sees the new address from its next launch or resume.

## Reserved names

Mend rejects names that belong to the platform or can change process startup. Examples include:

- `PATH`, shell startup variables, and runtime injection variables such as `NODE_OPTIONS`;
- Git and SSH controls such as `GIT_SSH_COMMAND`, `GIT_CONFIG_GLOBAL`, and `SSH_AUTH_SOCK`, which
  the platform reserves. Mend wires the workspace [Git transport](/guides/git-access/) through
  system Git config (`core.sshCommand`) instead;
- `GITHUB_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`, which come from connected accounts;
- names beginning with `MEND_` or `SEALANT_`.

Secrets also refuse the names of provider logins, in any case: `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN` are Claude logins, and `OPENAI_API_KEY` and
`CODEX_API_KEY` are Codex logins. Connect those in Settings → Agent logins and Git, so that a
project secret never decides which login a session spends. `mend env load` and the web app's
**Import .env file…** refuse each of these entries and load the rest of the file.

A secret stored under one of these names before Mend refused them is kept as it was. Its row in the
web app and in `mend env show` says so. You can rename it or remove it, but not give it a new value.

Use [provider accounts](/guides/provider-accounts/) for Claude, Codex, and GitHub credentials rather
than copying those credentials into project secrets.

## Security boundary

Secret values are encrypted at rest with a machine-local key. The API never returns them. At a fresh
launch, Mend decrypts the current set once and passes it through Sealant's transient secret channel.

Losing the machine key makes stored values unrecoverable. Re-enter them rather than expecting Mend
to reveal or export them.
