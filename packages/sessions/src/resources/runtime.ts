import {
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ResourcesRepo,
  SessionListsRepo,
  type StoredResourceInstance,
} from "@mend/db";
import type { ProjectId, WorktreeId } from "@mend/domain";
import {
  type ResourceBinding,
  type ServiceDependency,
  type ResourceDependencyStopped,
  resourceDependenciesOf,
  serviceResourceEnv,
  resourceBindings,
  type ResourceEnvLeft,
  type ResourceInstanceObservation,
  resourceInstanceKey,
  resourceInstanceSpec,
  RESOURCE_IDLE_STOP_SECONDS,
  resourceProcessEnv,
  resourceScopeKey,
  reachAliases,
  type ResourceStatusView,
} from "@mend/domain/workbench";
import {
  ResourceScopes,
  type ResourceScope,
  type ScopeInstance,
  type SealantPlatformError,
  unsupportedRuntimeOf,
} from "@mend/sealant";
import { logFailure } from "@mend/telemetry";
import { Config, Duration, Effect, Fiber, Layer, Option, Schema } from "effect";
import * as Context from "effect/Context";

import { ResourceTableReads, tablesOf } from "./worktree-tables.ts";

/**
 * Runs a project's resources on Sealant and answers what every process in a worktree is told of
 * them (ADR 0019, amendment of 2026-11-01). The engine calls `prepare` before each process it
 * opens; `Resources` calls the rest for a person's acts and reads.
 */

/** What Sealant observed of one instance, and when. */
export interface InstanceObserved {
  readonly instance: ResourceInstanceObservation;
  readonly observedAt: Date;
}

/** A process about to open in a worktree's workspace, and whose launch it is. */
export interface PrepareInput {
  readonly projectId: ProjectId;
  readonly worktreeId: WorktreeId;
  readonly workspaceId: string;
  /** The person opening the process. */
  readonly launcher: string;
  readonly service?: string;
  readonly dependencies?: ReadonlyArray<ServiceDependency>;
  readonly recipeEnv?: Readonly<Record<string, string>>;
}

/** The env the process gets, and what a launch says about it (the "starts without it" lines). */
export interface Prepared {
  readonly env: Readonly<Record<string, string>>;
  readonly views: ReadonlyArray<ResourceStatusView>;
  readonly recipeEnv?: Readonly<Record<string, string>>;
  readonly refusal?: string;
  readonly resourceStopped?: { readonly name: string; readonly by: string };
  readonly notReady?: ReadonlyArray<string>;
}

/**
 * What re-linking a project's live sessions answered. `atNextStart` names sessions whose worktree
 * binds a resource now but whose Boat workspace was created while it bound none
 * (`resources: "none"`): Boat refuses to link them, and they reach the resources once they start
 * again. That is not a failed link.
 */
export interface RelinkOutcome {
  readonly failed: ReadonlyArray<string>;
  readonly atNextStart: ReadonlyArray<string>;
}

/** A re-link's lines for a person's status message, failures first. */
export const relinkLines = (outcome: RelinkOutcome): ReadonlyArray<string> => [
  ...outcome.failed,
  ...outcome.atNextStart,
];

/** Instances observed in a project, by Sealant key, or why none could be. */
export type ProjectObservation =
  | { readonly kind: "observed"; readonly byKey: ReadonlyMap<string, InstanceObserved> }
  | { readonly kind: "unobserved"; readonly instance: ResourceInstanceObservation };

