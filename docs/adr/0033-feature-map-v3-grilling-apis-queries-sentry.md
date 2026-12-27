# Feature map v3: an interview first, APIs and queries, and Sentry

Status: accepted 2026-12-27 (proposed 2026-12-26). Designs: Doop canvas "Mend" (`eOZgbKdtRc`), page
"Feature map v3 · Grilling, APIs, Queries & Sentry", index frame "0 · Feature map v3 · index". Read
against Mend `4f5ca1daf`. Builds on the Feature map as shipped in #2228 and #2231, the automatic
organization MCP servers of [ADR 0024](0024-a-persons-mcp-servers.md), and the one-home rule of
[ADR 0025](0025-one-home-per-setting.md).

## Context

Generate feature map starts one session with one long prompt (`discoveryPrompt` in
`packages/domain/src/workbench/feature-discovery.ts`). The agent reads the repository, Linear and
Jira, then writes the map through three Mend MCP tools: `feature_map_save`,
`feature_map_set_architecture` and `feature_map_finish`. Nobody is asked anything. Two things
follow:

- **The map is sliced the way the agent guesses.** Some teams think in product domains, some in apps
  and packages, some in layers, teams or customer journeys, and most in a mix. The prompt hard-codes
  "user-facing capability" as the unit and leaves the grouping to the agent, so two runs on the same
  repository can come back grouped differently.
- **Update from recent changes has nothing to follow.** An incremental run sees the previous
  catalogue but not why it was cut that way, so it drifts.

The map also stops at the code. It already holds per-feature `FeatureDbSchema.queries` (at most 24
per feature) and `evidence.routes`, but there is no catalogue of the project's HTTP and RPC
surfaces, no OpenAPI, no view of every query, and nothing from production. Linear and Jira are
connected per organization, sealed, and delivered as automatic `linear` and `jira` MCP servers
(`organizationServersOf` in `packages/sessions/src/engine/provisioning/personal-mcp.ts`); there is
no error tracker.

## Decision

### 1. Generate is an interview, held in a real session

Generate feature map (and **Re-grill structure…**) runs in four phases, all in one Mend session.

1. **Reading.** Before any question, the agent reads: the tree and manifests, `CODEOWNERS`, docs and
   ADRs, API specs and routers, DB schemas; merged pull requests from the last 90 days (titles,
   labels, bodies), commit scopes and files that change together; Linear initiatives, projects,
   cycles and labels, or Jira epics, components and versions; and, when connected, Sentry projects,
   unresolved issues, failing transactions and slow DB spans. Facts are the agent's job: the prompt
   forbids asking anything the repository or a connected tool can answer.
2. **Questions.** The agent walks the open decisions one at a time, six at most by default: scope
   and exclusions, how the team slices the repository, feature size, which API surfaces to
   catalogue, which query layers to catalogue, and which Sentry projects and environment describe
   the code. Every question carries the facts behind it and a recommended answer, worded so that
   accepting it is Enter. The slicing options are open (product domain, app and package, layer,
   team, customer journey or a hybrid are examples, not an enum).
3. **Outline.** The agent proposes areas and features. The person can move, rename, merge and split
   before anything deep runs.
4. **Mapping.** As today, but fanned out by area, and adding APIs and queries (section 3).

**Questions go through a new Mend MCP tool, `feature_map_ask`**, not the harness's own question
tool. It blocks until answered and takes
`{ topic, question, facts[], options[{ label, description, recommended, outline? }] }`. Mend turns
the call into an ordinary waiting request, the way Executor calls already appear (`ExecutorCall` in
`request-card.tsx`), so it shows as the same Question card in the session, in Waiting on you, on the
phone, through the T3 gateway and in Slack. A Mend tool, rather than Claude's `AskUserQuestion` or
Codex's `requestUserInput`, because (a) the panel needs each option's `outline` to preview it on the
canvas, (b) the answer must be written into the charter by Mend, not parsed out of a reply, and (c)
Antigravity and pi get the same interview. `feature_map_propose_outline` saves the outline; mapping
starts only when the person accepts it.

