import { Schema } from "effect";

/**
 * One frame's `data:` on `GET /api/processes/:id/logs/stream`: a process's terminal output as it
 * is written, read from the platform's output journal (sealant's `Sessions.output`). It replays
 * from the start, or from where the client was, then follows, and ends with `end` once the process
 * has ended. A settled process replays what it printed, then ends: the stream also reads a log
 * nothing writes to any more, with no polling.
 *
 * Each `output` frame's `id:` is the journal sequence to read next (the chunk's `sequence` + 1),
 * so a client that reconnects with it in `Last-Event-ID` (or `?after=`) gets every chunk after the
 * last it had, each once. A first connection reads from 0. These sequences count the output
 * journal, not the run's record that `GET /api/processes/:id/logs` pages through: the two cursors
 * do not mix.
 *
 * - `output`: one chunk, its bytes as base64 (`dataBase64`), as a page of the log carries them.
 * - `end`: the process ended; nothing follows, and the stream closes.
 * - `unavailable`: the platform would not read the log (the record is gone, or it refused); the
 *   stream closes and asking again will not change it.
 */
export const ProcessLogEvent = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("output"),
    sequence: Schema.String,
    dataBase64: Schema.String,
  }),
  Schema.Struct({
    t: Schema.Literal("end"),
    status: Schema.Literals(["exited", "failed"]),
    exitCode: Schema.NullOr(Schema.Int),
  }),
  Schema.Struct({ t: Schema.Literal("unavailable"), message: Schema.String }),
]).pipe(Schema.toTaggedUnion("t"));
export type ProcessLogEvent = typeof ProcessLogEvent.Type;

/** The stream's path on Mend's API origin (and the web app's, which forwards `/api`). */
export const processLogStreamPath = (processId: string): string =>
  `/api/processes/${encodeURIComponent(processId)}/logs/stream`;

/** Whether nothing follows this frame: the stream has closed for good. */
export const isFinalProcessLogEvent = (event: ProcessLogEvent): boolean => event.t !== "output";
