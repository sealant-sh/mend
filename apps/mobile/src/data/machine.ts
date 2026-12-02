import { followSse, type SseFollow } from "@mend/api-contracts/sse";
import { Effect, type Schema } from "effect";
import { fetch as streamingFetch } from "expo/fetch";
import { AppState } from "react-native";

import { failureLogLine, failureWords, NO_ANSWER } from "@/data/failure-words";
import type { Connection } from "@/data/pairing-config";
import { pairingKeyOf, serverUrlOf, type PairingKey } from "@/data/pairing-key";
import { heard, Unreachable } from "@/data/reachability";

/**
 * The server answered and said no (or did not answer: status 0). `message` is what a person reads
 * (`failureWords`): the server's own sentence when it gave one, else words for its tag or status.
 * The call and the status stay in the log.
 */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The refusal's `_tag`, when the body carried one: for code that branches on it. */
    readonly tag: string | null = null,
    /** True when `message` is the server's own sentence; false for words Mend chose. */
    readonly serverWords: boolean = false,
  ) {
    super(message);
  }
}

export class PairingEnded extends Error {
  constructor() {
    super("The phone is no longer paired with the machine this was for.");
  }
}

/** A refusal as an `ApiError` in words, its call, status and tag logged. */
const refusal = (method: string, route: string, status: number, body: unknown): ApiError => {
  console.warn(failureLogLine(`${method} ${route}`, status, body));
  const failure = failureWords(status, body);
  return new ApiError(failure.words, status, failure.tag, failure.serverWords !== null);
};

type WriteMethod = "POST" | "PUT" | "DELETE";

/** An upload in flight: its answer, and a way to call it off. */
export interface Upload<T> {
  readonly result: Promise<T>;
  readonly abort: () => void;
}

export interface Machine {
  readonly key: PairingKey;
  readonly connection: { readonly url: string; readonly token: string };
  readonly read: <T>(route: string) => Promise<T>;
  /**
   * With `deadlineMs`, a write not answered in time is called off as one with no answer, and one
   * in flight when the pairing ends is called off with `PairingEnded`.
   */
  readonly write: <T>(
    method: WriteMethod,
    route: string,
    body?: unknown,
    deadlineMs?: number,
  ) => Promise<T>;
  readonly writeNoContent: (method: WriteMethod, route: string, body?: unknown) => Promise<void>;
  /**
   * POSTs over XMLHttpRequest, so a caller can show how much has gone up: fetch reports no upload
   * progress.
   */
  readonly upload: (
    route: string,
    body: unknown,
    onProgress?: (fraction: number) => void,
  ) => Upload<unknown>;
  /**
   * Follows one of the machine's event streams (`/events`, `/sessions/:id/stream`) over the shared
   * client and `expo/fetch`, the fetch that streams on a phone: each frame's data to `onMessage`,
   * in order, across reconnects, until the returned stop is called or the pairing ends. A stream
   * the server refuses, or that breaks, is subscribed again after a growing wait, and at once when
   * the app comes back to the foreground, from where it got to. `onEnd` runs each time it stops
   * delivering: on such a stop, and once when it is stopped. A frame that does not decode is
   * dropped.
   */
  readonly subscribe: <A>(
    route: string,
    schema: Schema.Decoder<A>,
    onMessage: (data: A) => void,
    onEnd?: () => void,
  ) => () => void;
}

/**
 * A stream silent past two of the server's heartbeats (25 s on `/events`, 20 s on a conversation)
 * is dead, as a phone's connection is after a network change, and opened again.
 */
const STREAM_IDLE = "50 seconds";

/**
 * Away this long, a stream held open across the background may be dead without knowing it (iOS
 * suspends the app's sockets): it is opened again on return rather than left to its idle timeout.
 */
export const FOREGROUND_RESTART_MS = 5_000;

const parsedOrNull = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