**Where it is shown: beside the map (designs A1–A4).** The Feature map tab shows a panel beside the
canvas while Generate runs: what Mend has read, settled answers, and the current question card. The
canvas previews the highlighted answer (for slicing, the areas that answer gives) and then holds the
outline. The panel's Open session goes to the thread, which is all that other surfaces show (design
B1, the rejected option). We chose the panel because the preview turns a structural choice into a
picture, the outline is edited where it will live, and it costs nothing: it is the same session and
the same request.

### 2. The map keeps a charter

Settled answers are saved on the map as `charter`, next to `areas` and `features` in
`FeatureMapData` (`packages/domain/src/workbench/feature-map.ts`):

```ts
const Charter = Schema.Struct({
  settledAt: timestamp,
  session: id,
  slicing: Schema.Struct({ kind: name, description: text, areas: Schema.Array(name) }),
  scope: Schema.Struct({ include: references, exclude: references }),
  featureSize: text,
  apis: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(["openapi", "trpc", "graphql", "grpc", "routes"]),
      source: name,
      mode: Schema.Literals(["link", "generate"]),
    }),
  ),
  queries: Schema.Struct({ engines: Schema.Array(name), exclude: references }),
  sentry: Schema.optionalKey(Schema.Struct({ projects: Schema.Array(name), environment: name })),
  answers: Schema.Array(
    Schema.Struct({ topic: name, question: text, answer: text, recommended: Schema.Boolean }),
  ),
});
```

- `discoveryPrompt` in `update` mode includes the charter and is told to follow it and never ask. It
  may call `feature_map_ask` only when the diff introduces something the charter cannot place (a new
  app, a new API surface), and only about that.
- **Map charter** (design C1) shows it in a side sheet with **Edit charter…** (change an answer by
  hand; the next update follows it) and **Re-grill structure…** (a new interview that starts from
  the current answers as recommendations, then a `replace` run).
- `discovery.phase` grows from `mapping | architecture` to
  `reading | questions | outline | mapping | architecture`, with `discovery.outline` holding the
  outline until it is accepted. Old rows without the new fields read as today.

### 3. APIs and queries are views of the map, not new project tabs

**Where: inside the Feature map, as Map · APIs · Queries (designs D1, D2).** Option A of the Feature
map's navigation already keeps the project header and tabs on screen; the switch sits in the map's
own toolbar, so there is no second tab row. Routes:
`/projects/$projectId/features/apis/$operationId` and
`/projects/$projectId/features/queries/$queryId`. Sibling project tabs (design D3) were rejected:
one discovery run produces all three from one commit and they link to each other, seven tabs scroll
on a phone and in a narrow window, and APIs and Queries would be empty on every project without a
map.

**APIs (OpenAPI 3.1).** For each surface the charter names, the agent either links an existing spec
(`mode: "link"`: the file at the mapped commit is the source, upgraded to 3.1 on read when it is
3.0, never rewritten in the repository) or generates one (`mode: "generate"`, for tRPC, Effect
HttpApi, Express or Hono routers, GraphQL or gRPC described as RPC operations). A new tool
`feature_map_set_api` saves `{ surface, openapi }` per surface. Mend validates it as OpenAPI 3.1
(`@scalar/openapi-parser` or equivalent), keeps every operation's `x-mend-feature` (feature id) and
`x-mend-source` (`file:line` of the handler), and refuses operations whose handler path is not a
tracked file. The view groups operations by tag, shows request, response and auth schemas, copies
curl, and exports the merged document as JSON or YAML (**Export OpenAPI 3.1…**). Each feature's
detail gets an APIs tab.

**Queries.** A new tool `feature_map_set_queries` saves, per query: `name`, `engine` (postgres,
mysql, sqlite, bigquery, …), `layer` (drizzle, prisma, kysely, raw sql, …), `operation`
(`SELECT | INSERT | UPDATE | DELETE | UPSERT | RPC | DDL`), `tables`, a normalised `statement` or
ORM snippet, `file`, `line`, `features`, `operations` (API operation ids it runs under) and `notes`
(possible N+1, missing index, unbounded scan). Notes are Mend's read, phrased as such, each with the
call site or a runnable check (product rule: draft comments and proposed checks, never verdicts).
`FeatureDbSchema.queries` stays for the feature's Database schema tab and is filled from the
catalogue.

