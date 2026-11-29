/**
 * Where a terminal client is in a session's output on `/api/tty` (apps/api/src/routes/tty.ts), so
 * a reconnect carries on from the next record instead of replaying the whole session over a screen
 * that already shows it. Before each binary output frame the server sends
 * `{"t":"seq","sequence":"<n>"}`, the journal sequence of the bytes that follow; the client asks
 * for `?from=<last sequence + 1>` when it attaches again.
 *
 * A server that sends no cursor frames (one older than them) leaves the cursor unknown, and the
 * next attach replays from 0 onto a cleared screen, as every attach did before. Plain TypeScript
 * with no dependency: the web terminal, the phone and the VS Code extension all load it.
 */

/** What one text frame from `/api/tty` said. */
export type TtyTextFrame = "end" | "cursor" | "other";

/** The next attach: its `?from=`, and whether it carries on from what is on screen. */
export interface TtyAttachPoint {
  readonly from: string;
  /** False when the attach replays from 0: the client clears its screen before drawing. */
  readonly resumes: boolean;
}

export interface TtyCursor {
  /** Where the next attach starts. Call once per connection, before opening it. */
  readonly attachPoint: () => TtyAttachPoint;
  /** Reads one text frame; the cursor frame is kept for the binary frame after it. */
  readonly text: (data: string) => TtyTextFrame;
  /** One binary frame was drawn: the cursor moves to it, or is lost when none named it. */
  readonly drawn: () => void;
}

const DECIMAL = /^(0|[1-9]\d*)$/u;

/** `value + 1` for a decimal string of any length: a journal sequence is a `bigint` on the server. */
export const nextSequence = (value: string): string => {
  const digits = value.split("");
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    if (digits[index] !== "9") {
      digits[index] = String(Number(digits[index]) + 1);
      return digits.join("");
    }
    digits[index] = "0";
  }
  return `1${digits.join("")}`;
};

const frameOf = (data: string): TtyTextFrame | { readonly sequence: string } => {
  let frame: unknown;
  try {
    frame = JSON.parse(data);
  } catch {
    return "other";
  }
  if (typeof frame !== "object" || frame === null || !("t" in frame)) return "other";
  if (frame.t === "end") return "end";
  if (
    frame.t === "seq" &&
    "sequence" in frame &&
    typeof frame.sequence === "string" &&
    DECIMAL.test(frame.sequence)
  ) {
    return { sequence: frame.sequence };
  }
  return "other";
};

export const makeTtyCursor = (): TtyCursor => {
  /** The sequence of the last record drawn; null before any, or when a frame came unnamed. */
  let last: string | null = null;
  /** The sequence the last cursor frame named for the binary frame after it. */
  let named: string | null = null;
  return {
    attachPoint: () => {
      named = null;
      return last === null
        ? { from: "0", resumes: false }
        : { from: nextSequence(last), resumes: true };
    },
    text: (data) => {
      const frame = frameOf(data);
      if (typeof frame === "string") return frame;
      named = frame.sequence;
      return "cursor";
    },
    drawn: () => {
      last = named;
      named = null;
    },
  };
};
