---
title: Generate a feature map
description:
  Let an agent read a project, answer a few questions about how to organise it, change the outline,
  and get a map of its features, APIs and database queries.
sidebar:
  order: 1.6
---

A feature map shows what a project does: its features, grouped into areas, with the code, user
flows, state machines and tables behind each one. Anyone who can see the project can read it.
Project managers can generate and edit it.

Turn on **Feature map** under **Settings → Appearance → Experimental**, open the project and select
its **Feature map** tab. **Generate feature map** starts an ordinary session on your agent login, in
a new worktree, with automatic landing off. The agent reads the code and never edits it.

## How generation works

1. **Read the code.** The agent reads the repository, its `CODEOWNERS`, docs and decision records,
   API specs, routers and database schemas, and the pull requests merged in the last 90 days. It
   also reads Linear or Jira when the project is mapped to one. The panel beside the map lists each
   source as it is read. Nothing is asked yet.
2. **Questions.** The agent asks at most six questions, one at a time, and only about choices the
   code can't answer: what to leave out, how your team divides the repository, how big a feature is,
   and which APIs and queries to list. Each question shows the facts behind it and a recommended
   answer. Press Enter to accept it, pick another, write your own, or choose **Skip** to go with the
   recommendation. When a question is about how to divide the repository, the map shows the areas
   each answer would give.
3. **Outline.** The agent proposes areas and features. Drag a feature to another area, double-click
   a name to change it, or use a row's menu to move, merge, split or remove it. You can also say
   what to change. Nothing is mapped until you choose **Start mapping**.
4. **Mapping.** The agent maps the areas you accepted. Features appear on the map as they are saved,
   and then the APIs and queries your answers chose.

The questions belong to the session, so you can answer them wherever you can answer an agent: beside
the map, in the session, under **Waiting on you**, on your phone, in T3 Code or in Slack. Answering
in one place settles the question everywhere. **Open session** goes to the session itself.

**Cancel generation…** in the panel's menu stops the session. If you cancel before mapping starts,
the map and its charter stay as they were.

## Projects with several repositories

A project has one map, whatever number of repositories it has. The agent reads all of them in one
session, and a feature that spans repositories is one feature with the files of each.

- **Files name their repository**, as `api:src/routes/refunds.ts`. A link opens the file in that
  repository, at the commit it was read at. A feature's **Code & checks** tab lists the repositories
  it is in.
- **Branch** takes one name. Each repository that has the branch starts there, and the others start
  from their own default branch. The dialog says which. Leave it empty to start every repository
  from its default branch.
- **Update from recent changes** compares each repository with the commit the map holds for it, and
  shows which have new commits. A repository added since is read whole.

Files mapped before you added a second repository open in the first one. The next update that
touches them adds the repository's name.

A feature can also link other Mend projects, under **Related projects** in **Edit feature**.

## APIs

**APIs**, beside **Map** in the map's toolbar, lists the project's API operations by tag. Open one
to see its parameters, request and response fields, how it is authenticated, the feature it belongs
to and the line its handler is on. **Copy curl** copies a request with variables such as `$API_KEY`
in place of your credentials, and **Copy schema** copies the operation as a small OpenAPI document.

Each API comes from one of two places, as your answer about APIs settled:

- **A spec the repository keeps.** Mend reads the file at the mapped commit. An OpenAPI 3.0 or
  Swagger 2.0 file is shown as 3.1. Mend never changes the file.
- **The code.** For tRPC, Express, Hono, Effect HttpApi, GraphQL or gRPC with no spec, the agent
  writes an OpenAPI 3.1 document from the routers and validators.

**Export OpenAPI 3.1…** downloads every API as one document, as YAML or JSON. The document stays in
Mend until you export it. Mend never commits it to your repository.

Each operation also carries two extensions. `x-mend-feature` is the feature's id on the map, and
`x-mend-source` is the handler as `file:line`, with its repository in front when the project has
several.

## Queries

**Queries** lists the project's database queries with their engine, layer (Drizzle, Prisma, raw SQL
and so on), operation, tables and features. Narrow the list by any of these. The address keeps the
filters, so you can share it. Open a query to see its statement, its line in the code and the API
operations it runs under.

Some queries have a note under **Mend's read**, such as a query that runs once per row of another. A
note says what the agent read in the code and where, or gives a command that would show it. It is
something to look at, not a finding: Mend doesn't run the command or measure the query.

A feature's own operations and queries are in its **APIs** and **Queries** tabs.

**Update from recent changes** reads again only the APIs and queries that changed.

## The map charter

Your answers are saved with the map as its charter. **Map charter** shows them.

- **Update from recent changes** follows the charter. It asks only when a change brings something
  the charter can't place, such as a new app.
- **Edit charter…** changes an answer by hand. The map stays as it is until the next update, which
  follows what you saved.
- **Re-grill structure…** runs the interview again, starting from the current answers. The agent
  asks again where the facts changed, and about any topic you pick, then rebuilds the map.
- **Rebuild from scratch**, in **Generate feature map**, asks everything afresh.

After a rebuild, **Undo** brings back the map you had before and its charter.

Maps made before the charter existed keep working. An update keeps their areas and asks nothing.
