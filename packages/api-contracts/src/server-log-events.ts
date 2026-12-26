import { Schema } from "effect";

/**
 * The processes of a Mend bundle whose output its operators can read (`scripts/bundle-supervisor.mjs`
 * names each one; `supervisor` is what the supervisor says itself).
 */
export const SERVER_LOG_SERVICES = [
  "mend-api",
  "mend-web",
  "sealant-api",
  "sealant-worker",
  "sealant-ssh-gateway",
  "sealant-migrate",
  "mend-t3-gateway",
  "supervisor",
] as const;
export const ServerLogService = Schema.Literals(SERVER_LOG_SERVICES);
export type ServerLogService = typeof ServerLogService.Type;

export const ServerLogLevel = Schema.Literals(["debug", "info", "warn", "error"]);
export type ServerLogLevel = typeof ServerLogLevel.Type;

/** One record as the supervisor keeps it: one line of output, or a line and its indented rest. */
export const ServerLogLine = Schema.Struct({
  /** ISO-8601, when the supervisor read it. */
  time: Schema.String,
  service: ServerLogService,
  stream: Schema.Literals(["stdout", "stderr"]),
  level: ServerLogLevel,
  /** What was printed, secrets removed, without colour codes. */
  message: Schema.String,
  /** The workspace the record names, when it names one. */
  workspaceId: Schema.optional(Schema.String),
  /** The session the record names, when it names one. */
  sessionId: Schema.optional(Schema.String),
});
export type ServerLogLine = typeof ServerLogLine.Type;

/**
 * One frame's `data:` on `GET /api/operator/logs/stream`, for the server's operators only (anyone
 * else gets 404, an access key 403):
 *
 * - `line`: a record, oldest first. The stream starts with the latest records kept (`?limit=`, at
 *   most 5,000), says `caught-up`, then sends each record as the process prints it.
 * - `caught-up`: what was kept has been sent; what follows is new.
 * - `unavailable`: this server keeps no output here (it does not run as the Mend bundle, as in
 *   development); the stream closes and asking again will not change it.
 *
 * `?service=` names the processes to read, comma-separated; all of them when absent.
 */
export const ServerLogEvent = Schema.Union([
  Schema.Struct({ t: Schema.Literal("line"), line: ServerLogLine }),
  Schema.Struct({ t: Schema.Literal("caught-up") }),
  Schema.Struct({ t: Schema.Literal("unavailable"), message: Schema.String }),
]).pipe(Schema.toTaggedUnion("t"));
export type ServerLogEvent = typeof ServerLogEvent.Type;

/** How many kept records the stream sends first, by default and at most. */
export const SERVER_LOG_BACKLOG = 2_000;
export const SERVER_LOG_BACKLOG_MAX = 5_000;

/** The stream's path on Mend's API origin (and the web app's, which forwards `/api`). */
export const serverLogStreamPath = (
  options: {
    readonly services?: ReadonlyArray<ServerLogService> | undefined;
    readonly limit?: number | undefined;
  } = {},
): string => {
  const query = new URLSearchParams();
  if (options.services !== undefined && options.services.length > 0)
    query.set("service", options.services.join(","));
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  const text = query.toString();
  return `/api/operator/logs/stream${text === "" ? "" : `?${text}`}`;
};
