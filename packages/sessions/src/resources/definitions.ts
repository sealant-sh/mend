import { ResourceDefinitionRefusedError, ResourcesRepo, WorktreesRepo } from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import {
  type ResourceAddRequest,
  type ResourceAdded,
  type ResourceEnvAnswer,
  type ResourceFileRead,
  type ResourceFileTable,
  type ResourceSettingEntry,
  type ResourcesPage,
  type Viewer,
  choiceInEffect,
  resourceActRefusal,
  resourceAdditionDefinition,
  resourceDefinitionRefusals,
  resourceSpecDigest,
  resourceStatusLine,
  resourceTableToml,
  shellExports,
} from "@mend/domain/workbench";
import { Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { WorktreeReads } from "../worktree-reads.ts";
import { ResourceTableWrites } from "./append-table.ts";
import {
  checkedWorktree,
  decide,
  type ReaderClock,
  type ResourceActRefusedError,
  type ResourceProject,
} from "./resources.ts";
import { ResourceRuntime } from "./runtime.ts";
import { ResourceStatusReads } from "./status-reads.ts";
import { ResourceTableReads, readDefaultBranchTables } from "./worktree-tables.ts";

/**
 * A project's resource definitions as a person reads and adds them (ADR 0019): the table added to
 * `.mend/mend.toml`, the page beside the instances Mend remembers, and the env a worktree's
 * processes get.
 */
export interface ResourceDefinitionsShape {
  readonly add: (
    project: ResourceProject,
    viewer: Viewer,
    request: ResourceAddRequest,
  ) => Effect.Effect<ResourceAdded, ResourceActRefusedError | ResourceDefinitionRefusedError>;
  readonly list: (
    project: ResourceProject,
    viewer: Viewer,
    worktreeId: WorktreeId | null,
    clock: ReaderClock,
    allInstances?: boolean,
  ) => Effect.Effect<ResourcesPage, ResourceActRefusedError>;
  readonly env: (
    project: ResourceProject,
    viewer: Viewer,
    worktreeId: WorktreeId,
    clock: ReaderClock,
  ) => Effect.Effect<ResourceEnvAnswer, ResourceActRefusedError>;
}

const makeResourceDefinitions: Effect.Effect<ResourceDefinitionsShape, never, DefinitionsNeeds> =
  Effect.gen(function* () {
    const writes = yield* ResourceTableWrites;
    const repo = yield* ResourcesRepo;
    const worktrees = yield* WorktreesRepo;
    const reads = yield* WorktreeReads;
    const tableReads = yield* ResourceTableReads;
    const runtime = yield* ResourceRuntime;
    const status = yield* ResourceStatusReads;
    const add = Effect.fn("ResourceDefinitions.add")(function* (
      project: ResourceProject,
      viewer: Viewer,
      request: ResourceAddRequest,
    ) {
      yield* decide(project, viewer, { kind: "add", replaces: null });
      const worktree =
        request.worktreeId === null
          ? null
          : yield* checkedWorktree(worktrees, project, request.worktreeId);
      const spec = resourceAdditionDefinition(request.definition);
      const refusals = resourceDefinitionRefusals(spec);
      if (refusals.length > 0)
        return yield* new ResourceDefinitionRefusedError({ name: spec.name, refusals });
      const table = resourceTableToml(spec);
      const result =
        worktree === null
          ? { kind: "unreachable" as const, reason: "this project has no selected worktree", table }
          : yield* writes.appendResourceTable({
              projectId: project.id,
              worktreeId: worktree.id,
              name: spec.name,
              table,
            });
      switch (result.kind) {
        case "written":
          return {
            ...result,
            table,
            worktree: worktree?.name ?? "",
            statusLine: `@${spec.name} · added to ${result.path} in ${worktree?.name ?? ""} · start it: mend resource start ${spec.name} --project or --worktree`,
          } satisfies ResourceAdded;
        case "declared":
          return {
            ...result,
            table,
            statusLine: `@${spec.name} · already declared in ${result.path}`,
          } satisfies ResourceAdded;
        case "unparsed":
          return { ...result, table, statusLine: result.message } satisfies ResourceAdded;
        case "unreachable":
          return {
            ...result,
            table,
            statusLine: `@${spec.name} · ${result.reason} · add this table to .mend/mend.toml yourself:`,
          } satisfies ResourceAdded;
      }
    });

    const list = Effect.fn("ResourceDefinitions.list")(function* (
      project: ResourceProject,
      viewer: Viewer,
      worktreeId: WorktreeId | null,
      clock: ReaderClock,
      allInstances = false,
    ) {
      yield* decide(project, viewer, { kind: "read" });
      if (worktreeId !== null) yield* checkedWorktree(worktrees, project, worktreeId);
      const listed = yield* repo.listWithChoices(project.id, allInstances ? null : worktreeId);
      const shown = yield* status.viewsFor(
        listed,
        project.id,
        allInstances ? null : worktreeId,
        clock,
      );
      const owner = worktreeId === null ? null : yield* worktrees.changeOwnerOf(worktreeId);
      const choices =
        allInstances && worktreeId !== null
          ? yield* repo.bindingRows(project.id, worktreeId)
          : null;
      let settings = listed.map(
        (row): ResourceSettingEntry => ({
          id: row.definition.id,
          digest: row.definition.specDigest,
          spec: row.definition.spec,
          image: row.definition.image,
          addedBy: row.definition.startedBy,
          level:
            allInstances || worktreeId === null
              ? row.definition.worktreeId === null
                ? "project"
                : "worktree"
              : row.choice === "worktree"
                ? "worktree"
                : "project",
          worktreeId: row.definition.worktreeId,
          choice:
            choices === null
              ? row.choice
              : choiceInEffect(
                  choices.selections.find((selection) => selection.resourceId === row.definition.id)
                    ?.mode ?? null,
                  choices.usesProjectResources,
                ),
          canRemove:
            resourceActRefusal(project, viewer, {
              kind: "remove-definition",
              addedBy: row.definition.startedBy,
            }) === null,
          canChoose:
            worktreeId !== null &&
            resourceActRefusal(project, viewer, { kind: "use", changeOwner: owner }) === null,
          canLoadOwn: worktreeId !== null && owner === viewer.userId,
          instance: shown(row).instance,
          statusLine: resourceStatusLine(shown(row).view, clock),
        }),
      );
      let file: ResourceFileRead = { kind: "not-selected" };
      if (allInstances || worktreeId !== null) {
        const read =
          allInstances || worktreeId === null
            ? yield* readDefaultBranchTables(reads, project.id)
            : yield* tableReads.forWorktree(project.id, worktreeId);
        file =
          read.kind === "read"
            ? {
                ...read,
                worktreeId: allInstances ? null : worktreeId,
                tables: read.tables.map(
                  (spec): ResourceFileTable => ({
                    spec,
                    digest: resourceSpecDigest(spec),
                    statusLine: resourceStatusLine({ kind: "defined", definition: spec }, clock),
                  }),
                ),
              }
            : { ...read, worktreeId: allInstances ? null : worktreeId };
        const selected =
          worktreeId === null
            ? null
            : allInstances
              ? yield* tableReads.forWorktree(project.id, worktreeId)
              : read;
        if (selected?.kind === "read")
          settings = settings.map((entry) => {
            const requested = selected.tables.find((spec) => spec.name === entry.spec.name);
            return requested === undefined || resourceSpecDigest(requested) === entry.digest
              ? entry
              : {
                  ...entry,
                  statusLine: resourceStatusLine(
                    entry.level === "worktree" &&
                      entry.spec.preset === "postgres" &&
                      entry.worktreeId === null
                      ? { kind: "own-on-differing-server", definition: entry.spec, requested }
                      : { kind: "definition-differs", definition: entry.spec, level: entry.level },
                    clock,
                  ),
                };
          });
      }
      return { settings, file } satisfies ResourcesPage;
    });

    const env = Effect.fnUntraced(function* (
      project: ResourceProject,
      viewer: Viewer,
      worktreeId: WorktreeId,
      clock: ReaderClock,
    ) {
      yield* decide(project, viewer, { kind: "read" });
      yield* checkedWorktree(worktrees, project, worktreeId);
      const answer = yield* runtime.envOf(project.id, worktreeId);
      const definitions = yield* repo.listForProject(project.id);
      return {
        env: answer.env,
        exports: shellExports(answer.env),
        statusLines: answer.left.flatMap(({ resource, names }) => {
          const definition = definitions.find((row) => row.spec.name === resource);
          return definition === undefined
            ? []
            : [resourceStatusLine({ kind: "env-left", definition: definition.spec, names }, clock)];
        }),
      } satisfies ResourceEnvAnswer;
    });
    return { add, list, env };
  });

export class ResourceDefinitions extends Context.Service<
  ResourceDefinitions,
  ResourceDefinitionsShape
>()("@mend/sessions/resources/ResourceDefinitions") {
  /** Start reads the chosen worktree; the page reads the default branch beside remembered instances. */
  static readonly layer: Layer.Layer<ResourceDefinitions, never, DefinitionsNeeds> = Layer.effect(
    ResourceDefinitions,
    makeResourceDefinitions,
  );
}

type DefinitionsNeeds =
  | ResourceTableWrites
  | ResourcesRepo
  | WorktreesRepo
  | WorktreeReads
  | ResourceTableReads
  | ResourceRuntime
  | ResourceStatusReads;
