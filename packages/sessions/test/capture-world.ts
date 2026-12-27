import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  type CaptureChainsRepo,
  type CaptureSealsRepo,
  type CaptureSummariesRepo,
  type CaptureUploadAuthorityRepo,
  type CaptureRetentionRepo,
  type SessionHistoryRepo,
  FoldersRepo,
  ProjectNotFoundError,
  type ProjectRepositories,
  ProjectsRepo,
  ProjectSettingsRepo,
  ReferencesRepo,
  StoreRefConflictError,
  StoreRefsRepo,
  WorktreeNotFoundError,
  WorktreesRepo,
  type StoreRef,
} from "@mend/db";
import {
  memoryCheckouts,
  type MemoryPlace,
  projectRepositoriesTest,
  repositoriesOf,
} from "@mend/db/testing";
import { defaultWorkspaceImage } from "@mend/domain";
import { OrganizationId, ProjectId, ProjectRepositoryId, Sha, WorktreeId } from "@mend/domain";
import { Project, type ProjectRepository, Worktree } from "@mend/domain/workbench";
import {
  BlobStore,
  captureKeys,
  GitOpsRunner,
  RawBlobCache,
  packIdxKeyOf,
  sha256Hex,
  StoreConfig,
  StoreServicesLayer,
  type StoreServices,
} from "@mend/store";
import { Effect, Layer } from "effect";

import { CaptureChannel, CaptureUploadPolicy } from "../src/capture-channel.ts";
import { CaptureRemotes } from "../src/capture-remotes.ts";
import { CaptureSources } from "../src/capture-sources.ts";
import { CaptureGitVerifier } from "../src/capture-verify.ts";
import { makeMemoryCaptureStore } from "./capture-store-memory.ts";
import { makeHistoryMemory } from "./session-history-memory.ts";

/**
 * A capture-mode world for the sessions tests: a real bare project repository (git on disk,
 * as the Store expects), a directory bucket, the in-memory pointer store and store refs, and
 * the runner over them. Everything an executor would do is done by hand here with the same
 * pack and manifest rules sealantd follows.
 */

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.com",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.com",
  GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z",
  GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
};
export const sh = (cwd: string, args: ReadonlyArray<string>, input?: string) =>
  execFileSync("git", [...args], { cwd, env: gitEnv, input })
    .toString("utf8")
    .replace(/\n$/, "");

