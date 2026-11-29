import { ProcessLogEvent, processLogStreamPath } from "@mend/api-contracts/process-log-events";
import { subscribeSse } from "@mend/api-contracts/sse";
import { useEffect, useState } from "react";

/** A log stream silent past two of its 20-second keepalives is dead, and opened again. */
const STREAM_IDLE = "50 seconds";

/**
 * Chunks kept; older ones fall away as new output arrives (the record keeps them). The view shows
 * the last `LOG_LINES_KEPT` lines of what is kept.
 */
export const LOG_CHUNKS_KEPT = 20_000;

export interface LogChunk {
  readonly dataBase64: string;
}

/** What the page holds of one process's log. */
export interface ServiceLogState {
  /** The stream answered: until then there is nothing to say about what it printed. */
  readonly opened: boolean;
  readonly chunks: ReadonlyArray<LogChunk>;
  /** The process ended: everything it printed is here, and nothing more will come. */
  readonly ended: boolean;
  /** Why the log could not be read, once the stream stopped for good. */
  readonly failure: string | null;
}

export const EMPTY_LOG: ServiceLogState = {
  opened: false,
  chunks: [],
  ended: false,
  failure: null,
};

/** The log after some frames: output appended (the oldest dropped past the cap), the end kept. */
export const withEvents = (
  log: ServiceLogState,
  events: ReadonlyArray<ProcessLogEvent>,
): ServiceLogState => {
  if (events.length === 0) return log;
  const added: Array<LogChunk> = [];
  let ended = log.ended;
  let failure = log.failure;
  for (const event of events) {
    if (event.t === "output") added.push({ dataBase64: event.dataBase64 });
    else if (event.t === "end") ended = true;
    else failure = event.message;
  }
  const chunks = added.length === 0 ? log.chunks : [...log.chunks, ...added];
  return {
    opened: true,
    chunks: chunks.length > LOG_CHUNKS_KEPT ? chunks.slice(-LOG_CHUNKS_KEPT) : chunks,
    ended,
    failure,
  };
};

export interface ServiceLog {
  readonly log: ServiceLogState;
  /** Reads the log again from its start: after a failure. */
  readonly retry: () => void;
}

/**
 * A process's output from its start, as it is written (`GET /api/processes/:id/logs/stream`): the
 * record replayed, then each chunk as the process prints it, until it ends. Nothing is read on a
 * timer; a dropped stream is opened again from the last chunk it delivered. Frames that arrive
 * together are applied in one render. Null `processId` (an adopted port, which has no process of
 * Mend's) reads nothing.
 */
export const useServiceLog = (processId: string | null): ServiceLog => {
  const [log, setLog] = useState<ServiceLogState>(EMPTY_LOG);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setLog(EMPTY_LOG);
    if (processId === null) return;
    const controller = new AbortController();
    let pending: Array<ProcessLogEvent> = [];
    let frame: number | null = null;
    const flush = () => {
      frame = null;
      const events = pending;
      pending = [];
      setLog((current) => withEvents(current, events));
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(flush);
    };
    subscribeSse({
      url: processLogStreamPath(processId),
      schema: ProcessLogEvent,
      idleTimeout: STREAM_IDLE,
      signal: controller.signal,
      onConnection: (event) => {
        if (event._tag === "opened") setLog((current) => ({ ...current, opened: true }));
      },
      onMessage: (message) => {
        pending.push(message.data);
        // The last frame: nothing follows, and the stream is closed here.
        if (message.data.t !== "output") controller.abort();
        schedule();
      },
      onError: (error) =>
        setLog((current) => ({ ...current, opened: true, failure: error.message })),
    });
    return () => {
      controller.abort();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [processId, attempt]);
  return { log, retry: () => setAttempt((count) => count + 1) };
};
