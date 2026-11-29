// What a fake server reads off a request. The code under test passes a string or URL and a JSON
// string body; anything else fails the test loudly instead of reading "[object Request]".

/** The URL a fake server was asked for. */
export const requestUrl = (input: RequestInfo | URL): URL =>
  new URL(input instanceof Request ? input.url : input);

/** The JSON a request carried as its body. */
export const jsonBody = (init: RequestInit | undefined): unknown => {
  const body = init?.body;
  if (typeof body !== "string") throw new Error("Expected a JSON string body");
  return JSON.parse(body);
};

/** Whether a request is the pairing's event stream, which every fake answers the same way. */
export const isEventStream = (input: RequestInfo | URL): boolean =>
  requestUrl(input).pathname === "/api/events";

/**
 * A machine's live event streams: each request is answered with one held open until it is called
 * off or cancelled (`onEnd` then runs), and `say` sends a frame on every stream still open.
 */
export const fakeEventStreams = () => {
  const open = new Set<ReadableStreamDefaultController<Uint8Array>>();
  let frames = 0;
  return {
    respond: (init: RequestInit | undefined, onEnd?: () => void): Response => {
      let held: ReadableStreamDefaultController<Uint8Array> | null = null;
      const end = () => {
        if (held === null || !open.delete(held)) return;
        onEnd?.();
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          held = controller;
          open.add(controller);
          init?.signal?.addEventListener(
            "abort",
            () => {
              end();
              controller.error(init.signal?.reason);
            },
            { once: true },
          );
        },
        cancel: end,
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
    say: (event: unknown) => {
      frames += 1;
      const frame = new TextEncoder().encode(`id: ${frames}\ndata: ${JSON.stringify(event)}\n\n`);
      for (const controller of open) controller.enqueue(frame);
    },
  };
};

/** A live event stream that says nothing, held open until its request is called off. */
export const quietEventStream = (init: RequestInit | undefined, onEnd?: () => void): Response =>
  fakeEventStreams().respond(init, onEnd);