export const openMachine = (
  pairing: Pick<Connection, "url" | "token">,
): { readonly machine: Machine; readonly end: () => void } => {
  const connection = { url: serverUrlOf(pairing.url), token: pairing.token.trim() };
  const key = pairingKeyOf(connection);
  const lifetime = new AbortController();
  const ended = lifetime.signal;
  const heardWhilePaired = (yes: boolean) => {
    if (!ended.aborted) heard(key, yes);
  };
  const address = (route: string) => `${connection.url}/api${route}`;
  const bearer = `Bearer ${connection.token}`;
  const noAddress = () => new ApiError("Set the server URL in Settings first.", 0);

  const send = async (
    method: "GET" | WriteMethod,
    route: string,
    body: unknown,
    signal: AbortSignal | undefined,
  ): Promise<Response> => {
    if (connection.url === "") throw noAddress();
    const response = await fetch(address(route), {
      method,
      headers: { "content-type": "application/json", authorization: bearer },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal === undefined ? {} : { signal }),
    }).catch((cause: unknown) => {
      heardWhilePaired(false);
      throw new Unreachable(NO_ANSWER, { cause });
    });
    heardWhilePaired(true);
    if (!response.ok) {
      let parsed: unknown = null;
      try {
        parsed = await response.json();
      } catch {
        // Not JSON — words for the status stand.
      }
      throw refusal(method, route, response.status, parsed);
    }
    return response;
  };

  const write = async <T>(
    method: WriteMethod,
    route: string,
    body?: unknown,
    deadlineMs?: number,
  ): Promise<T> => {
    if (deadlineMs === undefined) return (await send(method, route, body, undefined)).json();
    if (ended.aborted) throw new PairingEnded();
    const call = new AbortController();
    const callOff = () => call.abort();
    const timer = setTimeout(callOff, deadlineMs);
    ended.addEventListener("abort", callOff);
    try {
      return await (await send(method, route, body, call.signal)).json();
    } catch (error) {
      throw ended.aborted ? new PairingEnded() : error;
    } finally {
      clearTimeout(timer);
      ended.removeEventListener("abort", callOff);
    }
  };

  const read = async <T>(route: string): Promise<T> => {
    if (ended.aborted) throw new PairingEnded();
    try {
      return await (await send("GET", route, undefined, ended)).json();
    } catch (error) {
      throw ended.aborted ? new PairingEnded() : error;
    }
  };

  const upload = (
    route: string,
    body: unknown,
    onProgress?: (fraction: number) => void,
  ): Upload<unknown> => {
    const request = new XMLHttpRequest();
    const callOff = () => request.abort();
    const result = new Promise<unknown>((resolve, reject) => {
      if (connection.url === "") {
        reject(noAddress());
        return;
      }
      if (ended.aborted) {
        reject(new PairingEnded());
        return;
      }
      request.open("POST", address(route));
      request.setRequestHeader("content-type", "application/json");
      request.setRequestHeader("authorization", bearer);
      request.timeout = 120_000;
      request.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable && event.total > 0) onProgress?.(event.loaded / event.total);
      });
      const settled = (then: () => void) => () => {
        ended.removeEventListener("abort", callOff);
        then();
      };
      request.addEventListener(
        "load",
        settled(() => {
          heardWhilePaired(true);
          const answer = parsedOrNull(request.responseText);
          if (request.status >= 200 && request.status < 300) resolve(answer);
          else reject(refusal("POST", route, request.status, answer));
        }),
      );
      request.addEventListener(
        "error",
        settled(() => {
          heardWhilePaired(false);
          reject(new ApiError("The upload did not reach the machine.", 0));
        }),
      );
      request.addEventListener(
        "timeout",
        settled(() => reject(new ApiError("The machine did not answer the upload in time.", 0))),
      );
      request.addEventListener(
        "abort",
        settled(() =>
          reject(ended.aborted ? new PairingEnded() : new ApiError("The upload was cancelled.", 0)),
        ),
      );
      ended.addEventListener("abort", callOff);
      request.send(JSON.stringify(body));
    });
    return { result, abort: callOff };
  };

  /** Every stream followed now, woken together when the app comes back to the foreground. */
  const follows = new Set<SseFollow>();
  let backgroundedAt: number | null = null;
  const foreground = AppState.addEventListener("change", (state) => {
    if (state === "background" || state === "inactive") {
      backgroundedAt ??= Date.now();
      return;
    }
    if (state !== "active") return;
    const away = backgroundedAt === null ? 0 : Date.now() - backgroundedAt;
    backgroundedAt = null;
    for (const follow of follows) follow.wake({ restart: away >= FOREGROUND_RESTART_MS });
  });
  ended.addEventListener("abort", () => foreground.remove(), { once: true });

  const subscribe = <A>(
    route: string,
    schema: Schema.Decoder<A>,
    onMessage: (data: A) => void,
    onEnd?: () => void,
  ): (() => void) => {
    if (connection.url === "" || ended.aborted) {
      onEnd?.();
      return () => undefined;
    }
    let stopped = false;
    const follow = followSse({
      url: address(route),
      schema,
      fetch: streamingFetch,
      headers: { authorization: bearer },
      idleTimeout: STREAM_IDLE,
      onMalformed: () => Effect.void,
      // An answer is the machine heard; a drop says nothing a read would not say better.
      onConnection: (event) => {
        if (event._tag === "opened") heardWhilePaired(true);
      },
      onMessage: (message) => onMessage(message.data),
      onStopped: () => onEnd?.(),
    });
    follows.add(follow);
    const stop = () => {
      if (stopped) return;
      stopped = true;
      follows.delete(follow);
      ended.removeEventListener("abort", stop);
      follow.close();
      onEnd?.();
    };
    ended.addEventListener("abort", stop, { once: true });
    return stop;
  };

  return {
    machine: {
      key,
      connection,
      read,
      subscribe,
      write,
      writeNoContent: async (method, route, body) => {
        await send(method, route, body, undefined);
      },
      upload,
    },
    end: () => lifetime.abort(),
  };
};
