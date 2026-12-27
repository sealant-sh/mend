// A session of a project with several repositories (docs/adr/0032, phase 3): where its worktree's
// checkouts start, what its executor is planned with, and what a repository added later does.

import { execFileSync } from "node:child_process";

import { ProjectRepositoryId, SessionId, type WorktreeId } from "@mend/domain";
import {
  type HotWorkspace,
  Project,
  ProjectRepository,
  setOrdinalOf,
} from "@mend/domain/workbench";
import { it } from "@mend/test-ci/effect-vitest";
import type { CreateOptions, WorkspaceStopOptions } from "@sealant/sdk";
import { Effect } from "effect";
import { describe, expect } from "vitest";

import { MANIFEST_FEATURES } from "../src/capture-channel.ts";
import type { CaptureCompletionSeal } from "../src/capture-seals.ts";
import { standbyCheckoutAlias, standbyWorktreeAlias } from "../src/hot-pool.ts";
import { makeMemoryCaptureStore } from "./capture-store-memory.ts";
import {
  lifecycleLayer,
  memoryHotPool,
  memorySeals,
  shipHarnessCapture,
  until,
} from "./engine/capture-fixture.ts";
import { engineServices } from "./engine/engine-services.ts";
import {
  servedSocketApis,
  setup,
  setupSibling,
  withEngineEffect,
  type World,
} from "./engine/fixture.ts";

/** The fixture project's second repository, `web`, whose default branch is `trunk`. */
const withWeb = (world: World, tmp: string, project: Project) =>
  Effect.gen(function* () {
    if (project.originUrl === null) throw new Error("the fixture has no origin");
    const adopted = yield* setupSibling(tmp, world, "web", project.originUrl);
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync("git", [...args], { cwd: adopted.storePath })
        .toString()
        .trim();
    git("branch", "trunk", adopted.defaultBranch);
    git("symbolic-ref", "HEAD", "refs/heads/trunk");
    const web = new ProjectRepository({
      id: ProjectRepositoryId.make(adopted.id),
      projectId: project.id,
      name: "web",
      originUrl: null,
      storePath: adopted.storePath,
      defaultBranch: "trunk",
      adoptedSha: adopted.adoptedSha,
      gitAuthMode: "mend-key",
      installCommand: "echo web-install",
      position: 1,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    });
    return {
      web,
      alone: adopted,
      git,
      add: () => void world.laterRepositories.set(project.id, [web]),
    };
  });

const provision = (project: Project, base: string | null = null, name: string | null = null) =>
  Effect.gen(function* () {
    const engine = yield* engineServices;
    const session = yield* engine.sessionCreate.provision({
      projectId: project.id,
      harness: "codex",
      label: null,
      name,
      ownerUserId: "user-fixture",
      start: { kind: "base", base },
    });
    return { engine, session };
  });

/** A worktree's rows by the repository each is a checkout of; the root is `/`. */
const rowsOf = (world: World, worktreeId: WorktreeId) => {
  const setId = world.places.get(worktreeId)?.setId ?? worktreeId;
  return Object.fromEntries(
    [...world.worktrees.values()]
      .filter((row) => (world.places.get(row.id)?.setId ?? row.id) === setId)
      .map((row) => [
        world.places.get(row.id)?.repositoryId === null
          ? "/"
          : (world.places.get(row.id)?.repositoryId ?? row.projectId),
        row,
      ]),
  );
};

const FEATURES = { manifest_format: 2, manifest_features: [...MANIFEST_FEATURES, "repositories"] };

const apiOf = (world: World, sessionId: string) => {
  const session = [...world.sessions.values()].find(({ id }) => id === sessionId);
  const launch = session === undefined ? undefined : world.executorCreates.get(session.id);
  const served = session === undefined ? undefined : servedSocketApis.get(session.id);
  const api = launch === undefined ? served?.capture : served?.captureAs?.(launch);
  if (api === undefined) throw new Error("the session serves no capture routes");
  return api;
};

