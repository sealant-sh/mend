import { call, type Failure, isErrorBody, type Result, retryAfterOf } from "#/api/client.ts";
import { conforms } from "#/api/conforms.ts";
import { type ChangeList, SCHEMAS } from "#/api/generated.ts";

/**
 * A session's change, read a piece at a time (docs/blood-api.md, "The record and the change"): the
 * files (`GET /sessions/{id}/change?turn=` or `?checkpoint=`), then each file's diff when it is opened
 * (`GET /sessions/{id}/diff?path=`). The server makes them with git on few workers, two for one
 * person, and answers `503 busy` past that; a checkpoint still being made is `503 making`. So the
 * page queues its own reads, two at a time, and reads a busy or making one again after the wait
 * the server asks for: a person sees "waiting", never an error for that alone.
 */

const resolve = (ref: string) => SCHEMAS[ref.replace("#/components/schemas/", "")];

/**
 * Which change is shown: the whole session's (`""`), one turn's (`t3`), or the session's at one
 * checkpoint (`c12`), the one an ask to publish was made at.
 */
export type Which = "" | `t${number}` | `c${number}`;

export const turnChange = (ordinal: number): Which => `t${ordinal}`;
export const checkpointChange = (n: number): Which => `c${n}`;

/** The query that asks for a change: `turn=3`, `checkpoint=12`, or none for the whole session's. */
export const whichQuery = (which: Which): string => (which === "" ? "" : which.startsWith("t") ? `turn=${which.slice(1)}` : `checkpoint=${which.slice(1)}`);

/** The files of the session's change, of one turn's, or at one checkpoint. */
export const readChange = (session: string, which: Which): Promise<Result<ChangeList>> => {
  const schema = SCHEMAS["ChangeList"];
  const q = whichQuery(which);
  const query = q === "" ? "" : `?${q}`;
  return call<ChangeList>(`/sessions/${encodeURIComponent(session)}/change${query}`, (v) => (schema === undefined ? "no schema" : conforms(v, schema, resolve)));
};