/** A bare project store with one `main` commit, laid out as `Store.adopt` lays it out. */
export const makeProjectRepo = (scratch: string, objectFormat: "sha1" | "sha256" = "sha1") => {
  const work = path.join(scratch, "work");
  fs.mkdirSync(work);
  sh(work, ["init", "-q", "-b", "main", `--object-format=${objectFormat}`]);
  fs.writeFileSync(path.join(work, "a.txt"), "one\ntwo\n");
  fs.writeFileSync(path.join(work, "keep.md"), "# keep\n");
  sh(work, ["add", "."]);
  sh(work, ["commit", "-q", "-m", "base"]);
  const storePath = path.join(scratch, "store", "fixture", "repo.git");
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  sh(scratch, ["clone", "-q", "--bare", work, storePath]);
  sh(storePath, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  return { work, storePath, baseSha: sh(storePath, ["rev-parse", "HEAD"]) };
};

/**
 * What an executor ships after editing the worktree: a commit on a scratch branch holding the
 * edited tree, packed incrementally against the base (self-contained, never thin), keyed by
 * sha256, with the worktree pseudo-ref naming that commit's tree.
 */
export const packEditedTree = (
  work: string,
  worktreeId: string,
  epoch: number,
  baseSha: string,
  edit: (dir: string) => void,
) => {
  sh(work, ["checkout", "-q", "-B", "scratch", baseSha]);
  edit(work);
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-q", "-m", "scratch edit", "--allow-empty"]);
  const commit = sh(work, ["rev-parse", "HEAD"]);
  const tree = sh(work, ["rev-parse", "HEAD^{tree}"]);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mend-edit-pack-"));
  const name = sh(
    work,
    ["pack-objects", "--revs", path.join(out, "p")],
    `${commit}\n^${baseSha}\n`,
  );
  const pack = new Uint8Array(fs.readFileSync(path.join(out, `p-${name}.pack`)));
  const idx = new Uint8Array(fs.readFileSync(path.join(out, `p-${name}.idx`)));
  fs.rmSync(out, { recursive: true, force: true });
  const key = captureKeys(worktreeId, epoch).pack(sha256Hex(pack));
  return {
    tree,
    key,
    objects: new Map<string, Uint8Array>([
      [key, pack],
      [packIdxKeyOf(key), idx],
    ]),
  };
};

const keyOf = (repositoryId: string, name: string) => `${repositoryId} ${name}`;

export const memoryStoreRefs = (
  /** Whose refs a worktree reads; every worktree's are the one project's unless a test says. */
  repositoryOf: (worktreeId: WorktreeId) => ProjectRepositoryId = () => REPOSITORY,
): Layer.Layer<StoreRefsRepo> => {
  // Rows live outside the layer so every build of it sees the same refs.
  const rows = new Map<string, StoreRef>();
  const mapOf = (repositoryId: ProjectRepositoryId) =>
    Object.fromEntries(
      [...rows.values()]
        .filter((row) => row.repositoryId === repositoryId)
        .map((row) => [row.name, row.sha]),
    );
  return Layer.sync(StoreRefsRepo, () => {
    return {
      list: (repositoryId) =>
        Effect.sync(() =>
          [...rows.values()]
            .filter((row) => row.repositoryId === repositoryId)
            .toSorted((a, b) => a.name.localeCompare(b.name)),
        ),
      get: (repositoryId, name) => Effect.sync(() => rows.get(keyOf(repositoryId, name)) ?? null),
      set: (repositoryId, name, sha, seenVersion) =>
        Effect.suspend(() => {
          const existing = rows.get(keyOf(repositoryId, name));
          if ((existing?.version ?? null) !== seenVersion) {
            return Effect.fail(new StoreRefConflictError({ repositoryId, name, seenVersion }));
          }
          const row: StoreRef = {
            repositoryId,
            name,
            sha,
            version: (existing?.version ?? 0) + 1,
            updatedAt: new Date(),
          };
          rows.set(keyOf(repositoryId, name), row);
          return Effect.succeed(row);
        }),
      remove: (repositoryId, name, seenVersion) =>
        Effect.suspend(() => {
          const existing = rows.get(keyOf(repositoryId, name));
          if (existing === undefined || existing.version !== seenVersion) {
            return Effect.fail(new StoreRefConflictError({ repositoryId, name, seenVersion }));
          }
          rows.delete(keyOf(repositoryId, name));
          return Effect.void;
        }),
      refsMap: (repositoryId) => Effect.sync(() => mapOf(repositoryId)),
      ofWorktree: (worktreeId) =>
        Effect.sync(() => {
          const repositoryId = repositoryOf(worktreeId);
          return { repositoryId, refs: mapOf(repositoryId) };
        }),
    };
  });
};

export const PROJECT = ProjectId.make("proj-cap");
/** The project's first repository, with the project's id as the database gives it. */
export const REPOSITORY = ProjectRepositoryId.make(PROJECT);

export const projectFor = (storePath: string, baseSha: string) =>
  new Project({
    id: PROJECT,
    name: "fixture",
    organizationId: OrganizationId.make("org-capture"),
    visibility: "shared",
    createdByUserId: null,
    originUrl: null,
    storePath,
    defaultBranch: "main",
    adoptedSha: Sha.make(baseSha),
    autoTour: "inherit",
    autoName: "inherit",
    autoLand: "inherit",
    autoSuggest: "inherit",
    backgroundSessions: "inherit",
    gitAuthMode: "mend-key",
    workspaceImage: defaultWorkspaceImage,
    applyDotfiles: true,
    defaultShellProfile: true,
    inheritUserSkills: true,
    hotSessions: 0,
    installCommand: null,
    installEnabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

export const projectsFor = (
  project: Project,
  later: ReadonlyArray<ProjectRepository> = [],
): Layer.Layer<ProjectsRepo | ProjectRepositories> =>
  Layer.mergeAll(
    Layer.succeed(ProjectsRepo, {
      forMember: () => Effect.die("not in test"),
      removedById: () => Effect.succeed(null),
      removedForOrganization: () => Effect.succeed([]),
      byScratchOwner: () => Effect.succeed(null),
      publishInitialized: () => Effect.die("not in test"),
      create: () => Effect.die("not in test"),
      listForOrganization: () => Effect.die("not in test"),
      setName: () => Effect.die("not in test"),
      setVisibility: () => Effect.die("not in test"),
      setCreatedBy: () => Effect.die("not in test"),
      byId: (id) =>
        id === project.id
          ? Effect.succeed(project)
          : Effect.fail(new ProjectNotFoundError({ projectId: id })),
      byName: () => Effect.succeed(null),
      listAll: () => Effect.succeed([project]),
    }),
    Layer.succeed(ProjectSettingsRepo, {
      setGitAuthMode: () => Effect.die("not in test"),
      featureMap: () => Effect.die("not in test"),
      featureMapsForProjects: () => Effect.succeed([]),
      featureFile: () => Effect.succeed(null),
      runningFeatureMaps: () => Effect.succeed([]),
      saveFeatureMap: () => Effect.die("not in test"),
      setWorkspaceImage: () => Effect.die("not in test"),
      setApplyDotfiles: () => Effect.die("not in test"),
      setNewWorktreesUseProjectResources: () => Effect.die("not in test"),
      setDefaultShellProfile: () => Effect.die("not in test"),
      setInheritUserSkills: () => Effect.die("not in test"),
      setHotSessions: () => Effect.die("not in test"),
      setInstallCommand: () => Effect.die("not in test"),
      setInstallEnabled: () => Effect.die("not in test"),
      setAutomation: () => Effect.die("not in test"),
      setAutoLand: () => Effect.die("not in test"),
    }),
  ).pipe((repos) =>
    projectRepositoriesTest(new Map([[project.id, later]])).pipe(Layer.provideMerge(repos)),
  );

export const worktreesFor = (
  rows: Map<string, Worktree>,
  repositories: ReadonlyArray<ProjectRepository> = [],
  places: Map<string, MemoryPlace> = new Map(),
): Layer.Layer<WorktreesRepo> => {
  const {
    place,
    placeOf: _placeOf,
    ...sets
  } = memoryCheckouts({
    rows,
    places,
    repositoriesOf: () => repositories,
  });
  return Layer.succeed(WorktreesRepo, {
    ...sets,
    setBranch: (id, branch) =>
      Effect.sync(() => {
        const old = rows.get(id);
        if (old) rows.set(id, new Worktree({ ...old, branch }));
      }),
    create: (input) => Effect.sync(() => place(input, new Date())),
    byId: (id) => {
      const found = rows.get(id);
      return found === undefined
        ? Effect.fail(new WorktreeNotFoundError({ id }))
        : Effect.succeed(found);
    },
    byName: (projectId, name) =>
      Effect.succeed(
        [...rows.values()].find((row) => row.projectId === projectId && row.name === name) ?? null,
      ),
    handoffPacks: () =>
      Effect.succeed(
        [...rows.values()].flatMap((row) => (row.handoff === null ? [] : [row.handoff.deltaPack])),
      ),
    byHandoffCheckpoint: (projectId, checkpoint) =>
      Effect.succeed(
        [...rows.values()].find(
          (row) => row.projectId === projectId && row.handoff?.checkpoint === checkpoint,
        ) ?? null,
      ),
    byDirectory: (projectId, directory) =>
      Effect.succeed(
        [...rows.values()].find(
          (row) => row.projectId === projectId && row.directory === directory,
        ) ?? null,
      ),
    listByIds: (ids) => Effect.succeed([...rows.values()].filter((row) => ids.includes(row.id))),
    setBase: () => Effect.void,
    remove: (id) =>
      Effect.sync(() => {
        rows.delete(id);
      }),
    changeOwnerOf: (id) => Effect.succeed(rows.get(id)?.changeOwnerUserId ?? null),
    nestedRepositories: () => Effect.succeed([]),
    newestLiveSessionId: () => Effect.succeed(null),
  });
};

export interface CaptureWorld {
  readonly history: ReturnType<typeof makeHistoryMemory>;
  readonly scratch: string;
  readonly storePath: string;
  readonly work: string;
  readonly baseSha: string;
  readonly project: Project;
  readonly worktrees: Map<string, Worktree>;
  /** Where each worktree row belongs, for the ones in a worktree of several repositories. */
  readonly places: Map<string, MemoryPlace>;
  readonly memory: ReturnType<typeof makeMemoryCaptureStore>;
  readonly blobRoot: string;
  /** The capture channel alone, over the world's store and bucket: build it fresh for a restart. */
  readonly channel: Layer.Layer<CaptureChannel>;
  /** Store, StoreConfig, BlobStore, the capture store repos, StoreRefsRepo, GitOpsRunner, CaptureChannel, ProjectsRepo, ProjectRepositories, WorktreesRepo, RawBlobCache. */
  readonly layer: Layer.Layer<
    | SessionHistoryRepo
    | StoreServices
    | StoreConfig
    | BlobStore
    | ProjectsRepo
    | ProjectRepositories
    | WorktreesRepo
    | CaptureChainsRepo
    | CaptureSealsRepo
    | CaptureSummariesRepo
    | CaptureUploadAuthorityRepo
    | CaptureRetentionRepo
    | StoreRefsRepo
    | GitOpsRunner
    | CaptureChannel
    | RawBlobCache
  >;
}

export const makeCaptureWorld = (
  options: {
    readonly sources?: Layer.Layer<CaptureSources>;
    /** The bucket, given the directory store's root: the directory store when absent. */
    readonly blobs?: (root: string) => Layer.Layer<BlobStore>;
    /** The project repository's object format: `sha1` when absent. */
    readonly objectFormat?: "sha1" | "sha256";
    /** Upload policy beyond the defaults. */
    readonly policy?: Partial<CaptureUploadPolicy["Service"]>;
    /** The project's repositories after its first, given the first's id and the scratch directory. */
    readonly later?: (scratch: string) => ReadonlyArray<ProjectRepository>;
  } = {},
): CaptureWorld => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mend-capture-world-"));
  const repo = makeProjectRepo(scratch, options.objectFormat);
  const project = projectFor(repo.storePath, repo.baseSha);
  const worktrees = new Map<string, Worktree>();
  const places = new Map<string, MemoryPlace>();
  const later = options.later?.(scratch) ?? [];
  const repositories = repositoriesOf(project, new Map([[project.id, later]]));
  const rowsLayer = worktreesFor(worktrees, repositories, places);
  const projectsLayer = projectsFor(project, later).pipe(Layer.provide(rowsLayer));
  const memory = makeMemoryCaptureStore((worktreeId) => worktrees.get(worktreeId)?.baseSha ?? null);
  const blobRoot = path.join(scratch, "blobs");
  const storeConfig = StoreConfig.layerFor(path.join(scratch, "store"));
  const store = StoreServicesLayer.pipe(Layer.provide(storeConfig));
  const blobs = options.blobs?.(blobRoot) ?? BlobStore.layerFs(blobRoot);
  const refs = memoryStoreRefs((id) => places.get(id)?.repositoryId ?? REPOSITORY);
  const runner = GitOpsRunner.layer.pipe(
    Layer.provide(store),
    Layer.provide(storeConfig),
    Layer.provide(blobs),
  );
  // Sources beside the worktree: the real publisher over whatever the world's project selected
  // (nothing, unless a test hands `options.sources` its own repositories).
  const sources =
    options.sources ??
    CaptureSources.layer.pipe(
      Layer.provide(Layer.mock(FoldersRepo, { listForProject: () => Effect.succeed([]) })),
      Layer.provide(Layer.mock(ReferencesRepo, { listForProject: () => Effect.succeed([]) })),
      Layer.provide(blobs),
    );
  const channel = CaptureChannel.layer.pipe(
    Layer.provide(CaptureGitVerifier.layer.pipe(Layer.provide(runner), Layer.provide(refs))),
    Layer.provide(memory.layer),
    Layer.provide(blobs),
    Layer.provide(
      options.policy === undefined
        ? CaptureUploadPolicy.layerDefaults
        : Layer.effect(
            CaptureUploadPolicy,
            Effect.map(CaptureUploadPolicy, (defaults) => ({ ...defaults, ...options.policy })),
          ).pipe(Layer.provide(CaptureUploadPolicy.layerDefaults)),
    ),
    Layer.provide(sources),
    Layer.provide(CaptureRemotes.layer.pipe(Layer.provide(projectsLayer))),
  );
  const history = makeHistoryMemory();
  const layer = Layer.mergeAll(
    history.layer,
    store,
    storeConfig,
    blobs,
    projectsLayer,
    rowsLayer,
    memory.layer,
    refs,
    runner,
    channel,
    RawBlobCache.layer.pipe(Layer.provide(storeConfig)),
  );
  return {
    history,
    scratch,
    storePath: repo.storePath,
    work: repo.work,
    baseSha: repo.baseSha,
    project,
    worktrees,
    places,
    memory,
    blobRoot,
    channel,
    layer,
  };
};

export const worktreeRowFor = (
  world: CaptureWorld,
  worktreeId: WorktreeId,
  branch: string,
): Worktree =>
  new Worktree({
    id: worktreeId,
    projectId: world.project.id,
    name: worktreeId,
    directory: worktreeId,
    branch,
    baseSha: Sha.make(world.baseSha),
    baseRef: "main",
    handoff: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  });

export const newWorktreeId = () => WorktreeId.make(`wt-${crypto.randomUUID().slice(0, 8)}`);