export class ResourceRuntime extends Context.Service<
  ResourceRuntime,
  {
    /**
     * Links only the selected remembered instances and wakes observed idle stops with their
     * remembered specs. Never performs a first start or creates an own database. Bounded
     * preparation answers env from the rows, with observations beside unavailable instances.
     */
    readonly prepare: (input: PrepareInput) => Effect.Effect<Prepared>;
    /** Read only: whether a person stopped one of this Service's required resources. */
    readonly stoppedDependency: (
      projectId: ProjectId,
      worktreeId: WorktreeId,
      dependencies: ReadonlyArray<ServiceDependency>,
    ) => Effect.Effect<ResourceDependencyStopped | null>;
    /** The env a worktree's processes get now, from the rows alone; nothing is started. */
    readonly envOf: (
      projectId: ProjectId,
      worktreeId: WorktreeId,
    ) => Effect.Effect<{
      readonly env: Readonly<Record<string, string>>;
      readonly left: ReadonlyArray<ResourceEnvLeft>;
    }>;
    /** A person's start: clears a person's stop. Bounded; the start goes on past the bound. */
    readonly start: (
      definition: StoredResourceInstance,
      worktreeId: WorktreeId | null,
    ) => Effect.Effect<InstanceObserved>;
    /** A person's stop, which holds against every launch until a person starts it. */
    readonly stop: (
      definition: StoredResourceInstance,
      worktreeId: WorktreeId | null,
      by: string,
    ) => Effect.Effect<InstanceObserved>;
    /**
     * Whether the worktree binds at least one resource now, started or not. A workspace created
     * for a worktree that binds none is created with `resources: "none"`.
     */
    readonly bindsAny: (projectId: ProjectId, worktreeId: WorktreeId) => Effect.Effect<boolean>;
    /** Reconcile reach for every live workspace after starts or choices change. */
    readonly relink: (projectId: ProjectId) => Effect.Effect<RelinkOutcome>;
    /** Every instance of the project as Sealant observed it, in one call. */
    readonly observe: (projectId: ProjectId) => Effect.Effect<ProjectObservation>;
  }