/** One file's diff, by its path as the change lists it, as git's text. */
export const readDiff = async (session: string, path: string, which: Which, fetcher: typeof fetch = (...a) => fetch(...a)): Promise<Result<string>> => {
  const q = whichQuery(which);
  const query = `?path=${encodeURIComponent(path)}${q === "" ? "" : `&${q}`}`;
  let response: Response;
  try {
    response = await fetcher(`/sessions/${encodeURIComponent(session)}/diff${query}`, { credentials: "same-origin", cache: "no-store", headers: { Accept: "text/x-diff, application/json" } });
  } catch {
    return { ok: false, failure: { kind: "unreachable" } };
  }
  if (response.ok) {
    try {
      return { ok: true, status: response.status, data: await response.text(), headers: response.headers };
    } catch {
      return { ok: false, failure: { kind: "unreachable" } };
    }
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (isErrorBody(body)) return { ok: false, failure: { kind: "refused", status: response.status, code: body.error, message: body.message, retryAfter: retryAfterOf(response.headers) } };
  return { ok: false, failure: response.status === 502 || response.status === 504 ? { kind: "unreachable" } : { kind: "refused", status: response.status, code: "", message: "", retryAfter: retryAfterOf(response.headers) } };
};

/** Whether a refusal is the server asking to wait a moment, not a word on the read. */
export const waitable = (f: Failure): boolean => f.kind === "refused" && f.status === 503 && (f.code === "busy" || f.code === "making");

/**
 * Whether a read that failed may go well if tried again by the person: no answer, the server's own
 * failure, or its waits spent. A refusal of the read itself (`too_large`, `no_file`…) may not, nor
 * a server that keeps no saves (`no_store`), which stays so until it is started again.
 */
export const retryable = (f: Failure): boolean => f.kind === "unreachable" || (f.kind === "refused" && f.code !== "no_store" && (f.status >= 500 || f.status === 429));

/** Whether a refusal is the server saying it keeps no saves: no change, diff or landing until it is started with a store. */
export const noStore = (f: Failure): boolean => f.kind === "refused" && f.code === "no_store";

/** The longest wait between tries, and how many tries a read gets before it says what stopped it. */
const MAX_WAIT_MS = 5_000;
const MAX_TRIES = 30;

/**
 * Runs reads at most `limit` at a time, in the order they were asked; one the server is too busy
 * for, or whose checkpoint is still being made, is tried again after the wait it asks for.
 * `onWait` says, while a read waits, what for.
 */
export class ReadQueue {
  private running = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(
    private readonly limit = 2,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  private async slot(): Promise<void> {
    if (this.running < this.limit) {
      this.running += 1;
      return;
    }
    // Handed over by `release`, still counted: a read asked for in between finds no free slot.
    await new Promise<void>((r) => this.waiting.push(r));
  }

  private release() {
    const next = this.waiting.shift();
    if (next === undefined) this.running -= 1;
    else next();
  }

  async run<T>(read: () => Promise<Result<T>>, onWait?: (code: string) => void): Promise<Result<T>> {
    for (let tries = 1; ; tries += 1) {
      await this.slot();
      let r: Result<T>;
      try {
        r = await read();
      } finally {
        this.release();
      }
      if (r.ok || !waitable(r.failure) || tries >= MAX_TRIES) return r;
      const f = r.failure;
      onWait?.(f.kind === "refused" ? f.code : "");
      const wait = f.kind === "refused" && f.retryAfter !== null ? f.retryAfter * 1000 : 1000;
      await this.sleep(Math.min(Math.max(wait, 250), MAX_WAIT_MS));
    }
  }
}

/** A line of a diff, as it is drawn: what it is, its text, and its number on each side. */
export interface DiffLine {
  readonly kind: "hunk" | "context" | "added" | "removed" | "note";
  readonly text: string;
  readonly old: number | null;
  readonly new: number | null;
}

/**
 * Git's diff of one file as lines to draw: each hunk's header, then its lines with their numbers
 * on the old and new sides. The file's own header lines (`diff --git`, `index`, `---`, `+++`) are
 * left out, as the file's header shows them; "\ No newline at end of file" and a binary file's
 * words are kept as notes. Text that doesn't read as a diff is shown as notes, never dropped.
 */
export const parseDiff = (text: string): ReadonlyArray<DiffLine> => {
  const lines: DiffLine[] = [];
  let old = 0;
  let next = 0;
  let inHunk = false;
  for (const raw of text.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk !== null) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      inHunk = true;
      lines.push({ kind: "hunk", text: raw, old: null, new: null });
      continue;
    }
    if (!inHunk) {
      if (/^(diff --git |index |--- |\+\+\+ |new file mode |deleted file mode |old mode |new mode |similarity index |rename from |rename to |copy from |copy to )/.test(raw)) continue;
      if (raw !== "") lines.push({ kind: "note", text: raw, old: null, new: null });
      continue;
    }
    if (raw.startsWith("+")) lines.push({ kind: "added", text: raw.slice(1), old: null, new: next++ });
    else if (raw.startsWith("-")) lines.push({ kind: "removed", text: raw.slice(1), old: old++, new: null });
    else if (raw.startsWith(" ")) lines.push({ kind: "context", text: raw.slice(1), old: old++, new: next++ });
    else if (raw.startsWith("\\")) lines.push({ kind: "note", text: raw.slice(1).trim(), old: null, new: null });
    else if (raw.startsWith("diff --git ")) inHunk = false;
  }
  return lines;
};

/** A character drawn two columns wide in a monospaced font: East Asian wide and full-width, and emoji. */
const wide = (c: number): boolean =>
  (c >= 0x1100 && c <= 0x115f) ||
  (c >= 0x2e80 && c <= 0x303e) ||
  (c >= 0x3041 && c <= 0x33ff) ||
  (c >= 0x3400 && c <= 0x4dbf) ||
  (c >= 0x4e00 && c <= 0x9fff) ||
  (c >= 0xa000 && c <= 0xa4cf) ||
  (c >= 0xac00 && c <= 0xd7a3) ||
  (c >= 0xf900 && c <= 0xfaff) ||
  (c >= 0xfe30 && c <= 0xfe4f) ||
  (c >= 0xff00 && c <= 0xff60) ||
  (c >= 0xffe0 && c <= 0xffe6) ||
  (c >= 0x1f300 && c <= 0x1f64f) ||
  (c >= 0x1f900 && c <= 0x1f9ff) ||
  (c >= 0x20000 && c <= 0x3fffd);

/** A character drawn on the one before it, taking no column: combining marks, joiners, variation selectors. */
const zero = (c: number): boolean => (c >= 0x300 && c <= 0x36f) || (c >= 0x1ab0 && c <= 0x1aff) || (c >= 0x20d0 && c <= 0x20ff) || (c >= 0xfe20 && c <= 0xfe2f) || (c >= 0xfe00 && c <= 0xfe0f) || c === 0x200b || c === 0x200d;

/**
 * How many columns `text` takes in a monospaced font, as the browser draws it with
 * `white-space: pre`: a tab to its next stop (every `tab`, the browser's 8), a wide character two,
 * a mark drawn on the one before none. Known without measuring, so every part of a long diff is
 * given the same width.
 */
export const columnsOf = (text: string, tab = 8): number => {
  let n = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c === 0x09) n += tab - (n % tab);
    else if (zero(c)) continue;
    else n += wide(c) ? 2 : 1;
  }
  return n;
};
