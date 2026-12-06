import {
  encodePreviewLabel,
  PreviewId,
  type ProjectId,
  type PreviewLabel,
  type ServiceId,
  type WorktreeId,
} from "@mend/domain";
import {
  Preview,
  ProjectPreview,
  PreviewView,
  resolvePreviewBinding,
  selectPreviewTarget,
} from "@mend/domain/workbench";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import { Context, Crypto, Effect, Layer, Schema } from "effect";

import { MendDB } from "../../client.ts";
import {
  agentSessions,
  previewControls,
  previews,
  projects,
  services,
  worktrees,
} from "../../schema/workbench.ts";
import {
  type PreviewGatewaySnapshot,
  PreviewReadError,
  type ProjectPreviewSelection,
} from "../previews.ts";
import { ProjectNotFoundError, projectListed } from "../projects.ts";
import { uniqueViolationConstraint } from "../unique-violation.ts";
import { WorktreeNotFoundError } from "../worktrees.ts";
import {
  type Reader,
  decodePreview,
  queryErrorsDie,
  queryErrorsFail,
  readGatewaySnapshots,
  readPreviews,
  targetsOf,
} from "./internal.ts";

const decodeProjectPreview = (row: typeof previews.$inferSelect) =>
  Effect.flatMap(decodePreview(row), (preview) =>
    Schema.decodeUnknownEffect(ProjectPreview)({ preview, targetMode: row.targetMode }).pipe(
      Effect.orDie,
    ),
  );

/** Previews and what they select: a worktree's kept previews and a project's fixed one, allocated and resolved, and the snapshot the gateway reads. */
export interface PreviewsRepoShape {
  /** Read the project's fixed identity and target without allocating or starting anything. */
  readonly projectPreview: (id: ProjectId) => Effect.Effect<ProjectPreview | null>;
  /** Allocate the project's address once; its target stays unchanged on subsequent declarations. */
  readonly ensureProject: (
    id: ProjectId,
    serviceName: string,
  ) => Effect.Effect<ProjectPreview, ProjectNotFoundError>;
  /** Persist an explicit target in this project and invalidate its previous forwards. */
  readonly useProject: (
    id: ProjectId,
    target: ProjectPreviewSelection,
  ) => Effect.Effect<ProjectPreview, ProjectNotFoundError | WorktreeNotFoundError>;
  readonly ensureForWorktree: (
    id: WorktreeId,
  ) => Effect.Effect<ReadonlyArray<PreviewView>, WorktreeNotFoundError>;
  /**
   * The worktree's previews as they are, allocating none: a browser Service with no preview yet
   * stays absent until a reader that may allocate (`ensureForWorktree`) gives it one. Empty for a
   * worktree that is gone.
   */
  /** A worktree's previews; a query that failed is `PreviewReadError`, never an empty list. */
  readonly readForWorktree: (
    id: WorktreeId,
  ) => Effect.Effect<ReadonlyArray<PreviewView>, PreviewReadError>;
  /** The kept preview of `serviceName` in the worktree, allocated now if it has none. */
  readonly ensureNamed: (
    id: WorktreeId,
    serviceName: string,
  ) => Effect.Effect<PreviewId, WorktreeNotFoundError>;
  readonly resolveByLabel: (label: PreviewLabel) => Effect.Effect<PreviewView | null>;
  readonly resolveById: (id: PreviewId) => Effect.Effect<PreviewView | null>;
  /** Current identities in one read, without resolving Service bindings. */
  readonly byIds: (ids: ReadonlyArray<PreviewId>) => Effect.Effect<ReadonlyMap<PreviewId, Preview>>;
  readonly byId: (id: PreviewId) => Effect.Effect<Preview | null, PreviewReadError>;
  readonly byLabel: (label: PreviewLabel) => Effect.Effect<Preview | null, PreviewReadError>;
  /** Both ordinary and fixed previews currently selecting this Service. */
  readonly previewsOfService: (id: ServiceId) => Effect.Effect<ReadonlyArray<PreviewId>>;
  /**
   * The kept preview of the Service's name in its session's worktree, only while its rule selects
   * this Service (binds it, or would resume it); never allocates one.
   */
  readonly previewOfService: (serviceId: ServiceId) => Effect.Effect<PreviewId | null>;
  /** What the gateway does with a request to the preview, read in one snapshot. */
  readonly gatewaySnapshot: (
    id: PreviewId,
  ) => Effect.Effect<PreviewGatewaySnapshot | null, PreviewReadError>;
  /** The same for many previews, all read in one snapshot; unknown ids are absent. */
  readonly gatewaySnapshots: (
    ids: ReadonlyArray<PreviewId>,
  ) => Effect.Effect<ReadonlyMap<PreviewId, PreviewGatewaySnapshot>, PreviewReadError>;
}

