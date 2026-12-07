import type { RegistryRow } from "@mend/acp";
import { EmbedClient, EmbedLink } from "@mend/api-contracts";
import { Option, Schema } from "effect";

import {
  type CommandError,
  CommandInputError,
  type CommandResult,
  commandExitCode,
  writeCommandResult,
} from "./command-result.ts";
import { redact } from "./doctor-bundle.ts";
import { usageOf } from "./help.ts";
import type { ApiCall } from "./pair.ts";
import { isSessionId } from "./run-scripts.ts";
import { MendRequestError } from "./server-request.ts";
import { isFlag } from "./shared.ts";

/**
 * `mend embed`: a one-use link to one session's page, for another tool's frame (docs/adr/0031,
 * decision 8). A tool's plugin runs it and switches on the four failure codes below, never on
 * words, so these strings are a published contract.
 */
export type EmbedFailureCode = "signed-out" | "no-session" | "refused" | "unreachable";

/** What `--json` answers on success: the link, and when it stops working. */
export interface EmbedLinkData {
  readonly url: string;
  /** ISO 8601. */
  readonly expiresAt: string;
}

/** What `no-session` carries: the thread that has no Mend session yet. */
export interface EmbedNoSessionData {
  readonly thread: string;
}

export type EmbedResult = CommandResult<EmbedLinkData | EmbedNoSessionData>;

export interface EmbedBoundary {
  /** The CLI's login and the calls made with it; throws when the login cannot be read. */
  readonly connect: () => {
    readonly api: ApiCall;
    /** A session id prefix or worktree name to its session; throws when none or several match. */
    readonly resolve: (word: string) => Promise<{ readonly id: string }>;
  };
  /** The rows `mend acp` wrote on this machine, newest first; rejects when they cannot be read. */
  readonly registryRows: () => Promise<ReadonlyArray<RegistryRow>>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

type EmbedTarget =
  | { readonly _tag: "Session"; readonly word: string }
  | { readonly _tag: "Thread"; readonly thread: string };

interface EmbedRequest {
  readonly target: EmbedTarget;
  readonly frameOrigin: string;
  /** As given; null when `--client` was not. */
  readonly client: string | null;
  readonly json: boolean;
}

const VALUE_FLAGS: ReadonlyArray<string> = ["--frame-origin", "--client", "--thread"];

const parse = (args: ReadonlyArray<string>): EmbedRequest | { readonly invalid: string } => {
  const values = new Map<string, string>();
  const words: Array<string> = [];
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--json") json = true;
    else if (VALUE_FLAGS.includes(arg)) {
      const value = args[index + 1];
      if (value === undefined || isFlag(value)) return { invalid: `${arg} needs a value` };
      values.set(arg, value);
      index += 1;
    } else if (isFlag(arg)) return { invalid: `unknown option ${arg}` };
    else words.push(arg);
  }
  const frameOrigin = values.get("--frame-origin");
  if (frameOrigin === undefined) return { invalid: "--frame-origin is required" };
  const thread = values.get("--thread");
  const [word, ...extra] = words;
  if (extra.length > 0 || (thread === undefined) === (word === undefined))
    return { invalid: "name one session, or one tool thread with --thread" };
  return {
    target:
      thread === undefined ? { _tag: "Session", word: word ?? "" } : { _tag: "Thread", thread },
    frameOrigin,
    client: values.get("--client") ?? null,
    json,
  };
};

/** The audit log's name for the tool; one Mend does not know reads `other`. */
const isEmbedClient = Schema.is(EmbedClient);
const embedClientOf = (client: string | null): EmbedClient =>
  client !== null && isEmbedClient(client) ? client : "other";

const decodeLink = Schema.decodeUnknownOption(Schema.toCodecJson(EmbedLink));

