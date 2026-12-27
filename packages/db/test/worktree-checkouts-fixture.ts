import { type ProjectId, ProjectRepositoryId, WorktreeId, WorktreeSetId } from "@mend/domain";
import {
  type Change,
  ProjectRepository,
  Worktree,
  type WorktreeCheckouts,
} from "@mend/domain/workbench";
import { Effect } from "effect";

import type { RepositoryChange } from "../src/repos/worktree-changes.ts";
import {
  type NewWorktreeRow,
  WorktreeNotFoundError,
  type WorktreesRepo,
} from "../src/repos/worktrees.ts";

type Rows = Map<string, Worktree>;

/** Where each row belongs, for the rows that are not a set and a first repository of their own. */
export interface MemoryPlace {
  readonly setId: WorktreeSetId;
  /** Null: the set's root. */
  readonly repositoryId: ProjectRepositoryId | null;
}

/**
 * The worktree rows of a test held in a map, with their sets: the part of `WorktreesRepo` that
 * knows a project may have several repositories. A row nobody placed is its own set's checkout of
 * the project's first repository, as the database places an older server's.
 */
export const memoryCheckouts = (input: {
  readonly rows: Rows;
  readonly places: Map<string, MemoryPlace>;
  readonly repositoriesOf: (projectId: ProjectId) => ReadonlyArray<ProjectRepository>;
  /** The session rows' half of `ensureRoot` and `handOver`. */
  readonly onRoot?: (setId: WorktreeSetId, rootId: WorktreeId) => void;
  readonly onHandOver?: (from: WorktreeId, to: Worktree) => void;
}) => {
  const { rows, places } = input;
  const placeOf = (row: Worktree): MemoryPlace =>
    places.get(row.id) ?? {
      setId: WorktreeSetId.make(row.id),
      repositoryId: input.repositoriesOf(row.projectId)[0]?.id ?? null,
    };
  const setRows = (setId: WorktreeSetId) =>
    [...rows.values()].filter((row) => placeOf(row).setId === setId);
  const positionOf = (row: Worktree) =>
    input
      .repositoriesOf(row.projectId)
      .findIndex((repository) => repository.id === placeOf(row).repositoryId);
  const checkoutsIn = (setId: WorktreeSetId) =>
    setRows(setId)
      .filter((row) => placeOf(row).repositoryId !== null)
      .toSorted((a, b) => positionOf(a) - positionOf(b));
  const rootIn = (setId: WorktreeSetId) =>
    setRows(setId).find((row) => placeOf(row).repositoryId === null) ?? null;
  const setIdOf = (id: WorktreeId) =>
    Effect.suspend(() => {
      const row = rows.get(id);
      return row === undefined
        ? Effect.fail(new WorktreeNotFoundError({ id }))
        : Effect.succeed(placeOf(row).setId);
    });
  /** Stores a new row, in its set when it joins one. The row there already is answered instead. */
  const place = (values: NewWorktreeRow, at: Date): Worktree => {
    const { repositoryId, setId, ...own } = values;
    const sibling = setId === undefined ? undefined : checkoutsIn(setId)[0];
    const there =
      setId === undefined
        ? undefined
        : setRows(setId).find((row) => placeOf(row).repositoryId === repositoryId);
    if (there !== undefined) return there;
    const worktree = new Worktree({
      ...own,
      ...(sibling === undefined
        ? {}
        : {
            name: sibling.name,
            sessionRuntime: sibling.sessionRuntime,
            accessPolicy: sibling.accessPolicy,
            usesProjectResources: sibling.usesProjectResources,
            changeOwnerUserId: sibling.changeOwnerUserId,
            changeOwnerProven: sibling.changeOwnerProven,
          }),
      createdAt: at,
      updatedAt: at,
    });
    for (const row of rows.values())
      if (row.projectId === worktree.projectId && row.directory === worktree.directory)
        throw new Error(`worktrees_project_directory_key: ${worktree.directory}`);
    rows.set(worktree.id, worktree);
    if (setId !== undefined || repositoryId !== undefined)
      places.set(worktree.id, {
        setId: setId ?? WorktreeSetId.make(worktree.id),
        repositoryId: repositoryId ?? placeOf(worktree).repositoryId,
      });
    return worktree;
  };
  const listForProject: WorktreesRepo["Service"]["listForProject"] = (projectId) =>
    Effect.sync(() =>
      [...rows.values()].filter((row) => {
        const { setId, repositoryId } = placeOf(row);
        return (
          row.projectId === projectId &&
          repositoryId !== null &&
          checkoutsIn(setId)[0]?.id === row.id
        );
      }),
    );
  return {
    place,
    placeOf,
    listForProject,
    listEveryForProject: (projectId) =>
      Effect.sync(() => [...rows.values()].filter((row) => row.projectId === projectId)),
    listForRepository: (repositoryId) =>
      Effect.sync(() =>
        [...rows.values()].filter((row) => placeOf(row).repositoryId === repositoryId),
      ),
    checkoutsOf: (id) =>
      Effect.map(setIdOf(id), (setId) => ({
        setId,
        rootId: rootIn(setId)?.id ?? null,
        checkouts: checkoutsIn(setId).flatMap((worktree) => {
          const repository = input
            .repositoriesOf(worktree.projectId)
            .find((row) => row.id === placeOf(worktree).repositoryId);
          return repository === undefined ? [] : [{ worktree, repository }];
        }),
      })),
    ensureRoot: (id) =>
      Effect.map(setIdOf(id), (setId) => {
        const existing = rootIn(setId);
        if (existing !== null) return existing.id;
        const first = checkoutsIn(setId)[0];
        if (first === undefined) throw new Error(`worktree set ${setId} has no checkout`);
        const root = new Worktree({
          ...first,
          id: WorktreeId.make(crypto.randomUUID()),
          directory: `root-${setId}`,
          handoff: null,
        });
        rows.set(root.id, root);
        places.set(root.id, { setId, repositoryId: null });
        input.onRoot?.(setId, root.id);
        return root.id;
      }),
    handOver: (from, to) =>
      Effect.sync(() => {
        const next = rows.get(to);
        if (next !== undefined) input.onHandOver?.(from, next);
      }),
  } satisfies Partial<WorktreesRepo["Service"]> & {
    readonly place: unknown;
    readonly placeOf: unknown;
  };
};

/** `checkoutsOf` of a worktree of one repository, for a test that mocks the rest of the repo. */
export const oneCheckout = (worktree: Worktree): WorktreeCheckouts => ({
  setId: WorktreeSetId.make(worktree.id),
  rootId: null,
  checkouts: [
    {
      worktree,
      repository: new ProjectRepository({
        id: ProjectRepositoryId.make(worktree.projectId),
        projectId: worktree.projectId,
        name: "repository",
        originUrl: null,
        storePath: `/store/${worktree.projectId}/repo.git`,
        defaultBranch: "main",
        adoptedSha: null,
        gitAuthMode: "mend-key",
        installCommand: null,
        position: 0,
        createdAt: worktree.createdAt,
        updatedAt: worktree.updatedAt,
      }),
    },
  ],
});

/** `acrossWorktree` of a worktree of one repository: its change and nothing beside it. */
export const oneChange = (change: Change | null | undefined): ReadonlyArray<RepositoryChange> =>
  change === null || change === undefined
    ? []
    : [
        {
          change,
          repositoryId: ProjectRepositoryId.make(change.projectId),
          name: null,
          baseRef: "main",
        },
      ];
