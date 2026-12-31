/**
 * Server-sent events, read from a `fetch` body rather than `EventSource`: the page sets
 * `Last-Event-ID` itself, sees the status of each attempt (401, 404, 409), and bounds what it
 * holds. A frame is `id`, `event` and `data` lines ended by a blank line; a line starting with `:`
 * is a comment (the server's keep-alive). Bytes may arrive split anywhere, even inside a character.
 */

export interface Frame {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
}

/** The most bytes of one frame this page holds; a larger one is dropped and said. */
export const MAX_FRAME = 4 * 1024 * 1024;

/** A reader of an event stream's text, a piece at a time. */
export class SseParser {
  private buffer = "";
  private id: string | null = null;
  private event = "";
  private data: string[] = [];
  private size = 0;
  /** Frames dropped for being larger than MAX_FRAME. */
  dropped = 0;

  /** The frames `text` completes. */
  push(text: string): Frame[] {
    this.buffer += text;
    const frames: Frame[] = [];
    for (;;) {
      const nl = this.buffer.search(/\r\n|\r|\n/);
      if (nl < 0) break;
      // A "\r" last of all may be the start of "\r\n": wait for the next piece to tell.
      if (nl === this.buffer.length - 1 && this.buffer.endsWith("\r")) break;
      const ending = this.buffer.startsWith("\r\n", nl) ? 2 : 1;
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + ending);
      const done = this.line(line);
      if (done !== null) frames.push(done);
    }
    if (this.buffer.length > MAX_FRAME) {
      // A line with no end in sight: whatever frame it belongs to is dropped.
      this.buffer = "";
      this.reset();
      this.dropped += 1;
    }
    return frames;
  }

  private reset() {
    this.event = "";
    this.data = [];
    this.size = 0;
  }

  private line(line: string): Frame | null {
    if (line === "") {
      if (this.data.length === 0 && this.event === "") return null;
      const frame = { id: this.id, event: this.event === "" ? "message" : this.event, data: this.data.join("\n") };
      this.reset();
      return frame;
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.size += value.length;
      if (this.size > MAX_FRAME) {
        this.reset();
        this.dropped += 1;
        return null;
      }
      this.data.push(value);
    } else if (field === "event") this.event = value;
    else if (field === "id" && !value.includes("\u0000")) this.id = value;
    return null;
  }
}

/** Waits before the n-th try again (from 0): 1, 2, 4, 8, then 16 s, each with up to a quarter more. */
export const backoffMs = (n: number, random: () => number = Math.random): number => {
  const base = 1000 * 2 ** Math.min(n, 4);
  return Math.round(base + base * 0.25 * random());
};
