import { capturedServices } from "@mend/domain/captured-services";
import { DatabaseUrl } from "@mend/domain/development-defaults";
import { Cause, Clock, Config, Effect, FiberSet, Layer, Redacted, Schema } from "effect";
import * as Context from "effect/Context";
import { Pool } from "pg";
import { PgBoss, type Db } from "pg-boss";

import { processAttempt, withTraceEnvelope } from "./job-trace.ts";

export class JobEnqueueError extends Schema.TaggedError<JobEnqueueError>()("JobEnqueueError", {
  job: Schema.String,
  cause: Schema.Defect(),
}) {}

/** pg-boss could not start: the database refused it, or its schema could not be installed. */
export class JobRunnerStartError extends Schema.TaggedError<JobRunnerStartError>()(
  "JobRunnerStartError",
  { cause: Schema.Defect() },
) {
  override readonly message = "jobs: pg-boss did not start";
}

/** A worker could not be registered: its queue could not be created, or pg-boss refused it. */
export class JobWorkerError extends Schema.TaggedError<JobWorkerError>()("JobWorkerError", {
  job: Schema.String,
  cause: Schema.Defect(),
}) {}

/** How long shutdown waits for pg-boss to finish running jobs and close its pool. */
const STOP_TIMEOUT_MS = 20_000;

class JobRollbackError extends Schema.TaggedError<JobRollbackError>()("JobRollbackError", {
  cause: Schema.Defect(),
  rollbackCause: Schema.Defect(),
}) {
  override readonly message = "jobs: enqueue rollback failed";
}

export interface JobSpec {
  readonly name: string;
  readonly payload: Record<string, unknown>;
  /**
   * Structural, per docs/archive/ARCHITECTURE.md §5: `compose-tour:{change_id}`,
   * `brief:{change_id}:{head_sha}`. While a job with the same name and key is
   * queued, waiting to retry or running, another enqueue with it is dropped
   * (`enqueue` answers `Absorbed`). Once that job has completed or failed, the key
   * starts a new one. The live layer locks this name and key in a database
   * transaction before checking and sending. Existing standard queues and
   * their jobs remain in place.
   */
  readonly idempotencyKey?: string;
  readonly retryLimit?: number;
  /** Delay before the first attempt runs (e.g. give a fresh session time to receive a prompt). */
  readonly startAfterSeconds?: number;
  /** Base retry delay; with the engine's exponential backoff this spaces retries out over minutes. */
  readonly retryDelaySeconds?: number;
  /**
   * How the job's attempts relate to the trace that queued it: `continue` (the default) runs each
   * attempt inside it, `link` runs each as a trace of its own linked to it. A job that retries for
   * minutes after a request answered (naming a session while it starts) links, so the request's
   * trace ends with the request (SLNT-1404).
   */
  readonly trace?: "continue" | "link";
}

export interface WorkOptions {
  /**
   * How many jobs of this name one process runs at once. pg-boss runs one by default, so a single
   * long pass (a tour composing for minutes) holds every other change's pass behind it.
   */
  readonly localConcurrency?: number;
}

/** The states in which a job still holds its idempotency key. */
const LIVE_JOB_STATES: ReadonlySet<string> = new Set(["created", "retry", "active"]);

/**
 * What became of an enqueue: a new job, or a live job with the same key that absorbed it. A job
 * waiting to run (or to retry) reads its input when it runs, so it covers the request; a job
 * already `running` may have read its input before the request was made.
 */
export type Enqueued =
  | { readonly _tag: "Queued"; readonly id: string }
  | { readonly _tag: "Absorbed"; readonly running: boolean };

const queuedOrDropped = (id: string | null): Enqueued =>
  id === null ? { _tag: "Absorbed", running: false } : { _tag: "Queued", id };

/**
 * The seam over the side-effect job engine. pg-boss is the live layer today;
 * if it ever disappoints, the engine is a layer swap — nothing upstream knows
 * about it (docs/archive/ARCHITECTURE.md §5).
 */