>()("@mend/sessions/resources/ResourceRuntime") {
  /** A runtime that runs nothing: every process gets no resource env. For tests and tools. */
  static readonly layerNone: Layer.Layer<ResourceRuntime> = Layer.succeed(ResourceRuntime, {
    prepare: () => Effect.succeed({ env: {}, views: [] }),
    stoppedDependency: () => Effect.succeed(null),
    envOf: () => Effect.succeed({ env: {}, left: [] }),
    start: () => Effect.succeed(unobserved("no runtime runs resources here")),
    stop: () => Effect.succeed(unobserved("no runtime runs resources here")),
    observe: () =>
      Effect.succeed({
        kind: "unobserved",
        instance: { kind: "not-observed", message: "no runtime runs resources here" },
      }),
    bindsAny: () => Effect.succeed(false),
    relink: () => Effect.succeed({ failed: [], atNextStart: [] }),
  });

  /**
   * The runtime. A launch waits `MEND_RESOURCE_PREPARE_BOUND` (`PREPARE_BOUND` unset) for its
   * resources before it opens without them, and the operator's idle bound,
   * `MEND_RESOURCE_IDLE_STOP_SECONDS`, stops an instance that long unused; it keeps its data.
   */
  static readonly layer: Layer.Layer<ResourceRuntime, Config.ConfigError, RuntimeNeeds> =
    Layer.effect(
      ResourceRuntime,
      Effect.gen(function* () {
        const waitFor = yield* Config.Duration("MEND_RESOURCE_PREPARE_BOUND").pipe(
          Config.withDefault(PREPARE_BOUND),
        );
        const idleStopAfterSeconds = yield* idleStopAfterSecondsConfig;
        const repo = yield* ResourcesRepo;
        const environment = yield* ProjectEnvironmentRepo;
        const secrets = yield* ProjectSecretsRepo;
        const reads = yield* ResourceTableReads;
        const sessions = yield* SessionListsRepo;
        const scopes = yield* ResourceScopes;
        // Starts and copies outlive the launch that asked for them.
        const scope = yield* Effect.scope;

        const scopeOf = (projectId: ProjectId) => scopes.of(resourceScopeKey(projectId));

        /** Names the project's env and secrets set, which its resources leave as they are. */
        const projectEnvNames = (projectId: ProjectId) =>
          Effect.all(
            [
              environment.snapshot(projectId).pipe(
                Effect.map((snapshot) => snapshot.variables.map((variable) => variable.name)),
                Effect.orElseSucceed(() => []),
              ),
              secrets.snapshot(projectId).pipe(
                Effect.map((snapshot) => snapshot.secrets.map((secret) => secret.name)),
                Effect.orElseSucceed(() => []),
              ),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.map(([names, secretNames]) => new Set([...names, ...secretNames])));

        const bindingsOf = Effect.fnUntraced(function* (
          projectId: ProjectId,
          worktreeId: WorktreeId,
        ) {
          const rows = yield* repo.bindingRows(projectId, worktreeId);
          const instances = yield* repo.listForProject(projectId);
          return resourceBindings(rows).flatMap((binding) => {
            const definition = instances.find(
              (row) =>
                row.id === binding.resourceId &&
                resourceInstanceKey(row.id, row.worktreeId) === binding.instanceKey,
            );
            return definition === undefined ? [] : [{ binding, definition }];
          });
        });

        const bindsAny = Effect.fnUntraced(function* (
          projectId: ProjectId,
          worktreeId: WorktreeId,
        ) {
          return resourceBindings(yield* repo.bindingRows(projectId, worktreeId)).length > 0;
        });

        const relink = Effect.fn("ResourceRuntime.relink")(function* (projectId: ProjectId) {
          const failed: string[] = [];
          const atNextStart: string[] = [];
          const client = yield* scopeOf(projectId).pipe(Effect.result);
          if (client._tag === "Failure") return { failed: [client.failure.message], atNextStart };
          const linked = new Set<string>();
          for (const session of yield* sessions.listForProject(projectId)) {
            const workspaceId = session.sealantWorkspaceId;
            if (
              workspaceId === null ||
              linked.has(workspaceId) ||
              !["starting", "running", "waiting", "idle"].includes(session.status)
            )
              continue;
            linked.add(workspaceId);
            const bindings = resourceBindings(
              yield* repo.bindingRows(projectId, session.worktreeId),
            );
            const answer = yield* client.success
              .link(workspaceId, session.worktreeId, reachAliases(bindings))
              .pipe(Effect.result);
            if (answer._tag === "Success") continue;
            const name = session.label ?? session.id;
            // A Boat workspace created without resources was never linked. With no binding there is
            // nothing to reach or detach (the empty link only detaches a Docker or Kubernetes one).
            if (answer.failure.code === "workspace-without-resources") {
              if (bindings.length > 0)
                atNextStart.push(
                  `${name} started without resources · it reaches them once it is stopped and started again`,
                );
            } else failed.push(`could not link ${name}: ${answer.failure.message}`);
          }
          return { failed, atNextStart } satisfies RelinkOutcome;
        });

        const envOf = Effect.fnUntraced(function* (projectId: ProjectId, worktreeId: WorktreeId) {
          const [bound, names] = yield* Effect.all(
            [bindingsOf(projectId, worktreeId), projectEnvNames(projectId)],
            { concurrency: "unbounded" },
          );
          return resourceProcessEnv({
            bindings: bound.map(({ binding }) => binding),
            worktreeId,
            projectEnvNames: names,
          });
        });

        /** Wakes an observed idle stop using the remembered spec; never creates an instance. */
        const convergeOne = (
          client: ResourceScope,
          definition: StoredResourceInstance,
          binding: ResourceBinding,
        ): Effect.Effect<ResourceStatusView | null> =>
          Effect.gen(function* () {
            const key = binding.instanceKey;
            const existing = yield* client.get(key);
            const instance =
              existing?.state.kind === "stopped" && existing.state.reason.kind === "idle"
                ? yield* client.up(
                    key,
                    specOf(definition, definition.worktreeId, idleStopAfterSeconds),
                    "use",
                  )
                : existing;
            const observation =
              instance === null ? { kind: "not-started" as const } : observationOf(instance);
            return observation.kind === "running"
              ? null
              : ({
                  kind: "launched-without",
                  definition: definition.spec,
                  instance: observation,
                } satisfies ResourceStatusView);
          }).pipe(
            Effect.catch((error: SealantPlatformError) =>
              Effect.succeed<ResourceStatusView>({
                kind: "launched-without",
                definition: definition.spec,
                instance: failureObservation(error),
              }),
            ),
          );

        const prepare = Effect.fnUntraced(function* (input: PrepareInput) {
          const [bound, names] = yield* Effect.all(
            [bindingsOf(input.projectId, input.worktreeId), projectEnvNames(input.projectId)],
            { concurrency: "unbounded" },
          );
          const bindings = bound.map(({ binding }) => binding);
          const { env: processEnv, left } = resourceProcessEnv({
            bindings,
            worktreeId: input.worktreeId,
            projectEnvNames: names,
          });
          const instances = yield* repo.listForProject(input.projectId);
          const remembered = instances.map((row) => row.spec);
          const file =
            input.service === undefined
              ? []
              : tablesOf(yield* reads.forWorktree(input.projectId, input.worktreeId));
          const mapped = serviceResourceEnv({
            service: input.service ?? "process",
            dependencies: input.dependencies ?? [],
            definitions: [...remembered, ...file],
            bindings,
            projectEnvNames: names,
            resourceEnv: processEnv,
            recipeEnv: input.recipeEnv ?? {},
          });
          if (mapped.refusal !== null)
            return { env: {}, views: [], refusal: mapped.refusal } satisfies Prepared;
          const env = { ...processEnv, ...mapped.env };
          const leftViews = left.flatMap(
            ({ resource, names: kept }): ReadonlyArray<ResourceStatusView> => {
              const definition = bound.find(({ binding }) => binding.definition.name === resource);
              return definition === undefined
                ? []
                : [{ kind: "env-left", definition: definition.binding.definition, names: kept }];
            },
          );
          // A worktree that binds nothing, or a project that never started a resource, has nothing
          // to reach: no Sealant call at launch. A workspace created for a worktree with no
          // binding promised Boat it would never be linked (`resources: "none"`).
          if (instances.length === 0 || bindings.length === 0)
            return {
              env,
              recipeEnv: mapped.env,
              views: leftViews,
              notReady: [],
            } satisfies Prepared;

          // What each bound instance answered, as it answers: a launch past the bound says the rest
          // are still starting, and their starts go on in Mend's lifetime.
          const answered = new Map<string, ResourceStatusView | null>();
          const converge = Effect.gen(function* () {
            const client = yield* scopeOf(input.projectId);
            yield* client.link(input.workspaceId, input.worktreeId, reachAliases(bindings));
            yield* Effect.forEach(
              bound,
              ({ binding, definition }) =>
                convergeOne(client, definition, binding).pipe(
                  Effect.tap((view) => Effect.sync(() => answered.set(definition.spec.name, view))),
                ),
              // Each start is a sealant request that waits for the resource to answer; four at once
              // keeps a project with many resources from flooding sealant, and a launch past the
              // bound already reads the rest as still starting.
              { concurrency: 4, discard: true },
            );
          }).pipe(
            Effect.catch((error: SealantPlatformError) =>
              Effect.sync(() => {
                for (const { definition } of bound) {
                  answered.set(definition.spec.name, {
                    kind: "launched-without",
                    definition: definition.spec,
                    instance: failureObservation(error),
                  });
                }
              }),
            ),
          );
          // The join may give up first; whatever the convergence then hits is logged, not lost.
          const fiber = yield* Effect.forkIn(
            converge.pipe(logFailure("resources: a launch's convergence failed")),
            scope,
          );
          yield* Fiber.join(fiber).pipe(Effect.timeoutOption(waitFor));
          const runViews = bound.flatMap(({ definition }): ReadonlyArray<ResourceStatusView> => {
            const view = answered.get(definition.spec.name);
            if (view === undefined) {
              return [
                {
                  kind: "launched-without",
                  definition: definition.spec,
                  instance: { kind: "starting" },
                },
              ];
            }
            return view === null ? [] : [view];
          });
          const required = new Set(
            resourceDependenciesOf(input.dependencies ?? []).map((each) => each.name),
          );
          const notReady: string[] = [];
          for (const view of runViews) {
            if (view.kind !== "launched-without" || !required.has(view.definition.name)) continue;
            if (view.instance.kind === "stopped" && view.instance.reason.kind === "person") {
              return {
                env,
                views: [...runViews, ...leftViews],
                refusal: `@${view.definition.name} stopped by ${view.instance.reason.by}`,
                resourceStopped: { name: view.definition.name, by: view.instance.reason.by },
              } satisfies Prepared;
            }
            notReady.push(`@${view.definition.name} not ready`);
          }
          return {
            env,
            recipeEnv: mapped.env,
            views: [...runViews, ...leftViews],
            notReady,
          } satisfies Prepared;
        });

        const bounded = (work: Effect.Effect<InstanceObserved>) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkIn(
              work.pipe(logFailure("resources: an instance observation failed")),
              scope,
            );
            const answer = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(waitFor));
            return Option.getOrElse(answer, () => ({
              instance: { kind: "starting" } satisfies ResourceInstanceObservation,
              observedAt: new Date(),
            }));
          });

        const asObserved = (effect: Effect.Effect<ScopeInstance, SealantPlatformError>) =>
          effect.pipe(
            Effect.map(observed),
            Effect.catch((error: SealantPlatformError) =>
              Effect.succeed({ instance: failureObservation(error), observedAt: new Date() }),
            ),
          );

        const start = Effect.fnUntraced(function* (
          definition: StoredResourceInstance,
          _worktreeId: WorktreeId | null,
        ) {
          const key = resourceInstanceKey(definition.id, definition.worktreeId);
          return yield* bounded(
            asObserved(
              scopeOf(definition.projectId).pipe(
                Effect.flatMap((client) =>
                  client.up(
                    key,
                    specOf(definition, definition.worktreeId, idleStopAfterSeconds),
                    "person",
                  ),
                ),
              ),
            ),
          );
        });

        const stop = Effect.fnUntraced(function* (
          definition: StoredResourceInstance,
          worktreeId: WorktreeId | null,
          by: string,
        ) {
          const key = resourceInstanceKey(definition.id, definition.worktreeId);
          return yield* asObserved(
            scopeOf(definition.projectId).pipe(Effect.flatMap((client) => client.stop(key, by))),
          );
        });

        const observe = Effect.fnUntraced(function* (projectId: ProjectId) {
          return yield* scopeOf(projectId).pipe(
            Effect.flatMap((client) => client.list()),
            Effect.map(
              (instances): ProjectObservation => ({
                kind: "observed",
                byKey: new Map(instances.map((instance) => [instance.key, observed(instance)])),
              }),
            ),
            Effect.catch((error: SealantPlatformError) =>
              Effect.succeed<ProjectObservation>({
                kind: "unobserved",
                instance: failureObservation(error),
              }),
            ),
          );
        });

        const stoppedDependency = Effect.fn("ResourceRuntime.stoppedDependency")(function* (
          projectId: ProjectId,
          worktreeId: WorktreeId,
          dependencies: ReadonlyArray<ServiceDependency>,
        ) {
          const required = new Set(resourceDependenciesOf(dependencies).map((each) => each.name));
          if (required.size === 0) return null;
          const seen = yield* observe(projectId);
          if (seen.kind !== "observed") return null;
          for (const { binding, definition } of yield* bindingsOf(projectId, worktreeId)) {
            if (!required.has(definition.spec.name)) continue;
            const instance = seen.byKey.get(binding.instanceKey)?.instance;
            if (instance?.kind === "stopped" && instance.reason.kind === "person")
              return { name: definition.spec.name, by: instance.reason.by };
          }
          return null;
        });
        return {
          prepare,
          envOf,
          stoppedDependency,
          start,
          stop,
          observe,
          bindsAny,
          relink,
        };
      }),
    );
}

