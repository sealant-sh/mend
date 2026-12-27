---
title: Access policies
description:
  Decide what an organization's workspaces may reach and what Mend may do for them, give each
  project a copy of a policy, and take access back from running workspaces at once.
sidebar:
  order: 3
---

An Access policy is a set of rules for what a workspace may reach and what Mend may do for it. The
organization keeps its policies in **Settings → Access policies**. Each project holds its own copy
of one, and each worktree keeps the rules it started with.

Every organization has **Standard**, which is built into Mend and can't be edited or removed. Every
project starts with a copy of it. Organization Owners add policies of their own, and every member
can read them.

## What a policy holds

| Rule                     | What it decides                                                                                                                      | Standard       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| **Network**              | Standard reaches the public internet. Restricted egress reaches only the hosts the policy lists, plus what each session needs to run | Standard       |
| **Allowed hosts**        | Hosts a workspace may reach, one per line, such as `api.example.com` or `api.example.com:443,8443`. No wildcards                     | None           |
| **Private destinations** | Private addresses a workspace may reach, within what the server allows                                                               | None           |
| **Git**                  | How far Mend's Git signer goes: Fetch and push, Fetch only, or Off                                                                   | Fetch and push |
| **Executor tools**       | Whether agents may call the organization's [Executor](/guides/executor/) tools                                                       | Allowed        |
| **Brokered secrets**     | Whether the project's [Brokered secrets](/guides/environment-variables/#direct-and-brokered-secrets) reach its workspaces            | Not allowed    |
| **VM of its own**        | Whether every workspace must run in a virtual machine of its own                                                                     | Not required   |

Under either network mode, private networks, cloud metadata and the server's own addresses stay
blocked unless the policy lists them as private destinations.

### Restricted egress

A worktree under Restricted egress reaches the hosts its policy lists, and also what its session
needs to run, without the policy listing it:

- the agent's model provider, such as Claude Code's or Codex's API hosts, for a session that runs
  that agent;
- Doppler, when the person starting the session has a Doppler config for the project;
- the hosts of the enabled [MCP servers](/guides/mcp-servers/) of the person starting the session;
- the hosts of the servers their organization connected: Linear, Jira and
  [Sentry](/integrations/sentry/).

The **Allowed under Restricted egress** section of the page lists these hosts. Under Standard, a
host listed in the policy gets its other ports allowed, since every public host is reachable
already.

### Git

| Setting        | What Mend does                                            |
| -------------- | --------------------------------------------------------- |
| Fetch and push | Signs fetches, and pushes to the project's own repository |
| Fetch only     | Signs fetches, never a push                               |
| Off            | Signs no Git request from the workspace                   |

### Private destinations

A policy can open private addresses only inside what the server's operator allows with
`MEND_OPERATOR_ALLOWED_PRIVATE_EGRESS` (see [Server environment](/reference/server-environment/)).
The page's **Private destinations** section lists that ceiling. When it is empty, no policy can open
a private destination, and the field is turned off.

### VM of its own

With **VM of its own** on, a workspace must run in a virtual machine of its own: on
[this server's KVM](/operate/host-vm/) or on [Boat](/operate/boat/). A launch on Docker, whose
containers share the server's kernel, is refused, and so is one on a
[paired computer's](/operate/local-compute/) Docker. Mend never runs a session with less than its
policy asks for.

## Elevated policies

A policy is elevated when it lets Brokered secrets reach workspaces or opens private destinations.
The page marks it **Elevated**. Only an Organization Owner can assign an elevated policy to a
project, and the Audit log records each assignment.

## Add, edit or remove a policy

Organization Owners choose **New policy…**, then **Add policy**. A new policy starts from Standard's
rules, and no project uses it until someone assigns it. **Edit…** and **Save policy** make a new
revision. Projects keep the copy they took until someone updates it.

**Remove…** stops anyone assigning the policy again. Projects that took a copy keep it, their
worktrees keep the rules they started with, and revocations that name it stay in force.

## Give a project a policy

A project's owner or creator opens the project's **Settings → Workspace**. Its **Access policy**
section says which policy the project holds a copy of, and at which revision. **Change policy…**
assigns another. Assigning copies the policy's rules into the project:

- New worktrees start with the copy.
- Worktrees that exist keep the rules they started with until someone applies the update on each, so
  nothing running gets wider access by itself.
- An elevated policy needs an Organization Owner, and the section says so before anyone tries.

When the organization's policy has a newer revision than the project's copy, the section offers
**Update from template**. Editing the organization's policy never changes a project by itself.

## Apply an updated policy to a worktree

Each worktree pins the rules it started with, and every session in it shares them. Mend's Git signer
and Executor tools read the pinned rules.

When the project's policy changes after a worktree pinned its rules, the session's **Details** say
so under **Access policy** and offer **Apply updated policy**. Applying re-pins the worktree and
tells each running workspace. Details then list what each running workspace answered: Enforced,
Applying, Takes it at its next start, or Failed. When the worktree's runtime cannot hold to the new
rules, such as a Docker worktree under a policy that needs a VM of its own, Mend refuses and the
worktree keeps the rules it had.

## Revoke access

A revocation takes access back from running workspaces at once, and stays in force. It wins over
every worktree's pinned policy, and over any policy applied later. There is no undo.

Organization Owners choose **Revoke access…** and pick:

- **Worktrees**: every worktree, or the worktrees on one policy.
- **What to revoke**:
  - **A host**: the host leaves every allowed list and every Brokered secret's hosts.
  - **A secret**: one project secret reaches no workspace, Brokered or Direct.
  - **Everything**: every listed host, private destination and Brokered secret, and the hosts
    sessions reach under Restricted egress without listing them.

Mend stores the revocation first, then tells every running workspace it reaches. **Revoked** then
lists what each one answered. A workspace that is not running takes it when it next starts. The
**Revocations** section lists each one, with who revoked it and when. A session's **Details** show
the revocations that apply to its worktree.

## Related

- [Direct and Brokered secrets](/guides/environment-variables/#direct-and-brokered-secrets)
- [Run each workspace in a VM](/operate/host-vm/)
- [Product language: Access policies and runtimes](/reference/product-language/#access-policies-and-runtimes)
