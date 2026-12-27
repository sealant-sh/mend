import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { ProjectSettingsRepo, SessionsRepo, WorktreesRepo } from "@mend/db";
import { oneCheckout } from "@mend/db/testing";
import { ProjectId, ProjectRepositoryId, SessionId, Sha, WorktreeId } from "@mend/domain";
import type { FeatureMapApiInput, FeatureMapQueriesInput } from "@mend/domain/feature-catalogue";
import {
  emptyFeatureMap,
  type FeatureMap,
  type FeatureMapSnapshot,
  type MapFeature,
  ProjectRepository,
  Worktree,
} from "@mend/domain/workbench";
import { StoreReads } from "@mend/store";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { memoryCatalogue } from "../../test/support/feature-catalogue.ts";
import { sessionRow } from "../../test/support/session-row.ts";
import { FeatureCatalogues } from "./feature-catalogues.ts";
import { FeatureMapMcp } from "./feature-map-tools.ts";

const PROJECT = ProjectId.make("p-catalogue");
const WORKTREE = WorktreeId.make("w-catalogue");
const SESSION = SessionId.make("00000000-0000-4000-8000-000000000001");
const EARLIER = SessionId.make("00000000-0000-4000-8000-000000000002");
const REFUNDS = "00000000-0000-4000-8000-0000000000f1";
const now = new Date("2026-12-27T00:00:00.000Z");

const SPEC = `# Kept by hand
openapi: 3.0.3
info: { title: Checkout, version: "1" }
paths:
  /v1/refunds:
    post:
      operationId: createRefund
      tags: [Refunds]
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                reason: { type: string, nullable: true }
      responses: { "201": { description: Made } }
  /v1/refunds/{id}:
    get:
      operationId: getRefund
      responses: { "200": { description: One } }
`;

let repo = "";
let commit = "";
/** A second repository, for a project of several. */
let api = "";
let apiCommit = "";

/** A repository of these files, at its one commit. */
const made = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mend-catalogue-"));
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "maintenance.auto", "false");
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "one");
  return { dir, head: git("rev-parse", "HEAD") };
};

beforeAll(() => {
  ({ dir: repo, head: commit } = made({
    "openapi/checkout.yaml": SPEC,
    "openapi/split.yaml": SPEC.replace("{ description: Made }", "{ $ref: ./made.yaml }"),
    "src/refunds.ts": "export const refunds = 1;\n",
    "src/admin.ts": "export const admin = 1;\n",
  }));
  ({ dir: api, head: apiCommit } = made({
    "openapi.yaml": SPEC,
    "src/refunds.ts": "export const refunds = 2;\n",
    "src/orders.ts": "export const orders = 1;\n",
  }));
  fs.writeFileSync(path.join(repo, "src/untracked.ts"), "export const later = 1;\n");
});

afterAll(() => {
  for (const dir of [repo, api]) fs.rmSync(dir, { recursive: true, force: true });
});

const feature: MapFeature = {
  id: REFUNDS,
  name: "Partial refunds",
  description: "",
  area: null,
  requires: [],
  release: "",
  source: null,
  updatedAt: 1,
  preset: "Single session",
};

const generating = (over: Partial<NonNullable<FeatureMap["discovery"]>> = {}): FeatureMap => ({
  ...emptyFeatureMap,
  features: [feature],
  discovery: {
    key: "00000000-0000-4000-8000-000000000010",
    owner: "ada",
    branch: "main",
    harness: "codex",
    session: SESSION,
    mode: "replace",
    phase: "architecture",
    ...over,
  },
});

/** The calling session's worktree: the repository alone, or `web` with `api` beside it. */
const checkouts = (several: boolean) => {
  const one = oneCheckout(
    new Worktree({
      id: WORKTREE,
      projectId: PROJECT,
      name: "wt",
      directory: "wt",
      branch: "mend/wt",
      baseSha: Sha.make(commit),
      baseRef: "main",
      handoff: null,
      createdAt: now,
      updatedAt: now,
    }),
  );
  const placed = one.checkouts.map(({ worktree, repository }) => ({
    worktree,
    repository: new ProjectRepository({ ...repository, name: "web", storePath: repo }),
  }));
  return {
    ...one,
    rootId: several ? WorktreeId.make("w-root") : null,
    checkouts: [
      ...placed,
      ...(several
        ? placed.map(({ worktree, repository }) => ({
            worktree: new Worktree({
              ...worktree,
              id: WorktreeId.make("w-api"),
              baseSha: Sha.make(apiCommit),
            }),
            repository: new ProjectRepository({
              ...repository,
              id: ProjectRepositoryId.make("r-api"),
              name: "api",
              storePath: api,
              position: 1,
            }),
          }))
        : []),
    ],
  };
};

