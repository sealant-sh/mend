import { describe, expect, it } from "vitest";

import { architecturePrompt } from "./feature-architecture.ts";
import {
  applyFeatureMapArchitecture,
  applyFeatureMapSave,
  discoveryPrompt,
  restorePreviousFeatureMap,
} from "./feature-discovery.ts";
import { emptyFeatureMap, type FeatureMap, type MapFeature, type ReadAt } from "./feature-map.ts";
import {
  codePlace,
  type MapRepository,
  placedPath,
  rangeState,
  repositoriesGone,
  repositoryRanges,
  unplacedFiles,
} from "./feature-repositories.ts";

const sha = (digit: string) => digit.repeat(40);
const web: MapRepository = {
  id: "p-shop",
  name: "web",
  originUrl: "https://github.com/acme/web",
  defaultBranch: "main",
};
const api: MapRepository = {
  id: "r-api",
  name: "api",
  originUrl: "git@github.com:acme/api.git",
  defaultBranch: "develop",
};
const both = [web, api];
const commits = [
  { repository: web.id, name: "web", commit: sha("a") },
  { repository: api.id, name: "api", commit: sha("b") },
];
const at = { commit: sha("a"), commits };
const started = (repository: MapRepository, commit: string | null) => ({
  id: repository.id,
  name: repository.name,
  branch: repository.defaultBranch,
  commit,
});

const save = (map: FeatureMap, files: ReadonlyArray<string>, read: ReadAt) => {
  let next = 0;
  return applyFeatureMapSave(
    map,
    {
      mode: map.features.length === 0 ? "replace" : "update",
      ...(map.features[0] === undefined
        ? {
            features: [
              {
                name: "Refunds",
                description: "Refund an order.",
                evidence: { files, routes: [], services: [], verify: "Refund one." },
              },
            ],
          }
        : {
            updates: [
              {
                id: map.features[0].id,
                description: "Refund an order.",
                evidence: { files, routes: [], services: [], verify: "Refund one." },
              },
            ],
          }),
    },
    {
      sessionId: "00000000-0000-4000-8000-000000000001",
      ...read,
      uid: () => `00000000-0000-4000-8000-00000000010${next++}`,
      now: 1,
    },
  ).map;
};
const first = (map: FeatureMap): MapFeature => {
  const [feature] = map.features;
  if (feature === undefined) throw new Error("The map has no feature.");
  return feature;
};

describe("a file of a project with several repositories", () => {
  it.each([
    ["api:src/x.ts", "api:src/x.ts"],
    ["api:./src/x.ts", "api:src/x.ts"],
    ["api/src/x.ts", "api:src/x.ts"],
    ["/workspace/repo/api/src/x.ts", "api:src/x.ts"],
  ])("keeps %s in its repository", (written, kept) => {
    expect(placedPath(written, commits)).toBe(kept);
    expect(unplacedFiles([written], commits)).toEqual([]);
  });

  it("names the files that say no repository of the project", () => {
    expect(unplacedFiles(["src/x.ts", "sdk:src/x.ts", "web:src/x.ts"], commits)).toEqual([
      "src/x.ts",
      "sdk:src/x.ts",
    ]);
  });

  it("leaves a project of one repository alone, a folder named like it included", () => {
    expect(placedPath("web/src/x.ts", undefined)).toBe("web/src/x.ts");
    expect(unplacedFiles(["web/src/x.ts"], undefined)).toEqual([]);
  });
});

describe("where a file of the map opens", () => {
  it("opens in its own repository, at the commit read there", () => {
    expect(codePlace(both, at, "api:src/x.ts")).toEqual({
      words: "api:src/x.ts",
      repository: api,
      path: "src/x.ts",
      ref: sha("b"),
    });
  });

  it("opens a file saved before the project had several in the first repository", () => {
    expect(codePlace(both, { commit: sha("c") }, "src/x.ts")).toEqual({
      words: "src/x.ts",
      repository: web,
      path: "src/x.ts",
      ref: sha("c"),
    });
  });

  it("follows a repository renamed since, and shows the name it has now", () => {
    const place = codePlace([web, { ...api, name: "server" }], at, "api:src/x.ts");
    expect(place).toMatchObject({ words: "server:src/x.ts", path: "src/x.ts", ref: sha("b") });
    expect(place.repository?.id).toBe(api.id);
  });

  it("never opens a removed repository's file in another", () => {
    expect(codePlace([web], at, "api:src/x.ts")).toMatchObject({
      words: "api:src/x.ts",
      repository: null,
    });
    expect(codePlace([api], at, "src/x.ts").repository).toBeNull();
  });

  it("drops the repository's name once it is the only one", () => {
    expect(codePlace([web], at, "web:src/x.ts").words).toBe("src/x.ts");
  });

  it("falls back to the default branch where no commit was kept", () => {
    expect(codePlace(both, { commit: sha("c") }, "api:src/x.ts").ref).toBe("develop");
  });
});

