import { RepoRelativePath, ServiceRecipe } from "@mend/domain/workbench";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { acrossRepositories, projectRecipesAcross } from "../src/recipes-across.ts";
import { parseMendToml } from "../src/recipes.ts";
import { serviceProcessEnv } from "../src/service-launch.ts";

/** One repository's `.mend/mend.toml`, read as the engine reads it. */
const file = (repository: string, toml: string) => ({
  repository,
  file: Effect.runSync(
    parseMendToml(toml, ".mend/mend.toml").pipe(Effect.catch((error) => Effect.succeed(error))),
  ),
});

/** A recipe saved on the project, as Settings → Services keeps one. */
const saved = (name: string, cwd: string | null, depends: ReadonlyArray<string>) =>
  new ServiceRecipe({
    name,
    command: "pnpm start",
    port: 8080,
    protocol: "tcp",
    browserScheme: null,
    source: "project",
    shadowedBy: null,
    cwd: cwd === null ? null : RepoRelativePath.make(cwd),
    depends,
  });

const API = file(
  "api",
  `[service.server]
command = "pnpm dev"
port = 4000
browserScheme = "http"
cwd = "server"
depends = ["db"]
[service.db]
port = 5432
address = "docker"
[setup]
run = ["pnpm install", "pnpm db:migrate"]
inputs = ["pnpm-lock.yaml"]
[preview]
service = "server"
`,
);
const WEB = file(
  "web",
  `[service.web]
command = "pnpm dev"
port = 3000
browserScheme = "http"
depends = ["api/server"]
[setup]
run = ["pnpm install"]
[preview]
service = "web"
`,
);

describe("several repositories' .mend/mend.toml", () => {
  it("names each Service by its repository, in its directory, and keeps what it waits on", () => {
    const { recipes, refused } = acrossRepositories([API, WEB]);
    expect(refused).toEqual([]);
    expect(recipes.map(({ name, cwd, depends }) => [name, cwd, depends])).toEqual([
      ["api/server", "api/server", ["api/db"]],
      ["api/db", "api", []],
      ["web/web", "web", ["api/server"]],
    ]);
  });

  it("runs every setup in its own directory, and takes the first repository's preview", () => {
    const across = acrossRepositories([API, WEB]);
    expect(across.preview).toBe("api/server");
    expect(across.ignored.map(({ key }) => key)).toContain("web: preview");
    expect(across.setup?.inputs).toEqual(["api/pnpm-lock.yaml"]);
    expect(across.setup?.run).toEqual([
      "cd 'api' && { pnpm install\n}",
      "cd 'api' && { pnpm db:migrate\n}",
      "cd 'web' && { pnpm install\n}",
    ]);
  });

  it("refuses a file it cannot read, and no other's Services", () => {
    const across = acrossRepositories([file("api", "not toml ["), WEB]);
    expect(across.recipes.map(({ name }) => name)).toEqual(["web/web"]);
    expect(across.refused.map(({ key }) => key)).toEqual(["api/.mend/mend.toml"]);
  });

  it("runs the project's saved recipes where they ran while it had one repository", () => {
    const recipes = [
      saved("worker", null, ["db"]),
      saved("server", null, []),
      saved("storybook", "web/app", ["web"]),
    ];
    const across = projectRecipesAcross(recipes, ["api", "web"], acrossRepositories([API, WEB]));
    expect(
      across.map(({ name, cwd, depends, shadowedBy }) => [name, cwd, depends, shadowedBy]),
    ).toEqual([
      ["worker", "api", ["api/db"], null],
      ["server", "api", [], "file"],
      ["storybook", "web/app", ["web/web"], null],
    ]);
  });

  it("answers a dependency of the same repository under its bare name too", () => {
    const env = serviceProcessEnv({
      resources: {},
      recipe: {},
      port: 4000,
      previewUrl: null,
      dependencies: [
        { name: "api/db", host: "docker", port: 5432 },
        { name: "web/web", host: "127.0.0.1", port: 3000 },
      ],
      repository: "api",
      person: {},
    });
    expect(env).toMatchObject({
      MEND_SERVICE_API_DB_PORT: "5432",
      MEND_SERVICE_DB_PORT: "5432",
      MEND_SERVICE_WEB_WEB_PORT: "3000",
    });
    expect(env).not.toHaveProperty("MEND_SERVICE_WEB_PORT");
  });
});
