import {
  ResourcesRepo,
  ResourceOwnDatabasesRepo,
  type StoredResourceInstance,
  type StoredResourceIdentity,
  UsersRepo,
  WorktreesRepo,
  ResourceDefinitionRefusedError,
} from "@mend/db";
import type { ProjectId, SessionId, WorktreeId } from "@mend/domain";
import {
  ResourceRefusal,
  type ProjectTenancy,
  type ResourceAct,
  resourceActRefusal,
  type ResourceControlled,
  type ResourceSelectionEntry,
  resourceSpecDigest,
  resourceStatusLine,
  type Viewer,
  type WorktreeChoice,
  type ResourceLevel,
  type ResourceStartOptions,
  type ResourceStopOptions,
  type ResourceStarted,
  resourceDefinitionRefusals,
  envCollisionRefusals,
  changesWhatOwnIs,
  resourceBindings,
  choiceInEffect,
  resourceEnvPrefix,
  changedResourceEnvNames,
  resourceSwitchMessage,
} from "@mend/domain/workbench";
import { Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { ResourceDatabases } from "./databases.ts";
import {
  ImageFailureReason,
  imageRefusalClause,
  imageRefusalLine,
  type ImageResolutionError,
  ResourceImageResolver,
} from "./image-resolver.ts";
import { type InstanceObserved, relinkLines, ResourceRuntime } from "./runtime.ts";
import { WorktreeServiceRestarts } from "./service-restarts.ts";
import { ResourceTableReads, tablesOf } from "./worktree-tables.ts";

/** A project as the resource rules read it. */ export type ResourceProject = ProjectTenancy & {
  readonly id: ProjectId;
};

/** The act was refused, in the words `resourceActRefusal` gives. */
export class ResourceActRefusedError extends Schema.TaggedError<ResourceActRefusedError>()(
  "ResourceActRefusedError",
  { message: Schema.String },
) {}

/**
 * The image could not be pinned: `message` is the line, `@db · image postgres:17 · … · not
 * added`, and `refusal` its `image` key with the clause after it.
 */
export class ResourceImageRefusedError extends Schema.TaggedError<ResourceImageRefusedError>()(
  "ResourceImageRefusedError",
  {
    name: Schema.String,
    refusal: ResourceRefusal,
    message: Schema.String,
    reason: ImageFailureReason,
  },
) {}

/** Mend remembers no resource by this name. */
export class ResourceNameNotFoundError extends Schema.TaggedError<ResourceNameNotFoundError>()(
  "ResourceNameNotFoundError",
  { name: Schema.String },
) {}

/** A worktree resource runs one instance per worktree, so an act on it names the worktree. */
export class ResourceWorktreeNeededError extends Schema.TaggedError<ResourceWorktreeNeededError>()(
  "ResourceWorktreeNeededError",
  { name: Schema.String, message: Schema.String },
) {}

/** A reset that did not happen, in a status line's words. */
export class ResourceNotResetError extends Schema.TaggedError<ResourceNotResetError>()(
  "ResourceNotResetError",
  { name: Schema.String, message: Schema.String },
) {}

/** A reader's clock, for the status lines a reply carries. */
export interface ReaderClock {
  readonly now: Date;
  readonly timeZone: string;
}

/** Resource operations authenticated at their common application boundary. */ /** A person's acts on a project's resource instances: choose, start, stop, remove and reset. */
export interface ResourcesShape {
  readonly remove: (
    project: ResourceProject,
    viewer: Viewer,
    name: string,
    options: { readonly level: ResourceLevel; readonly worktreeId: WorktreeId | null },
  ) => Effect.Effect<
    { readonly statusLine: string },
    ResourceActRefusedError | ResourceNameNotFoundError
  >;
  readonly use: (
    project: ResourceProject,
    viewer: Viewer,
    worktreeId: WorktreeId,
    name: string,
    mode: WorktreeChoice,
    clock: ReaderClock,
    except?: SessionId,
  ) => Effect.Effect<ResourceSelectionEntry, ResourceActRefusedError | ResourceNameNotFoundError>;
  readonly reset: (
    project: ResourceProject,
    viewer: Viewer,
    name: string,
    worktreeId: WorktreeId,
    target: "shared" | "own" | null,
    clock: ReaderClock,
  ) => Effect.Effect<
    { readonly statusLine: string },
    ResourceActRefusedError | ResourceNameNotFoundError | ResourceNotResetError
  >;
  readonly start: (
    project: ResourceProject,
    viewer: Viewer,
    name: string,
    options: ResourceStartOptions,
    clock: ReaderClock,
    except?: SessionId,
  ) => Effect.Effect<
    ResourceStarted,
    ResourceActRefusedError | ResourceDefinitionRefusedError | ResourceImageRefusedError
  >;
  readonly stop: (
    project: ResourceProject,
    viewer: Viewer,
    name: string,
    options: ResourceStopOptions,
    clock: ReaderClock,
  ) => Effect.Effect<ResourceControlled, ResourceActRefusedError | ResourceNameNotFoundError>;
}

const makeResources: Effect.Effect<ResourcesShape, never, ResourcesNeeds> = Effect.gen(
  function* () {
    const repo = yield* ResourcesRepo;
    const ownDatabases = yield* ResourceOwnDatabasesRepo;
    const worktrees = yield* WorktreesRepo;
    const tableReads = yield* ResourceTableReads;
    const images = yield* ResourceImageResolver;
    const runtime = yield* ResourceRuntime;
    const databases = yield* ResourceDatabases;
    const restarts = yield* WorktreeServiceRestarts;
    const users = yield* UsersRepo;
    /** A person's name as the status line says who stopped an instance; the id when unknown. */
    const nameOf = (id: string) =>
      users.byIds([id]).pipe(Effect.map((found) => found[0]?.name ?? id));
    const mayChoose = (project: ResourceProject, viewer: Viewer, worktreeId: WorktreeId) =>
      worktrees
        .changeOwnerOf(worktreeId)
        .pipe(
          Effect.flatMap((changeOwner) => decide(project, viewer, { kind: "use", changeOwner })),
        );
    const instanceAt = (projectId: ProjectId, name: string, worktreeId: WorktreeId | null) =>
      repo
        .listForProject(projectId)
        .pipe(
          Effect.map(
            (instances) =>
              instances.find((row) => row.spec.name === name && row.worktreeId === worktreeId) ??
              null,
          ),
        );
    const named = (projectId: ProjectId, name: string) =>
      repo
        .byName(projectId, name)
        .pipe(
          Effect.flatMap((row) =>
            row === null
              ? Effect.fail(new ResourceNameNotFoundError({ name }))
              : Effect.succeed(row),
          ),
        );
    const effective = (
      projectId: ProjectId,
      worktreeId: WorktreeId,
      resourceId: StoredResourceInstance["id"],
    ) =>
      repo
        .bindingRows(projectId, worktreeId)
        .pipe(
          Effect.map((rows) =>
            choiceInEffect(
              rows.selections.find((row) => row.resourceId === resourceId)?.mode ?? null,
              rows.usesProjectResources,
            ),
          ),
        );
    const applyChoice = Effect.fn("Resources.applyChoice")(function* (
      project: ResourceProject,
      viewer: Viewer,
      worktreeId: WorktreeId,
      definition: Pick<StoredResourceIdentity, "id" | "name">,
      mode: WorktreeChoice,
      from: WorktreeChoice,
      beforeEnv: Readonly<Record<string, string>>,
      except: SessionId | null,
    ) {
      const selection = yield* repo
        .setSelection(project.id, worktreeId, definition.id, mode, viewer.userId)
        .pipe(
          Effect.mapError((error) =>
            refused(
              error._tag === "ResourceSelectionRefusedError"
                ? error.refusal.message
                : "resource is gone",
            ),
          ),
        );
      const linked = relinkLines(yield* runtime.relink(project.id));
      if (from === mode)
        return { selection, message: linked.length === 0 ? null : linked.join("\n") };
      const afterEnv = (yield* runtime.envOf(project.id, worktreeId)).env;
      const prefix = resourceEnvPrefix(definition.name);
      const changed = changedResourceEnvNames(beforeEnv, afterEnv, prefix).filter((name) =>
        name.startsWith(prefix),
      );
      const services = yield* restarts.restart(worktreeId, viewer.userId);
      const message = resourceSwitchMessage({
        name: definition.name,
        from,
        to: mode,
        changed,
        services,
      });
      const failed = yield* restarts.tell(worktreeId, viewer.userId, message, except);
      return { selection, message: [message, ...linked, ...failed].join("\n") };
    });

    const use = Effect.fn("Resources.use")(function* (
      project: ResourceProject,
      viewer: Viewer,
      worktreeId: WorktreeId,
      name: string,
      mode: WorktreeChoice,
      clock: ReaderClock,
      except?: SessionId,
    ) {
      yield* checkedWorktree(worktrees, project, worktreeId);
      yield* mayChoose(project, viewer, worktreeId);
      const definition = (yield* repo.listIdentities(project.id)).find((row) => row.name === name);
      if (definition === undefined) return yield* new ResourceNameNotFoundError({ name });
      const rows = yield* repo.bindingRows(project.id, worktreeId);
      const candidate = resourceBindings({
        ...rows,
        selections: [
          ...rows.selections.filter((row) => row.resourceId !== definition.id),
          { resourceId: definition.id, mode },
        ],
      }).find((row) => row.resourceId === definition.id);
      if (mode !== "off" && candidate === undefined)
        return yield* refused(
          mode === "worktree" &&
            rows.instances.some(
              (row) => row.resourceId === definition.id && row.spec.preset === "postgres",
            )
            ? `@${name} · no own database yet · mend resource start ${name} --worktree`
            : `@${name} · no ${mode} instance yet · mend resource start ${name} --${mode}`,
        );
      const from = yield* effective(project.id, worktreeId, definition.id);
      const before = (yield* runtime.envOf(project.id, worktreeId)).env;
      const answer = yield* applyChoice(
        project,
        viewer,
        worktreeId,
        definition,
        mode,
        from,
        before,
        except ?? null,
      );
      return {
        definitionId: definition.id,
        worktreeId,
        mode,
        chosenBy: answer.selection.chosenBy,
        statusLine: answer.message ?? `@${name} · ${mode}`,
        message: answer.message,
      } satisfies ResourceSelectionEntry;
    });

    const start = Effect.fn("Resources.start")(function* (
      project: ResourceProject,
      viewer: Viewer,
      name: string,
      options: ResourceStartOptions,
      clock: ReaderClock,
      except?: SessionId,
    ) {
      yield* decide(project, viewer, { kind: "read" });
      yield* checkedWorktree(worktrees, project, options.worktreeId);
      if (options.level === "worktree") yield* mayChoose(project, viewer, options.worktreeId);
      const read = yield* tableReads.forWorktree(project.id, options.worktreeId);
      if (read.kind === "unavailable" || read.kind === "unparsed")
        return yield* refused(read.message);
      if (read.kind === "read") {
        const refusals = read.refused.filter(
          (entry) => entry.key === `resource.${name}` || entry.key.startsWith(`resource.${name}.`),
        );
        if (refusals.length > 0)
          return yield* new ResourceDefinitionRefusedError({
            name,
            refusals: refusals.map((entry) => ({
              key: entry.key
                .replace(`resource.${name}.`, "")
                .replace(`resource.${name}`, "definition"),
              message: entry.message,
            })),
          });
      }
      const tables = tablesOf(read);
      const requested = tables.find((spec) => spec.name === name);
      const all = yield* repo.listForProject(project.id);
      const projectServer = all.find((row) => row.spec.name === name && row.worktreeId === null);
      // Migrated worktree Postgres containers retain their key and data until explicitly removed.
      const legacy = all.find(
        (row) =>
          row.spec.name === name &&
          row.worktreeId === options.worktreeId &&
          row.spec.preset === "postgres",
      );
      const postgresOwn =
        options.level === "worktree" &&
        legacy === undefined &&
        (requested === undefined
          ? projectServer?.spec.preset === "postgres"
          : requested.preset === "postgres");
      if (postgresOwn && projectServer !== undefined && projectServer.spec.preset !== "postgres")
        return yield* refused(
          `@${name} · the project instance is not Postgres · mend resource start ${name} --project --restart`,
        );
      if (
        requested === undefined &&
        postgresOwn &&
        projectServer !== undefined &&
        !(yield* ownDatabases.ownDatabases(options.worktreeId)).has(projectServer.id)
      )
        return yield* refused(`no [resource.${name}] in this worktree's .mend/mend.toml`);
      const targetWorktree = options.level === "project" || postgresOwn ? null : options.worktreeId;
      let held =
        all.find((row) => row.spec.name === name && row.worktreeId === targetWorktree) ?? null;
      if (requested === undefined && held === null) {
        return yield* refused(`no [resource.${name}] in this worktree's .mend/mend.toml`);
      }
      const spec = requested ?? held?.spec;
      if (spec === undefined)
        return yield* Effect.die(new Error("start has neither a file nor remembered spec"));
      const refusals = [
        ...resourceDefinitionRefusals(spec),
        ...envCollisionRefusals([
          ...all.filter((row) => row.spec.name !== name).map((row) => row.spec),
          ...tables.filter(
            (table) => table.name !== name && !all.some((row) => row.spec.name === table.name),
          ),
          spec,
        ])
          .filter((entry) => entry.resource === name)
          .map((entry) => entry.refusal),
      ];
      if (refusals.length > 0) return yield* new ResourceDefinitionRefusedError({ name, refusals });
      const differs =
        requested !== undefined &&
        held !== null &&
        held.specDigest !== resourceSpecDigest(requested);
      if (
        held !== null &&
        differs &&
        !postgresOwn &&
        changesWhatOwnIs(held.spec, spec) &&
        (yield* ownDatabases.ownSelections(project.id)).has(held.id)
      )
        return yield* refused(
          `@${name} · cannot change the Postgres preset while worktrees hold own databases`,
        );
      if (held !== null && differs && !postgresOwn && !options.restart) {
        const using: Array<{ id: WorktreeId; name: string }> = [];
        for (const worktree of yield* worktrees.listForProject(project.id)) {
          if (options.level === "worktree" && worktree.id !== options.worktreeId) continue;
          const rows = yield* repo.bindingRows(project.id, worktree.id);
          const binding = resourceBindings(rows).find((row) => row.resourceId === held?.id);
          if (
            (binding !== undefined &&
              (options.level === "project" ? binding.instanceKey === held.id : true)) ||
            (options.level === "project" &&
              held.spec.preset === "postgres" &&
              rows.ownDatabases.has(held.id))
          )
            using.push({ id: worktree.id, name: worktree.name });
        }
        return {
          kind: "needs-restart",
          statusLine: resourceStatusLine(
            { kind: "definition-differs", definition: spec, level: options.level },
            clock,
          ),
          hint: `mend resource start ${name} --${options.level} --restart`,
          worktrees: using,
        } satisfies ResourceStarted;
      }
      const before = (yield* runtime.envOf(project.id, options.worktreeId)).env;
      const identity = yield* repo.ensureIdentity(project.id, name);
      const from = yield* effective(project.id, options.worktreeId, identity.id);
      const notes: string[] = [];
      if (held === null || (differs && !postgresOwn)) {
        const image = yield* images.resolve(spec.image).pipe(
          Effect.mapError(
            (error: ImageResolutionError) =>
              new ResourceImageRefusedError({
                name,
                refusal: { key: "image", message: imageRefusalClause(error) },
                reason: error.reason,
                message: imageRefusalLine(name, error),
              }),
          ),
        );
        held = yield* repo.remember(
          project.id,
          identity.id,
          targetWorktree,
          spec,
          image.digest,
          viewer.userId,
        );
        if (postgresOwn) notes.push("started the project server for it");
      }
      const seen = yield* runtime.start(held, held.worktreeId);
      if (requested === undefined)
        notes.push("not in this worktree's .mend/mend.toml · started as it last ran");
      if (postgresOwn && requested !== undefined && differs)
        notes.push(
          resourceStatusLine(
            { kind: "own-on-differing-server", definition: held.spec, requested },
            clock,
          ),
        );
      if (options.level === "worktree") {
        if (postgresOwn) {
          if (seen.instance.kind !== "running")
            return yield* refused(
              `@${name} · the project server is not running · own database not made`,
            );
          const failure = yield* databases.ensureOwnDatabase(held, options.worktreeId);
          if (failure !== null)
            return yield* refused(`@${name} · own database not made · ${failure}`);
        }
        const switched = yield* applyChoice(
          project,
          viewer,
          options.worktreeId,
          identity,
          "worktree",
          from,
          before,
          except ?? null,
        );
        if (switched.message !== null) notes.push(switched.message);
      } else notes.push(...relinkLines(yield* runtime.relink(project.id)));
      const answer = controlled(
        held,
        options.level,
        seen,
        clock,
        notes.length === 0 ? null : notes.join("\n"),
      );
      return { kind: "started", ...answer } satisfies ResourceStarted;
    });

    const stop = Effect.fn("Resources.stop")(function* (
      project: ResourceProject,
      viewer: Viewer,
      name: string,
      options: ResourceStopOptions,
      clock: ReaderClock,
    ) {
      yield* decide(project, viewer, { kind: "read" });
      if (options.worktreeId !== null)
        yield* checkedWorktree(worktrees, project, options.worktreeId);
      else if (options.level !== "project")
        return yield* refused("name the worktree: --worktree-id <w>");
      const any = yield* named(project.id, name);
      const choice =
        options.level ??
        (options.worktreeId === null
          ? "project"
          : yield* effective(project.id, options.worktreeId, any.id));
      if (choice === "off")
        return yield* refused(
          `@${name} · off for this worktree · choose --project or --worktree to stop an instance`,
        );
      const ownInstance = yield* instanceAt(project.id, name, options.worktreeId);
      const postgresOwn =
        choice === "worktree" && ownInstance === null && any.spec.preset === "postgres";
      const definition = yield* instanceAt(
        project.id,
        name,
        choice === "project" || postgresOwn ? null : options.worktreeId,
      );
      if (definition === null) return yield* refused(`@${name} · no ${choice} instance`);
      return controlled(
        definition,
        choice,
        yield* runtime.stop(definition, definition.worktreeId, yield* nameOf(viewer.userId)),
        clock,
        postgresOwn ? "stops the project server, which every worktree on it uses" : null,
      );
    });
    const remove = Effect.fn("Resources.remove")(function* (
      project: ResourceProject,
      viewer: Viewer,
      name: string,
      options: { readonly level: ResourceLevel; readonly worktreeId: WorktreeId | null },
    ) {
      if (options.worktreeId !== null)
        yield* checkedWorktree(worktrees, project, options.worktreeId);
      else if (options.level !== "project")
        return yield* refused("name the worktree: --worktree-id <w>");
      const any = yield* named(project.id, name);
      const ownInstance = yield* instanceAt(project.id, name, options.worktreeId);
      if (
        options.level === "worktree" &&
        ownInstance === null &&
        any.spec.preset === "postgres" &&
        any.worktreeId === null
      )
        return yield* refused(
          `@${name} · own databases are kept · use reset or remove the worktree`,
        );
      const definition = yield* instanceAt(
        project.id,
        name,
        options.level === "project" ? null : options.worktreeId,
      );
      if (definition === null) return yield* refused(`@${name} · no ${options.level} instance`);
      yield* decide(project, viewer, { kind: "remove-definition", addedBy: definition.startedBy });
      const archived = yield* databases.archive(definition);
      if (archived.kind === "failed")
        return yield* refused(`@${name} · not archived · ${archived.message}`);
      yield* repo.removeInstance(definition.id, definition.worktreeId);
      const relinked = relinkLines(yield* runtime.relink(project.id));
      return {
        statusLine: [
          `@${name} · ${options.level} · archived · volumes kept${archived.startedForArchive ? " · archive started its server" : ""}`,
          ...relinked,
        ].join("\n"),
      };
    });
    const reset = Effect.fn("Resources.reset")(function* (
      project: ResourceProject,
      viewer: Viewer,
      name: string,
      worktreeId: WorktreeId,
      asked: "shared" | "own" | null,
      clock: ReaderClock,
    ) {
      yield* decide(project, viewer, { kind: "read" });
      yield* checkedWorktree(worktrees, project, worktreeId);
      const definition = yield* named(project.id, name);
      if (definition.spec.preset !== "postgres")
        return yield* new ResourceNotResetError({
          name,
          message: `@${name} · a reset saves and empties a Postgres database, and @${name} is not one`,
        });
      const mode = yield* effective(project.id, worktreeId, definition.id);
      const target = asked ?? (mode === "worktree" ? "own" : "shared");
      if (target === "own") yield* mayChoose(project, viewer, worktreeId);
      const outcome = yield* databases.reset({ definition, worktreeId, target, at: clock.now });
      if (outcome.kind !== "reset")
        return yield* new ResourceNotResetError({
          name,
          message: `@${name} · not reset · ${outcome.kind === "failed" ? outcome.message : outcome.instance.kind}`,
        });
      return {
        statusLine: resourceStatusLine(
          {
            kind: "reset",
            definition: definition.spec,
            target,
            origin: outcome.origin,
            savedAt: outcome.savedAt,
          },
          clock,
        ),
      };
    });
    return { remove, use, reset, start, stop };
  },
);

/** Resource operations authenticated at their common application boundary. */
export class Resources extends Context.Service<Resources, ResourcesShape>()(
  "@mend/sessions/resources/Resources",
) {
  /** A person's acts on resource instances; the runtime and the databases are the root's to give. */
  static readonly layer: Layer.Layer<Resources, never, ResourcesNeeds> = Layer.effect(
    Resources,
    makeResources,
  );
}

export const refused = (message: string) => new ResourceActRefusedError({ message });
export const decide = (project: ResourceProject, viewer: Viewer, act: ResourceAct) => {
  const refusal = resourceActRefusal(project, viewer, act);
  return refusal === null ? Effect.void : Effect.fail(refused(refusal));
};

/** The worktree, when it is the project's; refused as not found otherwise. */
export const checkedWorktree = (
  worktrees: WorktreesRepo["Service"],
  project: ResourceProject,
  worktreeId: WorktreeId,
) =>
  worktrees.byId(worktreeId).pipe(
    Effect.mapError(() => refused("worktree not found")),
    Effect.flatMap((worktree) =>
      worktree.projectId === project.id
        ? Effect.succeed(worktree)
        : Effect.fail(refused("worktree not found")),
    ),
  );

const controlled = (
  definition: StoredResourceInstance,
  level: ResourceLevel,
  seen: InstanceObserved,
  clock: ReaderClock,
  message: string | null = null,
): ResourceControlled => ({
  instance: seen.instance.kind,
  statusLine: resourceStatusLine(
    {
      kind: "observed",
      definition: definition.spec,
      level,
      use:
        definition.spec.preset === "postgres"
          ? level === "worktree"
            ? { kind: "own", origin: null, available: true }
            : { kind: "shared" }
          : { kind: "worktree" },
      instance: seen.instance,
      observedAt: seen.observedAt,
    },
    clock,
  ),
  message,
});

type ResourcesNeeds =
  | ResourcesRepo
  | ResourceOwnDatabasesRepo
  | WorktreesRepo
  | ResourceTableReads
  | ResourceImageResolver
  | ResourceRuntime
  | ResourceDatabases
  | WorktreeServiceRestarts
  | UsersRepo;
