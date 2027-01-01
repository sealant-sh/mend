import { conforms } from "./conforms.ts";
import { type Answers, type Bodies, type ErrorBody, OPERATIONS, type OperationId, SCHEMAS } from "./generated.ts";

/**
 * How a call to the API ended. A page shows a failure in its own words (`src/lib/words.ts`), from
 * the server's code and words, never from an exception's text.
 */
export type Result<T> =
  | { readonly ok: true; readonly status: number; readonly data: T; readonly headers: Headers }
  | { readonly ok: false; readonly failure: Failure };

export type Failure =
  /** The server answered with a refusal: its status, code and words. */
  | {
      readonly kind: "refused";
      readonly status: number;
      readonly code: string;
      readonly message: string;
      /** Seconds the server asked to wait (`Retry-After`), when it said. */
      readonly retryAfter: number | null;
    }
  /** No answer: the server is down, or the network between. Nothing is known to have happened. */
  | { readonly kind: "unreachable" }
  /** An answer this console cannot read: not JSON, or not the API's shape. */
  | { readonly kind: "unreadable"; readonly status: number };

/** The most bytes of an answer this console reads; the API's bodies are far smaller. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export const retryAfterOf = (headers: Headers): number | null => {
  const value = headers.get("Retry-After");
  if (value === null) return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export const isErrorBody = (v: unknown): v is ErrorBody =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as { error?: unknown }).error === "string" &&
  typeof (v as { message?: unknown }).message === "string";

/** Reads an answer's JSON, bounded; `undefined` when it is not JSON. */
const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (text.length > MAX_ANSWER_BYTES) return undefined;
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

export interface CallOptions {
  readonly method?: "GET" | "POST";
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  /** The request's operation id (`Mend-Operation`): sent again under it, it acts once. */
  readonly operation?: string;
}

/** A new operation id: 16 random bytes in hex, made once for each thing a person asks. */
export const newOperation = (): string => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
};

/**
 * Calls the API at `path` on this origin, with the sign-in cookie, and reads its answer. `check`
 * says whether a success's body is the shape the page needs.
 */
export const call = async <T>(path: string, check: (v: unknown, status: number) => string | null, options: CallOptions = {}): Promise<Result<T>> => {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(options.operation === undefined ? {} : { "Mend-Operation": options.operation }),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch {
    return { ok: false, failure: { kind: "unreachable" } };
  }
  let value: unknown;
  try {
    value = await readJson(response);
  } catch {
    return { ok: false, failure: { kind: "unreachable" } };
  }
  if (response.ok) {
    if (value === undefined || check(value, response.status) !== null) return { ok: false, failure: { kind: "unreadable", status: response.status } };
    return { ok: true, status: response.status, data: value as T, headers: response.headers };
  }
  if (isErrorBody(value)) {
    return {
      ok: false,
      failure: { kind: "refused", status: response.status, code: value.error, message: value.message, retryAfter: retryAfterOf(response.headers) },
    };
  }
  // A proxy's own page, or a server too old to say: a refusal with no words of the API's.
  if (response.status === 502 || response.status === 504) return { ok: false, failure: { kind: "unreachable" } };
  return { ok: false, failure: { kind: "refused", status: response.status, code: "", message: "", retryAfter: retryAfterOf(response.headers) } };
};

const resolve = (ref: string) => SCHEMAS[ref.replace("#/components/schemas/", "")];

type BodyOf<Op extends OperationId> = Op extends keyof Bodies ? Bodies[Op] : never;
type AnswerOf<Op extends OperationId> = Op extends keyof Answers ? Answers[Op] : null;

/**
 * Calls operation `op` of the API's document (generated.ts), at its method and path, with `id` in
 * place of `{id}` and each of `at`'s in place of its own name (`{terminal}`), and `query`'s
 * parameters after it. A success's body is checked against the schema the document names for its
 * status, as `std.json.decode` reads it: one that does not conform is `unreadable`, never taken.
 */
export const request = <Op extends OperationId>(
  op: Op,
  options: { readonly id?: string; readonly at?: Readonly<Record<string, string>>; readonly query?: Readonly<Record<string, string>>; readonly body?: BodyOf<Op>; readonly signal?: AbortSignal; readonly operation?: string } = {},
): Promise<Result<AnswerOf<Op>>> => {
  const o = OPERATIONS[op];
  // A ':' stays as it is: a path may hold one, and a Git login's host names its port with one.
  const segment = (v: string) => encodeURIComponent(v).replaceAll("%3A", ":");
  let at: string = options.id === undefined ? o.path : o.path.replace("{id}", segment(options.id));
  for (const [name, v] of Object.entries(options.at ?? {})) at = at.replace(`{${name}}`, segment(v));
  const query = options.query === undefined ? "" : new URLSearchParams(options.query).toString();
  const path = query === "" ? at : `${at}?${query}`;
  const answers = o.answers as Readonly<Record<string, { readonly kind: string; readonly schema?: string | null }>>;
  const check = (v: unknown, status: number): string | null => {
    // A status the document does not name for this operation is no answer this client can read.
    const answer = answers[String(status)];
    if (answer === undefined) return `status ${status} is not one ${op} answers`;
    const name = answer.schema;
    if (answer.kind !== "json" || name === undefined || name === null) return null;
    const schema = SCHEMAS[name];
    return schema === undefined ? `no schema ${name}` : conforms(v, schema, resolve);
  };
  return call<AnswerOf<Op>>(path, check, {
    method: o.method === "POST" ? "POST" : "GET",
    ...(options.body === undefined ? (o.method === "POST" ? { body: {} } : {}) : { body: options.body }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.operation === undefined ? {} : { operation: options.operation }),
  });
};