/** The link the server mints, exactly: an origin, `/embed/<uuid>`, and the secret in the fragment. */
const LINK_SHAPE = /^https?:\/\/[^/\s?#@]+\/embed\/[0-9a-f-]{36}#mel_[A-Za-z0-9_-]{43}$/;

/** A done result's link when it has exactly the minted shape; null for anything else. */
const linkOf = (result: EmbedResult): EmbedLinkData | null =>
  result.status === "done" && "url" in result.data && LINK_SHAPE.test(result.data.url)
    ? { url: result.data.url, expiresAt: result.data.expiresAt }
    : null;

const failed = (code: EmbedFailureCode, message: string, fix: string): EmbedResult => ({
  status: "failed",
  error: { code, message, fix },
});

const SIGNED_OUT_FIX = "Run mend login, or set MEND_URL and MEND_TOKEN.";

const noSession = (thread: string, message: string): EmbedResult => {
  const error: CommandError = {
    code: "no-session",
    message,
    fix: "Send the thread's first prompt: mend acp makes its Mend session then. mend acp sessions --thread <id> shows it.",
  };
  return {
    status: "not_ready",
    data: { thread },
    items: [{ id: "acp-session", state: "todo", detail: message, fix: error.fix }],
    error,
  };
};

const NOT_VISIBLE = "That session does not exist or you cannot see it.";

/** A refused or unanswered call, as one of the four codes, in Mend's words. */
const failureOf = (error: unknown): EmbedResult => {
  if (error instanceof CommandInputError)
    return failed("refused", error.message, "Run mend sessions and pass a full session id.");
  if (!(error instanceof MendRequestError))
    return failed(
      "unreachable",
      "The command could not complete.",
      "Check the server URL and mend doctor, then retry.",
    );
  if (error.kind !== "http")
    return {
      // A request the server may still be answering keeps the envelope's deadline status, 124.
      status: error.kind === "timeout" ? "timeout" : "failed",
      error: {
        code: "unreachable",
        message: error.message,
        fix: "Check MEND_URL and that the Mend server is running, then retry.",
      },
    };
  switch (error.status) {
    case 401:
      return failed("signed-out", error.message, SIGNED_OUT_FIX);
    case 404:
      return failed("refused", NOT_VISIBLE, "Check the session id with mend sessions.");
    case 400:
      return failed(
        "refused",
        error.message,
        "Pass the exact origin of the page that holds the frame: http(s)://host[:port].",
      );
    case 429:
      return failed("refused", error.message, "Wait a minute, then ask again.");
    default:
      return failed("refused", error.message, "Follow the reported cause, then ask again.");
  }
};

/** The session a tool thread drives: its newest row that has one, of that tool when named. */
const sessionOfThread = (
  rows: ReadonlyArray<RegistryRow>,
  thread: string,
  client: string | null,
): string | null =>
  rows.find(
    (row) =>
      row.threadId === thread &&
      (client === null || row.client === client) &&
      row.sessionId !== null,
  )?.sessionId ?? null;

const mint = async (request: EmbedRequest, boundary: EmbedBoundary): Promise<EmbedResult> => {
  let calls: ReturnType<EmbedBoundary["connect"]>;
  try {
    calls = boundary.connect();
  } catch (error) {
    return failed(
      "signed-out",
      `Mend has no usable login here: ${error instanceof Error ? error.message : String(error)}.`,
      SIGNED_OUT_FIX,
    );
  }
  let sessionId: string;
  if (request.target._tag === "Thread") {
    const { thread } = request.target;
    let rows: ReadonlyArray<RegistryRow>;
    try {
      rows = await boundary.registryRows();
    } catch (error) {
      // no-session (exit 4) means the registry was read and holds no session for the thread;
      // a registry that cannot be read is a failure a plugin must not wait on.
      return failed(
        "refused",
        `The ACP sessions this machine opened could not be read: ${error instanceof Error ? error.message : String(error)}`,
        "Run mend acp sessions to see why, then ask again.",
      );
    }
    const found = sessionOfThread(rows, thread, request.client);
    if (found === null) return noSession(thread, `Thread ${thread} has no Mend session yet.`);
    sessionId = found;
  } else {
    const { word } = request.target;
    try {
      sessionId = isSessionId(word) ? word : (await calls.resolve(word)).id;
    } catch (error) {
      return failureOf(error);
    }
  }
  let answer: unknown;
  try {
    answer = await calls.api("POST", `/sessions/${encodeURIComponent(sessionId)}/embed-links`, {
      frameOrigin: request.frameOrigin,
      client: embedClientOf(request.client),
    });
  } catch (error) {
    return failureOf(error);
  }
  return Option.match(decodeLink(answer), {
    onNone: () =>
      failed(
        "refused",
        "The server's answer was not a link this CLI can read.",
        "Upgrade the CLI to the server's version, then ask again.",
      ),
    onSome: (link) => ({
      status: "done",
      data: { url: link.url, expiresAt: link.expiresAt.toISOString() },
    }),
  });
};

/**
 * `mend embed <session> | --thread <id>`: prints the link alone, or the v1 envelope with `--json`.
 * Exits as the envelope says, with or without `--json`: 0, 1 for a failure, 2 for usage, 4 for
 * `no-session`, 124 when the server did not answer in time.
 */
export const embedCommand = async (
  args: ReadonlyArray<string>,
  boundary: EmbedBoundary,
): Promise<number> => {
  const request = parse(args);
  if ("invalid" in request) {
    if (args.includes("--json"))
      return writeCommandResult(
        {
          status: "usage",
          error: { code: "usage", message: request.invalid, fix: "Run mend help embed." },
        },
        boundary.stdout,
      );
    boundary.stderr(`mend: ${redact(request.invalid)} · ${usageOf("embed")}\n`);
    return 2;
  }
  const result = await mint(request, boundary);
  const link = linkOf(result);
  if (request.json) {
    if (link === null) return writeCommandResult(result, boundary.stdout);
    // The one place the CLI writes an embed secret: the link this command exists to print.
    // Every other string it writes goes through the envelope's redactor (`mel_`, `meg_` and the
    // rest of Mend's token shapes), which would blank the link too.
    boundary.stdout(`${JSON.stringify({ v: 1, status: "done", data: link })}\n`);
    return 0;
  }
  if (link !== null) boundary.stdout(`${link.url}\n`);
  else if ("error" in result) boundary.stderr(`mend: ${redact(result.error.message)}\n`);
  return commandExitCode(result);
};