/** One generation over the repository, its tools called one after another. */
const world = (map: FeatureMap = generating(), several = false) => {
  let stored: FeatureMapSnapshot = { revision: 1, map };
  const catalogue = memoryCatalogue();
  const layer = Layer.mergeAll(FeatureCatalogues.layer, FeatureMapMcp.layer).pipe(
    Layer.provide(catalogue.layer),
    Layer.provide(StoreReads.layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(SessionsRepo)({
          byId: (id) =>
            Effect.succeed(
              sessionRow(id, {
                projectId: PROJECT,
                worktreeId: WORKTREE,
                baseSha: Sha.make(commit),
              }),
            ),
        }),
        Layer.mock(WorktreesRepo)({
          checkoutsOf: () => Effect.succeed(checkouts(several)),
        }),
        Layer.mock(ProjectSettingsRepo)({
          featureMap: () => Effect.sync(() => stored),
          saveFeatureMap: (_id, next) =>
            Effect.sync(() => {
              if (next.revision !== stored.revision) return null;
              stored = { revision: stored.revision + 1, map: next.map };
              return stored.revision;
            }),
        }),
      ),
    ),
  );
  const call = async (
    use: (
      tools: FeatureCatalogues["Service"] & FeatureMapMcp["Service"],
      caller: Parameters<FeatureCatalogues["Service"]["setApi"]>[0],
    ) => ReturnType<FeatureCatalogues["Service"]["setApi"]>,
    sessionId = SESSION,
  ) => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const tools = { ...(yield* FeatureCatalogues), ...(yield* FeatureMapMcp) };
        return yield* use(tools, {
          sessionId,
          accountId: "ada",
          agentProcess: null,
          callKey: null,
        });
      }).pipe(Effect.provide(layer)),
    );
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return { text, refused: result.isError === true };
  };
  return {
    surfaces: catalogue.surfaces,
    savedQueries: catalogue.queries,
    map: () => stored.map,
    setMap: (next: FeatureMap) => {
      stored = { revision: stored.revision + 1, map: next };
    },
    api: (input: FeatureMapApiInput, session?: SessionId) =>
      call((tools, caller) => tools.setApi(caller, input), session),
    queries: (input: FeatureMapQueriesInput) =>
      call((tools, caller) => tools.setQueries(caller, input)),
    call,
  };
};

const linked: FeatureMapApiInput = {
  surface: { name: "Checkout API", kind: "openapi", source: "openapi/checkout.yaml", mode: "link" },
  operations: [
    { operation: "createRefund", feature: "partial refunds", source: "src/refunds.ts:42" },
    { operation: "GET /v1/refunds/{id}", feature: "No such feature", source: "src/gone.ts:1" },
  ],
};

const procedure = (source: string) => ({
  post: {
    "x-mend-source": source,
    "x-mend-feature": "Partial refunds",
    responses: { 200: { description: "Done" } },
  },
});
const generated = (paths: Record<string, unknown>): FeatureMapApiInput => ({
  surface: { name: "Admin", kind: "trpc", source: "src/admin.ts", mode: "generate" },
  openapi: JSON.stringify({ openapi: "3.1.0", info: { title: "Admin", version: "1" }, paths }),
});

const query: FeatureMapQueriesInput["queries"][number] = {
  name: "refundsByOrder",
  engine: "postgres",
  layer: "drizzle",
  operation: "SELECT",
  tables: ["refunds"],
  statement: "db.select().from(refunds)",
  file: "src/refunds.ts",
  line: 1,
  features: ["Partial refunds"],
  operations: ["createRefund", "POST /v1/nowhere"],
};