export class JobRunner extends Context.Service<
  JobRunner,
  {
    readonly enqueue: (job: JobSpec) => Effect.Effect<Enqueued, JobEnqueueError>;
    /**
     * Register the worker for a job name. Handlers arrive fully provided
     * (R = never); a handler that fails, with a typed error or a defect, fails
     * the job into pg-boss retry, and the dead letter after `retryLimit` stays
     * visible in the jobs schema.
     */
    readonly work: <E>(
      name: string,
      handler: (payload: unknown) => Effect.Effect<void, E>,
      options?: WorkOptions,
    ) => Effect.Effect<void, JobWorkerError>;
  }
>()("@mend/jobs/JobRunner") {
  /** PostgreSQL jobs with transaction-scoped exclusion of concurrent live keys. */
  static readonly layer: Layer.Layer<JobRunner, Config.ConfigError | JobRunnerStartError> =
    Layer.effect(
      JobRunner,
      Effect.gen(function* () {
        const databaseUrl = yield* DatabaseUrl;

        const poolMax = yield* Config.Int("MEND_JOBS_POOL_MAX").pipe(Config.withDefault(3));

        // pg-boss and the enqueue pool report through listeners: what those log runs with this
        // layer's logger and tracer, and ends with its scope.
        const runFork = yield* FiberSet.makeRuntime();

        const boss = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              const instance = new PgBoss({
                connectionString: Redacted.value(databaseUrl),
                application_name: "mend-jobs",
                max: poolMax,
              });
              // pg-boss reports a failed poll or maintenance run as an `error` event and retries on
              // its own. Node treats an `error` event with no listener as fatal, so without this a
              // refused connection ("remaining connection slots are reserved") exits the API.
              instance.on("error", (error) => {
                runFork(
                  Effect.logError("jobs: pg-boss error").pipe(
                    Effect.annotateLogs({ error: error.message }),
                  ),
                );
              });
              instance.on("warning", (warning) => {
                runFork(
                  Effect.logWarning("jobs: pg-boss warning").pipe(
                    Effect.annotateLogs({ warning: warning.message }),
                  ),
                );
              });
              try {
                await instance.start();
              } catch (cause) {
                // A start that failed partway may hold a pool and timers: stop what it opened, so a
                // refused first connection fails the layer instead of keeping the process alive.
                await instance.stop({ close: true, graceful: false }).catch(() => undefined);
                throw cause;
              }
              return instance;
            },
            catch: (cause) => new JobRunnerStartError({ cause }),
          }),
          // pg-boss waits for running jobs up to its own timeout; the outer bound covers a pool close
          // that never answers, so shutdown always ends.
          (instance) =>
            Effect.tryPromise({
              try: () => instance.stop({ close: true, graceful: true, timeout: STOP_TIMEOUT_MS }),
              catch: (cause) => cause,
            }).pipe(
              Effect.timeout(STOP_TIMEOUT_MS + 10_000),
              Effect.catch((error) =>
                Effect.logWarning("jobs: pg-boss did not stop cleanly", error),
              ),
            ),
        );

        const enqueuePoolMax = yield* Config.schema(
          Schema.Int.check(Schema.isGreaterThan(0)),
          "MEND_JOBS_ENQUEUE_POOL_MAX",
        ).pipe(Config.withDefault(1));
        // These connections only hold short enqueue transactions. Worker polling stays in pg-boss's
        // own pool, so its queue metadata lookup cannot wait on a connection held by this transaction.
        const enqueuePool = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const pool = new Pool({
              connectionString: Redacted.value(databaseUrl),
              application_name: "mend-jobs-enqueue",
              max: enqueuePoolMax,
              connectionTimeoutMillis: 5000,
              statement_timeout: 5000,
              lock_timeout: 5000,
              query_timeout: 5000,
              idle_in_transaction_session_timeout: 5000,
            });
            pool.on("error", (error) => {
              runFork(
                Effect.logError("jobs: enqueue pool error").pipe(
                  Effect.annotateLogs({ error: error.message }),
                ),
              );
            });
            return pool;
          }),
          (pool) => Effect.promise(() => pool.end()),
        );

        // pg-boss v10+ requires queues to exist before send/work.
        const knownQueues = new Map<string, Promise<void>>();
        const ensureQueue = (name: string) =>
          Effect.tryPromise({
            try: () => {
              const known = knownQueues.get(name);
              if (known !== undefined) return known;
              const ready = (async () => {
                await boss.createQueue(name);
                // Prime pg-boss's metadata cache before taking a transaction connection. Only the
                // lookup and insert below belong in that bounded critical section.
                await boss.findJobs(name, { id: "00000000-0000-0000-0000-000000000000" });
              })().catch((cause: unknown) => {
                knownQueues.delete(name);
                throw cause;
              });
              knownQueues.set(name, ready);
              return ready;
            },
            catch: (cause) => new JobEnqueueError({ job: name, cause }),
          });

        const send = (job: JobSpec, db?: Db) =>
          boss.send(job.name, job.payload, {
            ...(db === undefined ? {} : { db }),
            ...(job.idempotencyKey === undefined ? {} : { singletonKey: job.idempotencyKey }),
            ...(job.startAfterSeconds === undefined ? {} : { startAfter: job.startAfterSeconds }),
            ...(job.retryDelaySeconds === undefined ? {} : { retryDelay: job.retryDelaySeconds }),
            retryLimit: job.retryLimit ?? 3,
            retryBackoff: true,
          });

        const enqueueKeyed = async (job: JobSpec, key: string) => {
          const client = await enqueuePool.connect();
          // pg accepts query_timeout per query, although @types/pg only declares it on ClientConfig.
          // A URL can override the client defaults, so every query and the server transaction get bounds.
          const query = (text: string, values?: unknown[]) => {
            const config = { text, values, query_timeout: 5000 };
            return client.query<Record<string, unknown>>(config);
          };
          let discard = false;
          try {
            // A lock waiter must observe its predecessor's committed insert on the next statement.
            await query("BEGIN ISOLATION LEVEL READ COMMITTED");
            await query("SET LOCAL statement_timeout = '5s'");
            await query("SET LOCAL lock_timeout = '5s'");
            await query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
            // JSON frames arbitrary names/keys without separator collisions. Hash collisions only
            // serialize unrelated keys; they cannot admit duplicate live jobs.
            await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
              JSON.stringify(["mend-live-job-v1", "pgboss", job.name, key]),
            ]);
            const db: Db = {
              executeSql: query,
            };
            const live = (await boss.findJobs(job.name, { key, db })).filter((item) =>
              LIVE_JOB_STATES.has(item.state),
            );
            const result: Enqueued =
              live.length === 0
                ? queuedOrDropped(await send(job, db))
                : { _tag: "Absorbed", running: live.every((item) => item.state === "active") };
            await query("COMMIT");
            return result;
          } catch (cause) {
            discard = true;
            try {
              await query("ROLLBACK");
            } catch (rollbackCause) {
              throw new JobRollbackError({ cause, rollbackCause });
            }
            throw cause;
          } finally {
            client.release(discard);
          }
        };

        // A PRODUCER span: it reads as `queue.publish — <queue>`, and its attempts join it.
        const enqueue = Effect.fn("JobRunner.enqueue", { kind: "producer" })(function* (
          spec: JobSpec,
        ) {
          // The job carries this span's context, so its attempts join the trace that queued it.
          const job: JobSpec = {
            ...spec,
            payload: yield* withTraceEnvelope(spec.payload, spec.trace),
          };
          yield* Effect.annotateCurrentSpan({
            "messaging.system": "pg-boss",
            "messaging.destination.name": job.name,
          });
          yield* ensureQueue(job.name);
          const key = job.idempotencyKey;
          const request = Effect.tryPromise({
            try: () =>
              key === undefined ? send(job).then(queuedOrDropped) : enqueueKeyed(job, key),
            catch: (cause) => new JobEnqueueError({ job: job.name, cause }),
          });
          // Await the bounded transaction's commit/rollback and release before honoring interruption.
          // Returning early from an uncancelled pg Promise could leave a lock or insert running.
          // Capture failures inside the mask, then replay outside it so a pending abort is observed.
          const result = yield* key === undefined
            ? request
            : Effect.uninterruptible(Effect.exit(request)).pipe(Effect.flatMap((exit) => exit));
          if (result._tag === "Absorbed") {
            yield* Effect.logDebug("jobs: enqueue dropped · the key's job is still live").pipe(
              Effect.annotateLogs({ job: job.name, key, running: result.running }),
            );
          }
          return result;
        });

        const work = Effect.fn("JobRunner.work")(function* <E>(
          name: string,
          handler: (payload: unknown) => Effect.Effect<void, E>,
          options?: WorkOptions,
        ) {
          yield* ensureQueue(name).pipe(
            Effect.mapError((error) => new JobWorkerError({ job: name, cause: error.cause })),
          );
          // pg-boss calls back outside any fiber (a host bridge): each attempt runs with this
          // process's services (its tracer, logger and error reporter), under a span of its own
          // (`processAttempt`), never the span or scope of the fiber that registered the worker.
          const context = yield* capturedServices<never>();
          const run = Effect.runPromiseWith(context);
          const localConcurrency = options?.localConcurrency ?? 1;
          yield* Effect.tryPromise({
            try: () =>
              boss.work(name, { localConcurrency, includeMetadata: true }, async (jobs) => {
                for (const job of jobs) {
                  // The handler's death must still fail the job into pg-boss
                  // retry — but never silently. Without these taps the reason
                  // lives only in the jobs table, and the server log shows a
                  // clean 200 for the enqueue and then nothing at all.
                  const attempt = {
                    queue: name,
                    id: job.id,
                    data: job.data,
                    retryCount: job.retryCount,
                    createdOn: job.createdOn,
                  };
                  await run(
                    processAttempt(attempt, (payload) =>
                      Effect.flatMap(Clock.currentTimeMillis, (started) => {
                        const elapsed = Clock.currentTimeMillis.pipe(
                          Effect.map((at) => at - started),
                        );
                        return Effect.annotateLogs(Effect.logInfo("job started"), {
                          job: name,
                          jobId: job.id,
                        }).pipe(
                          Effect.andThen(handler(payload)),
                          Effect.tap(() =>
                            Effect.flatMap(elapsed, (durationMs) =>
                              Effect.annotateLogs(Effect.logInfo("job completed"), {
                                job: name,
                                jobId: job.id,
                                durationMs,
                              }),
                            ),
                          ),
                          // A typed failure or a defect rejects the attempt, which pg-boss
                          // retries; an interrupt is the process stopping, not the job failing.
                          Effect.tapCause((cause) =>
                            Cause.hasInterruptsOnly(cause)
                              ? Effect.void
                              : Effect.flatMap(elapsed, (durationMs) =>
                                  Effect.annotateLogs(
                                    Effect.logError(
                                      "job failed — pg-boss retries until the limit, then dead-letters",
                                      cause,
                                    ),
                                    { job: name, jobId: job.id, durationMs },
                                  ),
                                ),
                          ),
                        );
                      }),
                    ),
                  );
                }
              }),
            catch: (cause) => new JobWorkerError({ job: name, cause }),
          });
        });

        return { enqueue, work };
      }),
    );

  /**
   * Existing inline test engine. A seen key remains consumed after its handler completes;
   * PostgreSQL lifecycle guarantees are exercised through JobRunner.layer.
   */
  static readonly layerTest: Layer.Layer<JobRunner> = Layer.sync(JobRunner, () => {
    const handlers = new Map<string, (payload: unknown) => Effect.Effect<void, unknown>>();
    const seenKeys = new Set<string>();

    const enqueue = (job: JobSpec): Effect.Effect<Enqueued, JobEnqueueError> =>
      Effect.gen(function* () {
        if (job.idempotencyKey !== undefined) {
          if (seenKeys.has(job.idempotencyKey)) return queuedOrDropped(null);
          seenKeys.add(job.idempotencyKey);
        }
        const handler = handlers.get(job.name);
        const id = crypto.randomUUID();
        if (handler !== undefined)
          // The inline engine has no retry: a handler's typed failure surfaces at the enqueue as a
          // defect, as it would in the jobs table.
          yield* processAttempt(
            { queue: job.name, id, data: yield* withTraceEnvelope(job.payload, job.trace) },
            handler,
          ).pipe(Effect.orDie);
        return queuedOrDropped(id);
      });

    const work = <E>(name: string, handler: (payload: unknown) => Effect.Effect<void, E>) =>
      Effect.sync(() => void handlers.set(name, handler));

    return { enqueue, work };
  });
}
