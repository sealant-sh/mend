---
"@sealant/mend": minor
---

The Feature map now lists a project's APIs and database queries beside its features. Switch between
Map, APIs and Queries in the map's toolbar. APIs shows every operation by tag with its request,
responses, auth, feature and handler, copies a curl command, and exports everything as one OpenAPI
3.1 document in YAML or JSON. A spec your repository keeps is read as it is and never changed; an
OpenAPI 3.0 file is shown as 3.1. Routers without a spec, such as tRPC, get a document written from
their code. Queries lists each query with its statement, tables, features and source line, and
narrows by engine, layer, operation, table or feature. Each feature has its own APIs and Queries
tabs. Generate feature map fills both views, and Update from recent changes keeps them current.