describe("what an update reads", () => {
  it("compares each repository with its own commit, and reads a new one whole", () => {
    const sdk = { ...api, id: "r-sdk", name: "sdk" };
    const ranges = repositoryRanges({ reviewedCommit: sha("a"), reviewedCommits: commits }, [
      started(web, sha("a")),
      started(api, sha("d")),
      started(sdk, sha("e")),
    ]);
    expect(ranges.map(({ from }) => from)).toEqual([sha("a"), sha("b"), null]);
    expect(ranges.map(rangeState)).toEqual(["current", "moved", "new"]);
  });

  it("reads a map of one repository as the first one's", () => {
    const ranges = repositoryRanges({ reviewedCommit: sha("a") }, [
      started(web, null),
      started(api, sha("b")),
    ]);
    expect(ranges.map(rangeState)).toEqual(["unknown", "new"]);
  });

  it("finds the repositories that left the project", () => {
    expect(repositoriesGone({ reviewedCommits: commits }, [web]).map(({ name }) => name)).toEqual([
      "api",
    ]);
  });
});

describe("a map saved across repositories", () => {
  it("keeps each repository's commit, and the ones a feature is in", () => {
    const map = save(emptyFeatureMap, ["api/src/x.ts"], at);
    expect(map).toMatchObject({ reviewedCommit: sha("a"), reviewedCommits: commits });
    expect(first(map)).toMatchObject({
      repositories: [api.id],
      evidence: { files: ["api:src/x.ts"], commit: sha("a"), commits },
    });
  });

  it("puts back every repository's commit with the map before", () => {
    const later = {
      commit: sha("d"),
      commits: commits.map((each) => ({ ...each, commit: sha("d") })),
    };
    const updated = save(save(emptyFeatureMap, ["web:a.ts"], at), ["web:a.ts"], later);
    expect(updated.reviewedCommits).toEqual(later.commits);
    expect(restorePreviousFeatureMap(updated)).toMatchObject({
      reviewedCommit: sha("a"),
      reviewedCommits: commits,
    });
  });

  it("keeps no list of commits once the project is one repository again", () => {
    const map = save(save(emptyFeatureMap, ["web:a.ts"], at), ["a.ts"], { commit: sha("a") });
    expect(map.reviewedCommits).toBeUndefined();
    expect(first(map).evidence?.commits).toBeUndefined();
  });

  it("puts the files of an architecture in their repositories", () => {
    const map = applyFeatureMapArchitecture(
      save(emptyFeatureMap, ["web:a.ts"], at),
      {
        feature: "Refunds",
        schema: {
          schemaFile: "api/schema.sql",
          tables: [],
          queries: [
            { name: "all", file: "/workspace/repo/api/q.ts", tables: ["r"], access: "Reads" },
          ],
        },
      },
      { sessionId: "00000000-0000-4000-8000-000000000001", ...at, now: 1 },
    ).map;
    expect(first(map).architecture).toMatchObject({
      commits,
      schema: { schemaFile: "api:schema.sql", queries: [{ file: "api:q.ts" }] },
    });
  });
});

describe("what the agent is told", () => {
  const repositories = [started(web, sha("d")), started(api, sha("b"))];

  it("names every repository with its folder, branch and commit", () => {
    for (const prompt of [
      discoveryPrompt(emptyFeatureMap, { repositories }),
      architecturePrompt(
        emptyFeatureMap,
        first(save(emptyFeatureMap, ["web:a.ts"], at)),
        repositories,
      ),
    ]) {
      expect(prompt).toContain(`web: /workspace/repo/web, from branch main at ${sha("d")}`);
      expect(prompt).toContain(`api: /workspace/repo/api, from branch develop at ${sha("b")}`);
    }
  });

  it("gives an update the range of each repository", () => {
    const map = save(emptyFeatureMap, ["web:a.ts"], at);
    const prompt = discoveryPrompt(map, { mode: "update", repositories });
    expect(prompt).toContain(`web: ${sha("a")}..${sha("d")}`);
    expect(prompt).toContain(`api: ${sha("b")}..${sha("b")}, no new commits`);
  });

  it("says nothing of repositories to a project of one", () => {
    const map = save(emptyFeatureMap, ["a.ts"], { commit: sha("a") });
    for (const mode of ["replace", "update"] as const) {
      const prompt = discoveryPrompt(map, { mode, repositories: repositories.slice(0, 1) });
      expect(prompt).toBe(discoveryPrompt(map, { mode }));
      expect(prompt).not.toContain("<repository>");
    }
  });
});