**Storage.** Specs and the query catalogue do not go into the map document, which every viewer polls
and which `splitMapFiles` already keeps small. They go into two tables keyed by project and commit,
`feature_map_api_surfaces` (one OpenAPI document per surface, `jsonb`) and `feature_map_queries`,
read through their own routes and replaced as a whole per surface on each run. The map document
keeps counts and the commit they came from.

### 4. Sentry is an organization integration like Linear and Jira

- **Organization → Integrations → Sentry** (designs S1, S2), owners only, one per organization:
  Sentry Cloud (`https://sentry.io`, and the regional `us.sentry.io` / `de.sentry.io` hosts) or a
  self-hosted URL, an organization slug, and an organization auth token checked against
  `GET /api/0/organizations/{slug}/` before it is sealed with `SecretCipher`. Tables
  `organization_sentry_connections` (host, slug, sealed token, scopes seen) and
  `project_sentry_mappings` (project, Sentry project slugs, environment), as Jira's
  `organization_jira_connections` and `project_jira_mappings`.
- **Project settings → General → Sentry** (design S3): one or more Sentry projects and one
  environment, plus the switch for runtime health on the map. That is the setting's one home; the
  charter's Sentry answer writes it.
- **The `sentry` MCP server** joins `linear` and `jira` in `organizationServersOf`, so every Claude,
  Codex, pi and Antigravity session gets it, a person's own `sentry` server winning as today. The
  hosted `mcp.sentry.dev` signs in with OAuth on sentry.io only, so Mend delivers Sentry's stdio
  server, `@sentry/mcp-server` at a pinned version (harness versions are pinned), with
  `SENTRY_AUTH_TOKEN` and `SENTRY_HOST` in its environment through the pickup writer, never on argv.
  It is limited to the connected Sentry organization, and the workspace note names the project's own
  Sentry projects (see "What PR 1 found").
- **Read-only by default.** The token's scopes enforce it: `org:read`, `project:read`, `event:read`.
  Letting agents resolve, assign or comment needs a token with `event:write` and an owner's switch
  (answer 1).

### 5. Runtime health is read by the server, cached, and quiet

- A `SentryHealth` service on the API reads, per mapped project and environment, unresolved issues
  (`/organizations/{org}/issues/?query=is:unresolved`), HTTP transactions (`/events/` with
  `transaction.op:http.server`, `count()`, `failure_rate()`, `p95()`) and DB spans (`span.op:db*`,
  `span.group`, `p95()`, `count()`), over the last 24 hours.
- **Matching.** Issues to features through the stack frame's file against features' `evidence.files`
  and query and operation `file:line`; transactions to operations by method and path template
  against the OpenAPI document; DB spans to queries by `code.filepath` and `code.lineno` when the
  SDK sends them, otherwise by normalised statement. A match that is not exact says so. A Sentry row
  that matches nothing is listed as unmatched, never dropped.
- **Reads go through a cache** (`sentry_health_snapshots`, per project, environment and kind),
  refreshed at most every 5 minutes and only while someone has the map, its APIs or its queries
  open. Viewers never call Sentry. A failed read keeps the last snapshot and says when it was read.
- **Shown quietly** (designs H1, H2, H4): counts, sparklines and bold for the busiest, beside
  features, area headings, operations and queries, and a Runtime health rail on the map. No red, no
  tinted rows: red stays for Failed. Health is off for a project until it maps a Sentry project.
- **Fix with agent…** (design H3) opens Start change on the feature, its goal filled in from the
  issue, and attaches the issue id, its latest trace id, the top in-app frame and the feature. The
  session reads the rest through the `sentry` MCP server. The change links the issue as an
  `ExternalIssue` with a new source `"sentry"`.

## Build order: four vertical PRs

Each PR ships something a person can use, with its own judge and run, and adds or updates its flow
in `.agents/skills/box-main-run/flows.md`.

