# Shop

A small shop for Mend's checks of the Feature map's APIs and Queries. Shoppers place orders and see
their history. Support staff refund an order and approve refunds.

- `openapi/checkout.yaml`: the public HTTP API, kept by hand, in OpenAPI 3.0.
- `src/api`: the Express handlers behind it.
- `src/trpc/admin.ts`: the support staff's tRPC router. It has no spec.
- `src/db`: the Postgres schema and queries, through Drizzle and in SQL.
