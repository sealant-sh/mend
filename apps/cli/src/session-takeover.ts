import readline from "node:readline";

import type { ApiCall } from "./pair.ts";
import { MendRequestError } from "./server-request.ts";
import { redactCredentials } from "./shared.ts";

/**
 * `mend takeover <session>` & `mend move <session> --takeover` (ADR 0030 §5.C, SLNT-1589):
 * unplanned offline paired-PC takeover onto the Mend server with explicit owner confirmation
 * naming the unsaved capture window.
 */

const paint = (code: string) => (text: string) =>
  process.stdout.isTTY ? `\u001b[${code}m${text}\u001b[0m` : text;
const dim = paint("2");
const green = paint("32");
const amber = paint("33");

export const TAKEOVER_USAGE = "usage: mend takeover <session> [--yes] [--json]";

interface SessionRowDto {
  readonly id: string;
  readonly harness: string;
  readonly label?: string | null;
}

export interface TakeoverResponseDto {
  readonly session: SessionRowDto;
  readonly outcome: "taken-over" | "stopped-saved";
  readonly fencedNodeId: string;
  readonly fencedNodeName: string | null;
  readonly fencedEpoch: number;
  readonly newEpoch: number | null;
  readonly baseCaptureN: number | null;
  readonly preservationRecordId: string;
  readonly message: string;
}

export interface ParsedTakeoverArgs {
  readonly sessionPrefix: string;
  readonly yes: boolean;
  readonly json: boolean;
}

export const parseTakeoverArgs = (
  args: ReadonlyArray<string>,
):
  | { readonly ok: true; readonly parsed: ParsedTakeoverArgs }
  | { readonly ok: false; readonly error: string } => {
  let yes = false;
  let json = false;
  const positional: Array<string> = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--yes" || arg === "-y") {
      yes = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--takeover") {
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : arg.slice(eq + 1).trim();
    if (flag === "--to") {
      const value = inlineValue ?? args[i + 1];
      if (value !== "server") {
        return { ok: false, error: 'offline takeover always moves to "server"' };
      }
      if (inlineValue === undefined) i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `unknown option "${arg}" · ${TAKEOVER_USAGE}` };
    }
    positional.push(arg);
  }

  const sessionPrefix = positional[0];
  if (sessionPrefix === undefined || positional.length > 1) {
    return { ok: false, error: TAKEOVER_USAGE };
  }
  return { ok: true, parsed: { sessionPrefix, yes, json } };
};

export interface TakeoverCommandIo {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly fail?: (message: string) => never;
  readonly spin?: <T>(label: string, run: Promise<T>) => Promise<T>;
  readonly promptConfirm?: (question: string) => Promise<boolean>;
  readonly isInteractive?: boolean;
}

const defaultIo: Required<Pick<TakeoverCommandIo, "stdout" | "stderr" | "fail" | "spin">> = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  fail: (message) => {
    console.error(`mend: ${redactCredentials(message)}`);
    process.exit(1);
  },
  spin: (_label, run) => run,
};

const defaultPromptConfirm = (question: string): Promise<boolean> =>
  new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(?:es)?$/i.test(answer.trim()));
    });
  });

const isConfirmationRequiredError = (error: unknown): boolean => {
  if (!(error instanceof MendRequestError)) return false;
  const body = error.refused?.body;
  return (
    typeof body === "object" &&
    body !== null &&
    "reason" in body &&
    body.reason === "confirmation-required"
  );
};

export const takeoverCommand = async (
  api: ApiCall,
  args: ReadonlyArray<string>,
  io: TakeoverCommandIo = defaultIo,
): Promise<void> => {
  const stdout = io.stdout ?? defaultIo.stdout;
  const stderr = io.stderr ?? defaultIo.stderr;
  const fail = io.fail ?? defaultIo.fail;
  const spin = io.spin ?? defaultIo.spin;
  const result = parseTakeoverArgs(args);
  if (!result.ok) return fail(result.error);
  const { sessionPrefix, yes, json } = result.parsed;

  const sessions = await api<ReadonlyArray<SessionRowDto>>("GET", "/sessions?retained=1");
  const matches = sessions.filter((session) => session.id.startsWith(sessionPrefix));
  if (matches.length > 1) {
    return fail(`"${sessionPrefix}" matches ${matches.length} sessions; type more of the id`);
  }
  const [session] = matches;
  if (session === undefined) {
    return fail(`no session starts with "${sessionPrefix}"`);
  }

  if (!yes) {
    let confirmationPrompt: string | null = null;
    try {
      await api<TakeoverResponseDto>("POST", `/sessions/${session.id}/takeover`, {
        confirmUnsavedLoss: false,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (isConfirmationRequiredError(error)) {
        confirmationPrompt = redactCredentials(msg);
      } else {
        return fail(msg);
      }
    }
    if (confirmationPrompt !== null) {
      const interactive = io.isInteractive ?? (process.stdin.isTTY && !json);
      if (!interactive) {
        return fail(`${confirmationPrompt} Pass --yes to confirm continuing on the server.`);
      }
      stderr(`${amber("!")} ${confirmationPrompt}`);
      const ask = io.promptConfirm ?? defaultPromptConfirm;
      const confirmed = await ask("Continue on the server? [y/N] ");
      if (!confirmed) {
        return fail("takeover cancelled");
      }
    }
  }

  const takeoverPromise = api<TakeoverResponseDto>("POST", `/sessions/${session.id}/takeover`, {
    confirmUnsavedLoss: true,
  });
  const response = json
    ? await takeoverPromise
    : await spin("continuing session on the server…", takeoverPromise);

  if (json) {
    stdout(JSON.stringify(response, null, 2));
    if (response.outcome === "stopped-saved") {
      process.exitCode = 1;
    }
    return;
  }

  if (response.outcome === "stopped-saved") {
    stdout(`${amber("!")} ${response.message}`);
    process.exitCode = 1;
    return;
  }

  const id8 = session.id.slice(0, 8);
  stdout(`${green("✓")} ${response.message} ${dim(`· ${session.harness} ${id8}`)}`);
};