1. **Sentry integration and the `sentry` MCP server.** Domain types, contracts and routes for the
   organization connection and project mapping; the two tables and migration; Integrations and
   General settings UI; `organizationSentryServerOf` with the pinned stdio server for all four
   harnesses; audit entries; docs (`reference/product-language.md` gains Sentry's nouns). Run: a
   check VM with a Sentry Cloud token and a session that lists issues through the tool.
2. **Interview and charter.** `feature_map_ask` and `feature_map_propose_outline`, the request kind
   they raise, the new discovery phases, the reading-first prompt, the panel beside the map with the
   canvas preview and outline editing, the charter, Map charter, Edit charter and Re-grill
   structure, and `update` runs that follow the charter. Sentry facts are read only when PR 1 is
   connected. Run: a local stack, answering once from the panel and once from the phone.
3. **APIs and queries.** `feature_map_set_api` and `feature_map_set_queries`, OpenAPI 3.1 validation
   and upgrade, the two tables, the Map · APIs · Queries switch and both views, Export OpenAPI 3.1,
   curl, and the feature detail's APIs and Queries tabs. Run: a local stack on a repo with an
   OpenAPI 3.0 file and a tRPC router.
4. **Runtime health.** `SentryHealth`, matching, the snapshot cache and its refresh, health on map,
   APIs and queries, the Runtime health rail, the `"sentry"` external issue source and Fix with
   agent. Needs PR 1 and PR 3. Run: a check VM with a Sentry project that receives errors and traces
   from a test app.

PR 2 and PR 3 change the same prompt and tools file; land PR 2 first.

## Answers to the open questions

Settled 2026-12-27.

1. **Agents changing Sentry issues.** Read only by default. An owner's switch lets agents resolve,
   assign and comment, and it can be turned on only when the sealed token holds `event:write`.
2. **Whose Sentry login.** One sealed organization token. A person's own `sentry` MCP server
   (ADR 0024) still wins in their sessions.
3. **Generated OpenAPI 3.1.** Kept in Mend and exported only. Mend does not offer it as a change to
   the repository.
4. **Question budget.** Six at most, each skippable. Re-grill asks only the topics whose facts
   changed since the charter was settled.
5. **Health colour.** None. Counts, sparklines and bold for the busiest; Regressed issues get no
   amber mark.
6. **Names.** "Map charter" and "Re-grill structure" stay.

## What PR 1 found

Read from and run against `@sentry/mcp-server` 4.9.0 (SLNT-1764).

- **The token comes from an internal integration.** Sentry's organization auth tokens (`sntrys_`)
  can hold only `org:ci`, so they cannot read issues. Mend checks the scopes before it saves a token
  and names the ones it lacks.
- **`SENTRY_ACCESS_TOKEN` is deprecated**; `SENTRY_AUTH_TOKEN` replaces it.
- **There is no default project.** The server ignores `SENTRY_ORG` and `SENTRY_PROJECT`, and its one
  project setting is a limit that hides every other project. Mend limits it to the organization
  only, so an agent can follow a trace into another service.
- **There is no read-only flag.** The server groups its tools into skills. Mend grants `inspect`,
  and `triage` with the owner's switch. An agent can read its own server's token, so a token without
  `event:write` is the only hard limit.
- **It is not in the workspace image**, which sealant builds. Mend starts the exact version with
  `npx`, through its npm mirror when there is one, and with `bun` where Node is older than the 22.15
  it needs (Ubuntu images carry Node 18).

## Consequences

- Generate takes longer before the first feature appears (reading plus a few answers), and the
  person must be there for the questions. The outline appears before mapping, so the wait is
  visible, and every answer has a recommendation, so it is a few presses of Enter.
- The map's structure becomes stable across runs and people; changing it is an explicit act.
- Four new Mend MCP tools and a new request kind. The tool inputs are bounded like the existing ones
  (`Schema.isMaxLength` on every array).
- Mend holds Sentry data only as 24-hour aggregates in the snapshot cache; event bodies and stack
  traces stay in Sentry and reach a session only through the MCP server.
- The `sentry` stdio server is one more pinned npm package, fetched the first time a workspace
  starts it.