describe("a session across a project's repositories", () => {
  it.live("starts each checkout from the named branch where it is, else from its default", () => {
    const memory = makeMemoryCaptureStore();
    return withEngineEffect(
      (world, tmp) =>
        Effect.gen(function* () {
          const project = yield* setup(tmp, world);
          const { web, alone, git, add } = yield* withWeb(world, tmp, project);
          add();
          git("branch", "feat/checkout", "trunk");
          const { session } = yield* provision(project, "feat/checkout", "checkout");
          const rows = rowsOf(world, session.worktreeId);
          expect(Object.keys(rows).toSorted()).toEqual(["/", project.id, web.id].toSorted());
          expect(rows[project.id]?.baseRef).toBe("main");
          expect(rows[web.id]?.baseRef).toBe("feat/checkout");
          expect(new Set(Object.values(rows).map(({ branch }) => branch))).toEqual(
            new Set(["mend/checkout"]),
          );
          expect(session.worktreeId).toBe(rows[project.id]?.id);
          expect(world.sessions.get(session.id)?.rootWorktreeId).toBe(rows["/"]?.id);

          // The name is taken in the second repository alone: nothing of the worktree is left.
          yield* provision(alone, null, "taken");
          const before = world.worktrees.size;
          const taken = yield* provision(project, null, "taken").pipe(Effect.flip);
          expect(taken).toMatchObject({
            _tag: "WorktreeNameTakenError",
            message: expect.stringMatching(/^web: /),
          });
          expect(world.worktrees.size).toBe(before);
          world.laterRepositories.delete(project.id);
          yield* provision(project, null, "taken");
        }),
      { captured: memory, sealantLayer: lifecycleLayer([]) },
    );
  });

  it.live("plans the folder and every checkout, each under its own lease and worktree id", () => {
    const memory = makeMemoryCaptureStore();
    const created: Array<CreateOptions> = [];
    const spawned: Array<ReadonlyArray<string>> = [];
    const execCalls: Array<ReadonlyArray<string>> = [];
    return withEngineEffect(
      (world, tmp) =>
        Effect.gen(function* () {
          const project = yield* setup(tmp, world);
          const { web: repository, add } = yield* withWeb(world, tmp, project);
          add();
          const { engine, session } = yield* provision(project);
          yield* engine.launches.launch(session.id, ["codex"]);
          const rows = rowsOf(world, session.worktreeId);
          const [root, api, web] = [rows["/"], rows[project.id], rows[repository.id]];
          if (root === undefined || api === undefined || web === undefined)
            throw new Error("the worktree is missing a checkout");
          // The daemon asks for its plan by the worktree it is booted with.
          const source = created[0]?.source;
          expect(source?.kind === "capture" ? source.worktreeId : null).toBe(root.id);
          const routes = apiOf(world, session.id);

          const old = yield* routes
            .planGet({ worktree_id: null, epoch: 0, manifest_format: 2 })
            .pipe(Effect.flip);
          expect([old.status, old.reason]).toEqual([409, "manifest-features"]);

          const plan = yield* routes.planGet({ worktree_id: root.id, epoch: 0, ...FEATURES });
          expect(plan.worktree_id).toBe(root.id);
          expect(plan.head?.manifest.sections.git).toMatchObject({ packs: [], refs: {}, head: "" });
          expect(
            plan.repositories?.map((entry) => [entry.name, entry.path, entry.worktree_id]),
          ).toEqual([
            ["fixture", "/workspace/repo/fixture", api.id],
            ["web", "/workspace/repo/web", web.id],
          ]);
          for (const row of [root, api, web])
            expect(memory.leases.get(row.id)?.executorId, row.directory).toBe(session.id);

          // Every checkout's calls are taken under its own id, and nobody else's are.
          for (const entry of [plan, ...(plan.repositories ?? [])])
            yield* routes.heartbeat({ worktree_id: entry.worktree_id, epoch: entry.epoch });
          const stranger = yield* routes
            .heartbeat({ worktree_id: "wt-somebody-else", epoch: plan.epoch })
            .pipe(Effect.flip);
          expect(stranger.reason).toBe("wrong-worktree");

          // The note and each repository's install, before the agent starts in the folder.
          const scripts = execCalls.map((argv) => argv.join(" "));
          expect(scripts.some((script) => script.includes("mend-worktree-note"))).toBe(true);
          const install = scripts.find((script) => script.includes("echo web-install"));
          expect(install).toBeDefined();
        }),
      {
        captured: memory,
        sealantLayer: lifecycleLayer(created, {
          spawned,
          execCalls,
          captureOps: {
            exec: (argv) =>
              (argv[2] ?? "").startsWith("uname -s; uname -m;")
                ? { exitCode: 0, stdout: "Linux\nx86_64\nldd (GNU libc) 2.39\n", stderr: "" }
                : undefined,
          },
        }),
      },
    );
  });

  it.live("gives a worktree made before a repository its checkout at the next launch", () => {
    const memory = makeMemoryCaptureStore();
    return withEngineEffect(
      (world, tmp) =>
        Effect.gen(function* () {
          const project = yield* setup(tmp, world);
          const { web, add } = yield* withWeb(world, tmp, project);
          const { engine, session } = yield* provision(project, null, "early");
          expect(Object.keys(rowsOf(world, session.worktreeId))).toEqual([project.id]);
          add();
          yield* engine.launches.launch(session.id, ["codex"]);
          const rows = rowsOf(world, session.worktreeId);
          expect(rows[web.id]).toMatchObject({ branch: "mend/early", baseRef: "trunk" });
          expect(world.sessions.get(session.id)?.rootWorktreeId).toBe(rows["/"]?.id);
          const log = yield* world.launchLog.launchLogOf(session.id);
          expect(log.map(({ words }) => words)).toContainEqual(expect.stringContaining("web"));
          const plan = yield* apiOf(world, session.id).planGet({
            worktree_id: null,
            epoch: 0,
            ...FEATURES,
          });
          expect(plan.repositories?.map(({ name }) => name)).toEqual(["fixture", "web"]);
        }),
      { captured: memory, sealantLayer: lifecycleLayer([]) },
    );
  });

  for (const sealed of ["every repository", "all but one"] as const) {
    it.live(
      `${sealed} sealed: a stop ${sealed === "every repository" ? "says its work is saved" : "never says so"}`,
      () => {
        const memory = makeMemoryCaptureStore();
        const records = new Map<string, CaptureCompletionSeal>();
        const stopOptions: Array<WorkspaceStopOptions | undefined> = [];
        return withEngineEffect(
          (world, tmp) =>
            Effect.gen(function* () {
              const project = yield* setup(tmp, world);
              const { web, add } = yield* withWeb(world, tmp, project);
              add();
              const { engine, session } = yield* provision(project);
              yield* engine.launches.launch(session.id, ["codex"]);
              yield* apiOf(world, session.id).planGet({ worktree_id: null, epoch: 0, ...FEATURES });
              const rows = rowsOf(world, session.worktreeId);
              for (const [repository, { id }] of Object.entries(rows)) {
                if (sealed === "all but one" && repository === web.id) continue;
                const epoch = memory.leases.get(id)?.epoch ?? 0;
                const built = yield* shipHarnessCapture(tmp, memory, id, epoch, id, "final");
                records.set(`${id}:${epoch}`, {
                  worktreeId: id,
                  epoch,
                  executorId: world.executorLaunches.get(session.id)?.launchId ?? "",
                  captureId: built.id,
                  n: built.manifest.n,
                  sealedAt: new Date(),
                });
              }
              yield* engine.launches.stop(session.id);
              const settled = () =>
                sealed === "every repository"
                  ? stopOptions.length > 0
                  : world.sessions.get(session.id)?.captureNotSavedAt != null;
              yield* until(settled, "the stop to settle");
              expect(stopOptions.some((options) => options?.completion !== undefined)).toBe(
                sealed === "every repository",
              );
            }),
          {
            captured: memory,
            seals: memorySeals(records),
            drainPolicy: { stallSeconds: 0 },
            sealantLayer: lifecycleLayer([], {
              captureOps: {
                stopOptions,
                resourceId: () => "container-7f3a",
                finalCompletion: "unreported",
              },
            }),
          },
        );
      },
    );
  }

  it.live("plans a standby with every repository from its first boot", () => {
    const pool = memoryHotPool();
    return withEngineEffect(
      (world, tmp) =>
        Effect.gen(function* () {
          const project = yield* setup(tmp, world);
          const { web, add } = yield* withWeb(world, tmp, project);
          add();
          world.projects.set(project.id, new Project({ ...project, hotSessions: 1 }));
          world.recentOwners = ["user-fixture"];
          const engine = yield* engineServices;
          yield* engine.maintenance.reconcileHotSessions(project.id);
          yield* until(() => pool.entries.some(({ status }) => status === "ready"), "a standby");
          const [standby] = pool.entries;
          if (standby === undefined) throw new Error("no standby");
          const routes = servedSocketApis.get(SessionId.make(standby.id))?.capture;
          if (routes === undefined) throw new Error("the standby serves no capture routes");
          const alias = standbyWorktreeAlias(standby.id);
          const plan = yield* routes.planGet({ worktree_id: null, epoch: 0, ...FEATURES });
          expect([plan.worktree_id, plan.head?.manifest.sections.git.head]).toEqual([alias, ""]);
          expect(plan.repositories?.map(({ name, worktree_id }) => [name, worktree_id])).toEqual([
            ["fixture", standbyCheckoutAlias(standby.id, project.id)],
            ["web", standbyCheckoutAlias(standby.id, web.id)],
          ]);
          const old = yield* routes
            .planGet({ worktree_id: null, epoch: 0, manifest_format: 2 })
            .pipe(Effect.flip);
          expect(old.reason).toBe("manifest-features");
        }),
      {
        captured: makeMemoryCaptureStore(),
        hotWorkspacesLayer: pool.layer,
        sealantLayer: lifecycleLayer([]),
      },
    );
  });

  for (const web of ["materialised", "failed"] as const) {
    it.live(
      `launches ${web === "failed" ? "cold when one repository's part of a claimed standby fails" : "on a claimed standby once every repository is laid out"}`,
      () => {
        const pool = memoryHotPool();
        const created: Array<CreateOptions> = [];
        let standby: HotWorkspace | undefined;
        return withEngineEffect(
          (world, tmp) =>
            Effect.gen(function* () {
              const project = yield* setup(tmp, world);
              const { add } = yield* withWeb(world, tmp, project);
              add();
              world.projects.set(project.id, new Project({ ...project, hotSessions: 1 }));
              world.recentOwners = ["user-fixture"];
              const engine = yield* engineServices;
              yield* engine.maintenance.reconcileHotSessions(project.id);
              yield* until(
                () => pool.entries.some(({ status }) => status === "ready"),
                "a standby",
              );
              standby = pool.entries[0];
              const { session } = yield* provision(project);
              // No other standby takes this one\'s place while the launch is counted.
              world.projects.set(project.id, project);
              yield* engine.launches.launch(session.id, ["codex"]);
              expect(session.id).toBe(standby?.id);
              const rows = rowsOf(world, session.worktreeId);
              expect(world.sessions.get(session.id)?.rootWorktreeId).toBe(rows["/"]?.id);
              // The standby's own boot, and the cold launch's when it could not be used.
              expect(created).toHaveLength(web === "failed" ? 2 : 1);
            }),
          {
            captured: makeMemoryCaptureStore(),
            hotWorkspacesLayer: pool.layer,
            sealantLayer: lifecycleLayer(created, {
              captureOps: {
                replan: () =>
                  Effect.gen(function* () {
                    const id = standby === undefined ? null : SessionId.make(standby.id);
                    const api = id === null ? undefined : servedSocketApis.get(id)?.capture;
                    if (api === undefined) throw new Error("the claimed standby serves no routes");
                    const plan = yield* api
                      .planGet({ worktree_id: null, epoch: 0, ...FEATURES })
                      .pipe(Effect.orDie);
                    return {
                      worktreeId: plan.worktree_id,
                      epoch: plan.epoch,
                      filesWritten: 0,
                      bytesWritten: 0,
                      filesSkipped: 0,
                      bytesSkipped: 0,
                      removed: 0,
                      unchanged: false,
                      repositories: (plan.repositories ?? []).map((entry) => ({
                        name: entry.name,
                        path: entry.path,
                        worktreeId: entry.worktree_id,
                        epoch: entry.epoch,
                        outcome: entry.name === "web" ? web : "materialised",
                      })),
                    };
                  }),
              },
            }),
          },
        );
      },
    );
  }

  it.live("takes a checkpoint in every repository at one moment, a late one from its base", () => {
    const memory = makeMemoryCaptureStore();
    return withEngineEffect(
      (world, tmp) =>
        Effect.gen(function* () {
          const project = yield* setup(tmp, world);
          const { web, add } = yield* withWeb(world, tmp, project);
          const { engine, session } = yield* provision(project, null, "early");
          const moments = (repository: string) => {
            const id = rowsOf(world, session.worktreeId)[repository]?.id;
            return world.checkpoints
              .filter(({ worktreeId }) => worktreeId === id)
              .map((each) => [each.ordinal, setOrdinalOf(each), each.trigger]);
          };
          // Alone, its own count is the worktree's.
          yield* engine.changes.checkpointNow(session.id, "user-mark");
          expect(moments(project.id).every(([own, across]) => own === across)).toBe(true);
          add();
          yield* engine.launches.launch(session.id, ["codex"]);
          expect(moments(web.id)[0]).toEqual([0, 0, "session-start"]);
          const [own, late] = [moments(project.id).length, moments(web.id).length];
          expect(late).toBeLessThan(own);
          const taken = yield* engine.changes.checkpointNow(session.id, "user-mark");
          // The answer is the session's own checkout's.
          expect(taken.worktreeId).toBe(session.worktreeId);
          expect(moments(project.id).slice(own)).toEqual([[own, own, "user-mark"]]);
          expect(moments(web.id).slice(late)).toEqual([[late, own, "user-mark"]]);
          // Each repository's change has moved to it.
          for (const id of [project.id, web.id]) {
            const row = rowsOf(world, session.worktreeId)[id];
            const change = row === undefined ? undefined : world.changes.get(row.id);
            expect(change?.headSha, id).toBe(
              world.checkpoints.findLast(({ worktreeId }) => worktreeId === row?.id)?.sha,
            );
            expect(change?.sessionId, id).toBe(session.id);
          }
        }),
      { captured: memory, sealantLayer: lifecycleLayer([]) },
    );
  });
});