describe("saving an API surface", () => {
  it("reads a linked 3.0 spec at the mapped commit and keeps it as 3.1", async () => {
    const run = world();
    // The checkout moves on; the map is of the commit.
    fs.writeFileSync(path.join(repo, "openapi/checkout.yaml"), "changed since");
    const saved = await run.api(linked);
    expect(saved.refused).toBe(false);
    const row = run.surfaces.get("checkout-api");
    expect(row?.document).toMatchObject({
      openapi: expect.stringMatching(/^3\.1/),
      paths: {
        "/v1/refunds": {
          post: {
            "x-mend-feature": REFUNDS,
            "x-mend-source": "src/refunds.ts:42",
            requestBody: {
              content: {
                "application/json": {
                  schema: { properties: { reason: { type: ["string", "null"] } } },
                },
              },
            },
          },
        },
      },
    });
    expect(run.map().catalogue).toEqual({ commit, operations: 2, queries: 0, tables: 0 });
  });

  it("keeps a linked operation whose handler or feature is wrong, without either, and says so", async () => {
    const run = world();
    const { text } = await run.api(linked);
    const operation = run.surfaces
      .get("checkout-api")
      ?.surface.operations.find((each) => each.path === "/v1/refunds/{id}");
    expect(operation).toMatchObject({ feature: null, source: null });
    expect(text).toContain("src/gone.ts:1");
    expect(text).toContain("No such feature");
  });

  it("refuses the generated operations whose handler is not a tracked file, and keeps the rest", async () => {
    const run = world();
    const saved = await run.api(
      generated({
        "/trpc/approve": procedure("src/admin.ts:7"),
        "/trpc/later": procedure("src/untracked.ts:1"),
        "/trpc/none": { post: { responses: { 200: { description: "" } } } },
      }),
    );
    expect(saved.refused).toBe(false);
    expect(saved.text).toContain("src/untracked.ts:1");
    expect(run.surfaces.get("admin")?.surface.operations.map((each) => each.path)).toEqual([
      "/trpc/approve",
    ]);
    // Sent again corrected, they join the ones already saved.
    await run.api({ ...generated({ "/trpc/later": procedure("src/admin.ts:9") }), mode: "update" });
    expect(run.surfaces.get("admin")?.surface.operations.map((each) => each.path)).toEqual([
      "/trpc/approve",
      "/trpc/later",
    ]);
  });

  it("saves nothing when every operation is refused, and nothing invalid", async () => {
    const run = world();
    expect((await run.api(generated({ "/a": procedure("src/untracked.ts:1") }))).refused).toBe(
      true,
    );
    const invalid = await run.api(generated({ "/a": { post: { responses: {} } } }));
    expect(invalid).toMatchObject({ refused: true, text: expect.stringContaining("/paths/~1a") });
    const split = await run.api({
      ...linked,
      surface: { ...linked.surface, source: "openapi/split.yaml" },
    });
    expect(split).toMatchObject({ refused: true, text: expect.stringContaining("./made.yaml") });
    const absent = await run.api({
      ...linked,
      surface: { ...linked.surface, source: "../outside.yaml" },
    });
    expect(absent.refused).toBe(true);
    expect(run.surfaces.size).toBe(0);
  });

  it("takes nothing from another session, or before the outline is accepted", async () => {
    const run = world();
    expect((await run.api(linked, EARLIER)).refused).toBe(true);
    run.setMap(generating({ phase: "outline" }));
    expect((await run.api(linked)).refused).toBe(true);
    expect(run.surfaces.size).toBe(0);
  });
});

const schemaQueries = (map: FeatureMap) =>
  map.features[0]?.architecture?.schema?.queries.map((each) => each.name);

describe("saving queries", () => {
  it("links each to its features and operations, and keeps only a note a person can follow", async () => {
    const run = world();
    await run.api(linked);
    const saved = await run.queries({
      mode: "replace",
      queries: [
        {
          ...query,
          notes: [
            { text: "listOrders calls this once per order.", source: "src/refunds.ts:12" },
            { text: "refunds.order_id has no index.", check: "EXPLAIN SELECT 1" },
            { text: "This is slow." },
          ],
        },
        { ...query, name: "later", file: "src/untracked.ts" },
      ],
    });
    expect(saved.refused).toBe(false);
    expect(saved.text).toContain("src/untracked.ts");
    expect(saved.text).toContain("POST /v1/nowhere");
    expect([...run.savedQueries.values()].map((row) => row.query)).toMatchObject([
      {
        name: "refundsByOrder",
        features: [{ id: REFUNDS, name: "Partial refunds" }],
        operations: ["checkout-api.createRefund"],
        notes: [
          {
            text: "listOrders calls this once per order.",
            source: { file: "src/refunds.ts", line: 12 },
          },
          { text: "refunds.order_id has no index.", check: "EXPLAIN SELECT 1" },
        ],
      },
    ]);
    expect(run.map().catalogue).toMatchObject({ operations: 2, queries: 1, tables: 1 });
  });

  it("lists them on the feature's Database schema tab, whichever is saved first", async () => {
    const architecture = {
      feature: "Partial refunds",
      schema: {
        schemaFile: "src/refunds.ts",
        tables: [{ name: "refunds", columns: [{ name: "id", type: "uuid" }] }],
        queries: [],
      },
    };
    const first = world();
    await first.queries({ mode: "replace", queries: [query] });
    await first.call((tools, caller) => tools.setArchitecture(caller, architecture));
    expect(schemaQueries(first.map())).toEqual(["refundsByOrder"]);
    const second = world();
    await second.call((tools, caller) => tools.setArchitecture(caller, architecture));
    await second.queries({ mode: "replace", queries: [query] });
    expect(schemaQueries(second.map())).toEqual(["refundsByOrder"]);
  });
});

