import { Stream } from "effect";
import { Sse } from "effect/encoding";
import { HttpServerResponse } from "effect/http";

const encoder = new TextEncoder();

/**
 * An event stream's headers: nothing between Mend and the client may hold frames back. `no-transform`
 * keeps a compressing proxy from buffering them, and `x-accel-buffering: no` tells nginx not to.
 */
export const SSE_HEADERS = {
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
} as const;

/** One frame: its `id:` and its `data:` (a JSON document, on as many lines as it has). */
export const sseFrame = (id: string, data: string): string =>
  Sse.encoder.write({ _tag: "Event", event: "message", id, data });

/** A comment frame, which every client ignores: it keeps proxies from closing an idle stream. */
export const sseComment = (text: string): string => `: ${text}\n\n`;

/** The response for a stream of encoded frames. */
export const sseResponse = <E>(frames: Stream.Stream<string, E>) =>
  HttpServerResponse.stream(frames.pipe(Stream.map((frame) => encoder.encode(frame))), {
    contentType: "text/event-stream",
    headers: SSE_HEADERS,
  });