/** How long a launch waits on its resources before it opens without them. */
export const PREPARE_BOUND = Duration.seconds(30);

const unobserved = (message: string): InstanceObserved => ({
  instance: { kind: "not-observed", message },
  observedAt: new Date(),
});

/** What Sealant's instance state says, in the status line's terms. */
export const observationOf = (instance: ScopeInstance): ResourceInstanceObservation => {
  const state = instance.state;
  switch (state.kind) {
    case "not-started":
    case "starting":
    case "running":
    case "exited":
      return { kind: state.kind };
    case "stopped":
      return { kind: "stopped", reason: state.reason };
    case "failed":
      return { kind: "failed", message: state.message };
    case "archived":
      return { kind: "not-started" };
  }
};

/** A failure to reach Sealant, in the status line's terms. */
export const failureObservation = (error: SealantPlatformError): ResourceInstanceObservation => {
  const runtime = unsupportedRuntimeOf(error);
  return runtime === null
    ? { kind: "not-observed", message: error.message }
    : { kind: "unsupported", runtime };
};

const observed = (instance: ScopeInstance): InstanceObserved => ({
  instance: observationOf(instance),
  observedAt: instance.observedAt,
});

/** The operator's idle bound: an instance unused this long stops, and keeps its data. */
export const idleStopAfterSecondsConfig: Config.Config<number> = Config.schema(
  Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }))),
  "MEND_RESOURCE_IDLE_STOP_SECONDS",
).pipe(Config.withDefault(RESOURCE_IDLE_STOP_SECONDS));

/** The spec an instance runs with, for a worktree's own instance or the project's. */
export const specOf = (
  definition: StoredResourceInstance,
  worktreeId: WorktreeId | null,
  idleStopAfterSeconds: number,
) =>
  resourceInstanceSpec({
    definition: definition.spec,
    image: definition.image,
    worktreeId,
    idleStopAfterSeconds,
  });

type RuntimeNeeds =
  | ResourcesRepo
  | ProjectEnvironmentRepo
  | ProjectSecretsRepo
  | ResourceTableReads
  | SessionListsRepo
  | ResourceScopes;