describe("a project of several repositories", () => {
  const commits = () => [
    { repository: PROJECT, name: "web", commit },
    { repository: "r-api", name: "api", commit: apiCommit },
  ];

  it("reads a linked spec in the repository it names, and finds handlers in any", async () => {
    const run = world(generating(), true);
    const saved = await run.api({
      surface: { ...linked.surface, source: "api:openapi.yaml" },
      operations: [
        { operation: "createRefund", source: "/workspace/repo/api/src/orders.ts:3" },
        { operation: "getRefund", source: "web:src/admin.ts:7" },
      ],
    });
    expect(saved.refused).toBe(false);
    const surface = run.surfaces.get("checkout-api")?.surface;
    expect(surface).toMatchObject({ source: "api:openapi.yaml", commit, commits: commits() });
    expect(surface?.operations.map(({ source }) => source)).toEqual([
      { file: "api:src/orders.ts", line: 3 },
      { file: "web:src/admin.ts", line: 7 },
    ]);
    expect(run.map().catalogue).toMatchObject({ commits: commits() });
  });

  it("places a query by the one repository that has its file, and refuses one two have", async () => {
    const run = world(generating(), true);
    const { text } = await run.queries({
      mode: "replace",
      queries: [
        { ...query, name: "orders", file: "src/orders.ts" },
        { ...query, name: "both", file: "src/refunds.ts" },
        { ...query, name: "named", file: "api:src/refunds.ts" },
      ],
    });
    expect([...run.savedQueries.values()].map((row) => row.query.file)).toEqual([
      "api:src/orders.ts",
      "api:src/refunds.ts",
    ]);
    expect(text).toContain("both (src/refunds.ts:1): not a tracked file");
  });

  it("replaces a query saved while the project had one repository", async () => {
    const before = world();
    await before.queries({ mode: "replace", queries: [query] });
    const run = world(generating({ mode: "update" }), true);
    for (const [id, row] of before.savedQueries) run.savedQueries.set(id, row);
    const { text } = await run.queries({
      mode: "update",
      queries: [{ ...query, file: "web:src/refunds.ts" }],
    });
    expect([...run.savedQueries.values()].map((row) => row.query.file)).toEqual([
      "web:src/refunds.ts",
    ]);
    expect(text).toContain("The catalogue holds 1.");
  });

  it("saves features with their repositories, and refuses a file that names none", async () => {
    const run = world(generating(), true);
    const save = (files: ReadonlyArray<string>) =>
      run.call((tools, caller) =>
        tools.save(caller, {
          mode: "update",
          features: [
            {
              name: "Orders",
              description: "Place an order.",
              evidence: { files, routes: [], services: [], verify: "Place one." },
            },
          ],
        }),
      );
    const refused = await save(["api:src/orders.ts", "src/admin.ts"]);
    expect(refused.refused).toBe(true);
    expect(refused.text).toContain("- src/admin.ts");
    expect(refused.text).not.toContain("- api:src/orders.ts");
    expect((await save(["api/src/orders.ts", "web:src/admin.ts"])).refused).toBe(false);
    expect(run.map().reviewedCommits).toEqual(commits());
    expect(run.map().features.find(({ name }) => name === "Orders")).toMatchObject({
      repositories: [PROJECT, "r-api"],
      evidence: { files: ["api:src/orders.ts", "web:src/admin.ts"], commits: commits() },
    });
  });
});

describe("finishing a generation", () => {
  const saveEarlier = async (run: ReturnType<typeof world>) => {
    run.setMap(generating({ session: EARLIER }));
    await run.api({ ...linked, surface: { ...linked.surface, name: "Old API" } }, EARLIER);
  };

  it("drops what an earlier rebuild catalogued and this one did not", async () => {
    const run = world();
    await saveEarlier(run);
    run.setMap({ ...run.map(), ...generating() });
    await run.api(generated({ "/trpc/approve": procedure("src/admin.ts:7") }));
    await run.call((tools, caller) => tools.finish(caller, {}));
    expect([...run.surfaces.keys()]).toEqual(["admin"]);
    expect(run.map()).toMatchObject({ discovery: null, catalogue: { operations: 1 } });
  });

  it("keeps what an update did not touch", async () => {
    const run = world();
    await saveEarlier(run);
    run.setMap({ ...run.map(), ...generating({ mode: "update" }) });
    await run.call((tools, caller) => tools.finish(caller, {}));
    expect([...run.surfaces.keys()]).toEqual(["old-api"]);
    expect(run.map().catalogue).toMatchObject({ operations: 2 });
  });
});
