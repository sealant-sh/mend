import { RESUBSCRIBE_MS } from "@mend/api-contracts/sse";
import { Schema } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FOREGROUND_RESTART_MS, openMachine } from "@/data/machine";
import { fakeEventStreams, requestUrl } from "@/test/fake-fetch";

const app = vi.hoisted(() => ({ listeners: new Array<(state: string) => void>() }));

vi.mock("react-native", async (importActual) => ({
  ...(await importActual<typeof import("react-native")>()),
  AppState: {
    currentState: "active",
    addEventListener: (_type: "change", listener: (state: string) => void) => {
      app.listeners.push(listener);
      return { remove: () => void (app.listeners = app.listeners.filter((l) => l !== listener)) };
    },
  },
}));

const Tick = Schema.Struct({ n: Schema.Number });
const moveTo = (state: string) => {
  for (const listener of app.listeners) listener(state);
};

/** A machine whose stream answers come from `answer`, each request noted with its resume point. */
const serving = (answer: (attempt: number, init: RequestInit | undefined) => Response) => {
  const asked: Array<string | null> = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (requestUrl(input).pathname !== "/api/stream") throw new Error("only the stream is read");
    asked.push(new Headers(init?.headers).get("last-event-id"));
    return Promise.resolve(answer(asked.length, init));
  });
  return asked;
};

describe("a machine's event stream on the phone", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    app.listeners = [];
  });

  it("is subscribed again after a wait when the machine refuses it, saying it stopped", async () => {
    const streams = fakeEventStreams();
    // Refused (a sign-in not taken yet), then answered.
    const asked = serving((attempt, init) =>
      attempt === 1 ? new Response(null, { status: 401 }) : streams.respond(init),
    );
    const { machine, end } = openMachine({ url: "https://a.example", token: "t" });
    const heard: Array<number> = [];
    let ends = 0;
    machine.subscribe(
      "/stream",
      Tick,
      (tick) => heard.push(tick.n),
      () => (ends += 1),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RESUBSCRIBE_MS[0] ?? 0);
    streams.say({ n: 1 });
    await vi.advanceTimersByTimeAsync(10);
    expect(heard).toEqual([1]);
    // No frame had an id before the stop: the machine is asked to say what may have been missed.
    expect(asked).toEqual([null, "0"]);
    expect(ends).toBe(1);
    end();
    expect(ends).toBe(2);
  });

  it("opens a stream again on returning to the foreground after a while away", async () => {
    const streams = fakeEventStreams();
    const asked = serving((_attempt, init) => streams.respond(init));
    const { machine, end } = openMachine({ url: "https://a.example", token: "t" });
    machine.subscribe("/stream", Tick, () => undefined);
    await vi.advanceTimersByTimeAsync(10);
    streams.say({ n: 1 });
    await vi.advanceTimersByTimeAsync(10);
    expect(asked).toHaveLength(1);

    // A moment away keeps the stream it has.
    moveTo("background");
    await vi.advanceTimersByTimeAsync(1_000);
    moveTo("active");
    await vi.advanceTimersByTimeAsync(10);
    expect(asked).toHaveLength(1);

    // Long enough away for the phone to have suspended its sockets: opened again at once, from
    // the last frame it heard.
    moveTo("background");
    await vi.advanceTimersByTimeAsync(FOREGROUND_RESTART_MS);
    moveTo("active");
    await vi.advanceTimersByTimeAsync(10);
    expect(asked).toEqual([null, "1"]);
    end();
    expect(app.listeners).toHaveLength(0);
  });
});
