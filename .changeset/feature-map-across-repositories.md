---
"@sealant/mend": minor
---

The Feature map now covers every repository of a project. Generate feature map reads them all in one
session, and each file it cites names its repository, such as `api:src/routes/refunds.ts`, and opens
there at the commit it was read at. This holds for evidence, user flows, state machines, schemas,
APIs and queries. Update from recent changes compares each repository with its own last commit, says
which have new commits, and reads a newly added one whole. The branch you pick applies to each
repository that has it, and the dialog says where the others start. A feature lists the repositories
it is in, and a change on the map shows the pull request of each.

Links from a feature to other Mend projects are kept, and are now called Related projects. Maps of
projects with one repository read as before.