/** Previews and what they select: a worktree's kept previews and a project's fixed one, allocated and resolved, and the snapshot the gateway reads. */
export class PreviewsRepo extends Context.Service<PreviewsRepo, PreviewsRepoShape>()(
  "@mend/db/repos/previews/PreviewsRepo",
) {
  static readonly make: Effect.Effect<PreviewsRepoShape, never, MendDB | Crypto.Crypto> =
    Effect.gen(function* () {
      const db = yield* MendDB;
      const crypto = yield* Crypto.Crypto;
      const snapshot = <A, E>(read: (tx: Reader) => Effect.Effect<A, E>) =>
        db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
      const allocate = (id: WorktreeId, names: ReadonlyArray<string>) =>
        db
          .transaction((tx) =>
            Effect.gen(function* () {
              // Lock the parent first: a cascading project delete takes project then worktree.
              // Reversing that order can deadlock with the insert's project foreign-key check.
              const [parent] = yield* tx
                .select({ projectId: projects.id })
                .from(projects)
                .innerJoin(worktrees, and(projectListed, eq(worktrees.projectId, projects.id)))
                .where(eq(worktrees.id, id))
                .for("key share", { of: projects });
              const [worktree] = yield* tx
                .select({ id: worktrees.id })
                .from(worktrees)
                .where(eq(worktrees.id, id))
                .for("key share");
              if (parent === undefined || worktree === undefined) {
                return yield* new WorktreeNotFoundError({ id });
              }
              for (const name of names) {
                const bytes = yield* crypto.randomBytes(16).pipe(Effect.orDie);
                const previewId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
                yield* tx
                  .insert(previews)
                  .values({
                    id: PreviewId.make(previewId),
                    projectId: parent.projectId,
                    worktreeId: id,
                    serviceName: name,
                    label: encodePreviewLabel(bytes),
                  })
                  .onConflictDoNothing({
                    target: [previews.worktreeId, previews.serviceName],
                    where: sql`${previews.scope} = 'worktree'`,
                  });
              }
            }),
          )
          .pipe(
            Effect.retry({
              times: 2,
              while: (error) => uniqueViolationConstraint(error) === "previews_label_key",
            }),
          );
      const ensureForWorktree = Effect.fnUntraced(function* (id: WorktreeId) {
        const first = yield* snapshot((tx) => readPreviews(tx, id));
        if (first.unnamed.length === 0) return first.views;
        yield* allocate(id, first.unnamed);
        return (yield* snapshot((tx) => readPreviews(tx, id))).views;
      }, Effect.catchTags(queryErrorsDie));
      const readForWorktree = Effect.fnUntraced(
        function* (id: WorktreeId) {
          return (yield* snapshot((tx) => readPreviews(tx, id))).views;
        },
        Effect.catchTags({ ...queryErrorsFail, WorktreeNotFoundError: () => Effect.succeed([]) }),
      );
      const ensureNamed = Effect.fnUntraced(function* (id: WorktreeId, serviceName: string) {
        const kept = () =>
          db
            .select({ id: previews.id })
            .from(previews)
            .where(
              and(
                eq(previews.worktreeId, id),
                eq(previews.serviceName, serviceName),
                eq(previews.scope, "worktree"),
              ),
            )
            .pipe(Effect.map(([row]) => row?.id ?? null));
        const found = yield* kept();
        if (found !== null) return found;
        yield* allocate(id, [serviceName]);
        const allocated = yield* kept();
        if (allocated === null) return yield* new WorktreeNotFoundError({ id });
        return allocated;
      }, Effect.catchTags(queryErrorsDie));
      const resolveWhere = (where: SQL) =>
        snapshot((tx) =>
          Effect.gen(function* () {
            const [row] = yield* tx.select().from(previews).where(where).limit(1);
            if (row === undefined) return null;
            const preview = yield* decodePreview(row);
            const targets =
              preview.worktreeId === null ? [] : yield* targetsOf(tx, preview.worktreeId);
            return PreviewView.make({ preview, binding: resolvePreviewBinding(preview, targets) });
          }),
        );
      const resolveByLabel = Effect.fnUntraced(function* (label: PreviewLabel) {
        return yield* resolveWhere(eq(previews.label, label));
      }, Effect.catchTags(queryErrorsDie));
      const resolveById = Effect.fnUntraced(function* (id: PreviewId) {
        return yield* resolveWhere(eq(previews.id, id));
      }, Effect.catchTags(queryErrorsDie));
      const rowWhere = (where: SQL) =>
        db
          .select()
          .from(previews)
          .where(where)
          .limit(1)
          .pipe(
            Effect.mapError((cause) => new PreviewReadError({ cause })),
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.succeed(null) : decodePreview(row),
            ),
          );
      const byId = Effect.fnUntraced(function* (id: PreviewId) {
        return yield* rowWhere(eq(previews.id, id));
      });
      const byIds = Effect.fnUntraced(function* (ids: ReadonlyArray<PreviewId>) {
        if (ids.length === 0) return new Map<PreviewId, Preview>();
        const rows = yield* db
          .select()
          .from(previews)
          .where(inArray(previews.id, [...new Set(ids)]));
        const found = yield* Effect.forEach(rows, decodePreview);
        return new Map(found.map((preview) => [preview.id, preview]));
      }, Effect.orDie);
      const byLabel = Effect.fnUntraced(function* (label: PreviewLabel) {
        return yield* rowWhere(eq(previews.label, label));
      });
      const projectPreview = Effect.fnUntraced(function* (id: ProjectId) {
        const [row] = yield* db
          .select()
          .from(previews)
          .where(and(eq(previews.projectId, id), eq(previews.scope, "project")));
        return row === undefined ? null : yield* decodeProjectPreview(row);
      }, Effect.orDie);
      const ensureProject = Effect.fnUntraced(function* (id: ProjectId, serviceName: string) {
        return yield* db.transaction((tx) =>
          Effect.gen(function* () {
            const [project] = yield* tx
              .select({ id: projects.id })
              .from(projects)
              .where(and(eq(projects.id, id), projectListed))
              .for("key share");
            if (project === undefined) return yield* new ProjectNotFoundError({ projectId: id });
            const previewId = PreviewId.make(yield* crypto.randomUUIDv4().pipe(Effect.orDie));
            const label = encodePreviewLabel(yield* crypto.randomBytes(16).pipe(Effect.orDie));
            const [row] = yield* tx
              .insert(previews)
              .values({ id: previewId, projectId: id, scope: "project", serviceName, label })
              .onConflictDoUpdate({
                target: previews.projectId,
                targetWhere: sql`${previews.scope} = 'project'`,
                set: { serviceName },
              })
              .returning();
            if (row === undefined)
              return yield* Effect.die(new Error("project preview insert returned no row"));
            return yield* decodeProjectPreview(row);
          }),
        );
      }, Effect.catchTags(queryErrorsDie));
      const useProject = Effect.fnUntraced(function* (
        id: ProjectId,
        target: ProjectPreviewSelection,
      ) {
        return yield* db.transaction((tx) =>
          Effect.gen(function* () {
            const [project] = yield* tx
              .select({ id: projects.id })
              .from(projects)
              .where(and(eq(projects.id, id), projectListed))
              .for("key share");
            if (project === undefined) return yield* new ProjectNotFoundError({ projectId: id });
            if (target.worktreeId !== null) {
              const [worktree] = yield* tx
                .select({ id: worktrees.id })
                .from(worktrees)
                .where(and(eq(worktrees.id, target.worktreeId), eq(worktrees.projectId, id)))
                .for("key share");
              if (worktree === undefined)
                return yield* new WorktreeNotFoundError({ id: target.worktreeId });
            }
            const [before] = yield* tx
              .select()
              .from(previews)
              .where(and(eq(previews.projectId, id), eq(previews.scope, "project")))
              .for("update");
            if (before === undefined) return yield* new ProjectNotFoundError({ projectId: id });
            if (before.worktreeId === target.worktreeId && before.targetMode === target.mode)
              return yield* decodeProjectPreview(before);
            const [row] = yield* tx
              .update(previews)
              .set({ worktreeId: target.worktreeId, targetMode: target.mode })
              .where(eq(previews.id, before.id))
              .returning();
            if (row === undefined)
              return yield* Effect.die(
                new Error("project preview target disappeared under its lock"),
              );
            yield* tx
              .insert(previewControls)
              .values({ previewId: row.id, state: "automatic", revision: 1 })
              .onConflictDoUpdate({
                target: previewControls.previewId,
                set: { revision: sql`${previewControls.revision} + 1` },
              });
            yield* tx.execute(
              sql`SELECT pg_notify('mend_events', ${JSON.stringify({ type: "project", projectId: id })})`,
            );
            return yield* decodeProjectPreview(row);
          }),
        );
      }, Effect.catchTags(queryErrorsDie));
      const previewsOfService = Effect.fnUntraced(function* (serviceId: ServiceId) {
        return yield* snapshot((tx) =>
          Effect.gen(function* () {
            const rows = yield* tx
              .select({ preview: previews })
              .from(services)
              .innerJoin(agentSessions, eq(agentSessions.id, services.sessionId))
              .innerJoin(
                previews,
                and(
                  eq(previews.worktreeId, agentSessions.worktreeId),
                  eq(previews.serviceName, services.name),
                ),
              )
              .where(eq(services.id, serviceId));
            return yield* Effect.flatMap(
              Effect.forEach(rows, (row) =>
                Effect.gen(function* () {
                  const preview = yield* decodePreview(row.preview);
                  if (preview.worktreeId === null) return null;
                  const selected = selectPreviewTarget(
                    preview,
                    yield* targetsOf(tx, preview.worktreeId),
                  );
                  return selected.service?.id === serviceId ? preview.id : null;
                }),
              ),
              (ids) => Effect.succeed(ids.filter((id) => id !== null)),
            );
          }),
        );
      }, Effect.catchTags(queryErrorsDie));
      const previewOfService = (id: ServiceId) =>
        Effect.map(previewsOfService(id), (ids) => ids[0] ?? null);
      const gatewaySnapshots = Effect.fnUntraced(function* (ids: ReadonlyArray<PreviewId>) {
        return yield* snapshot((tx) => readGatewaySnapshots(tx, ids));
      }, Effect.catchTags(queryErrorsFail));
      const gatewaySnapshot = Effect.fnUntraced(function* (id: PreviewId) {
        return (yield* gatewaySnapshots([id])).get(id) ?? null;
      });
      return PreviewsRepo.of({
        projectPreview,
        ensureProject,
        useProject,
        ensureForWorktree,
        readForWorktree,
        ensureNamed,
        resolveByLabel,
        resolveById,
        byIds,
        byId,
        byLabel,
        previewsOfService,
        previewOfService,
        gatewaySnapshot,
        gatewaySnapshots,
      });
    });
  static readonly layer: Layer.Layer<PreviewsRepo, never, MendDB | Crypto.Crypto> = Layer.effect(
    this,
    this.make,
  );
}
