/**
 * `/mend`: the session's state and links, its change as a branch, and the settings a person keeps.
 * Every answer comes from the `mend` CLI, signed in as the person.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { resolveLaunch } from "./launch.ts";
import {
  type CliRunner,
  listHarnesses,
  openerFor,
  sessionPageOf,
  sessionRowOf,
  statusOf,
  troubleOf,
  type AttachedStatus,
} from "./mend-cli.ts";
import type { MendSession } from "./session.ts";
import type { SettingsFile } from "./settings.ts";
import { HELP, MEND_MISSING } from "./words.ts";

export interface CommandHost {
  readonly settings: SettingsFile;
  readonly session: () => MendSession | null;
  readonly cwd: () => string;
  /** The model list may have changed (another agent): register it again. */
  readonly listChanged: () => void;
  /** Ask before acting changed: `mend acp` takes it as `--approvals` when it next starts. */
  readonly approvalsChanged: () => void;
  /** Stop the running Mend turn; false when none runs. */
  readonly stopTurn: (ctx: ExtensionCommandContext) => boolean;
}

const NO_SESSION =
  "Mend: this pi session has no Mend session yet. Pick a Mend model with /model and send a message.";

/** `mend <args>` through pi, in pi's folder. */
const runnerOf =
  (pi: ExtensionAPI, cwd: string): CliRunner =>
  async (args) => {
    // pi.exec runs no shell, so on Windows npm's `mend.cmd` is run as its own script under Node.
    const launch = resolveLaunch(process.env["PI_MEND_COMMAND"] ?? "mend", args);
    if (launch === null) return { missing: true, code: 127, stdout: "", stderr: "" };
    try {
      const result = await pi.exec(launch.command, [...launch.args], { cwd, timeout: 60_000 });
      // A shell reports a command it cannot find as 127; pi.exec does too.
      return {
        missing: result.code === 127,
        code: result.code,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    } catch (error) {
      const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
      return {
        missing,
        code: missing ? 127 : 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : "",
      };
    }
  };

const statusLines = (status: AttachedStatus): ReadonlyArray<string> => {
  const session = status.session;
  const lines = [
    `Mend · ${session.title} · ${session.harness} · ${session.status}${session.turnOpen ? " · turn running" : ""}`,
  ];
  if (session.failure !== null) lines.push(`  failed: ${session.failure}`);
  const change = status.change;
  if (change !== null)
    lines.push(
      `  change: ${change.files === null ? "?" : change.files} ${change.files === 1 ? "file" : "files"}, +${change.additions ?? "?"} −${change.deletions ?? "?"}${change.openComments > 0 ? `, ${change.openComments} open ${change.openComments === 1 ? "comment" : "comments"}` : ""}`,
    );
  for (const preview of status.previews)
    lines.push(
      `  preview ${preview.name}: ${preview.state ?? "?"}${preview.url === null ? "" : ` · ${preview.url}`}`,
    );
  for (const service of status.services)
    lines.push(
      `  service ${service.name}: ${service.state}${service.url === null ? "" : ` · ${service.url}`}`,
    );
  lines.push(`  ${status.links.session}`);
  if (status.links.review !== null) lines.push(`  review: ${status.links.review}`);
  return lines;
};

const say = (
  ctx: ExtensionCommandContext,
  text: string,
  level: "info" | "warning" | "error" = "info",
) => ctx.ui.notify(text, level);

export const registerMendCommand = (pi: ExtensionAPI, host: CommandHost): void => {
  /** The Mend session's row, or a line saying why there is none. */
  const row = async (run: CliRunner) => {
    const id = host.session()?.acpSessionId ?? null;
    if (id === null) return NO_SESSION;
    const found = await sessionRowOf(run, id);
    if (found._tag === "Trouble") return `Mend: ${found.message}`;
    if (found._tag === "NotStarted") return NO_SESSION;
    const sessionId = found.row.sessionId;
    return sessionId === null ? NO_SESSION : { ...found.row, sessionId };
  };

  const subcommands: Readonly<
    Record<string, (rest: string, ctx: ExtensionCommandContext) => Promise<void>>
  > = {
    status: async (_rest, ctx) => {
      const run = runnerOf(pi, host.cwd());
      const id = host.session()?.acpSessionId ?? null;
      if (id === null) return say(ctx, NO_SESSION);
      const status = await statusOf(run, id);
      switch (status._tag) {
        case "Attached":
          return say(ctx, statusLines(status.status).join("\n"));
        case "NotStarted":
          return say(ctx, NO_SESSION);
        case "Gone":
          return say(
            ctx,
            "Mend: the session this pi session drove is gone from Mend. /new starts a new one.",
            "warning",
          );
        case "Trouble":
          return say(ctx, `Mend: ${status.message}`, "warning");
        case "Unsupported": {
          const found = await row(run);
          return say(
            ctx,
            typeof found === "string"
              ? found
              : `Mend · session ${found.sessionId} · ${found.harness}\n  ${sessionPageOf(found) ?? "(no plain web address for this session)"}\n  (this mend cannot report the session's state yet: update mend for the full status)`,
          );
        }
      }
    },
    open: async (_rest, ctx) => {
      const found = await row(runnerOf(pi, host.cwd()));
      if (typeof found === "string") return say(ctx, found);
      const page = sessionPageOf(found);
      if (page === null)
        return say(
          ctx,
          "Mend: this machine's record of the session names a server that is no plain web address; nothing was opened. /mend status shows its page.",
          "warning",
        );
      const { command, args } = openerFor(process.platform, page);
      const opened = await pi.exec(command, [...args], { timeout: 10_000 }).then(
        (result) => result.code === 0,
        () => false,
      );
      say(ctx, opened ? `Opened ${page}` : `Open ${page}`);
    },
    pull: async (_rest, ctx) => {
      const run = runnerOf(pi, host.cwd());
      const found = await row(run);
      if (typeof found === "string") return say(ctx, found);
      say(ctx, "Mend: fetching the session's change…");
      const pulled = await run(["pull", found.sessionId]);
      if (pulled.missing) return say(ctx, MEND_MISSING, "error");
      say(
        ctx,
        pulled.code === 0 ? pulled.stdout.trim() || "Fetched." : `Mend: ${troubleOf(pulled)}`,
        pulled.code === 0 ? "info" : "warning",
      );
    },
    login: async (_rest, ctx) =>
      say(
        ctx,
        "Mend: run `mend login` in a terminal (or set MEND_URL and MEND_TOKEN where pi starts), then send your message again. pi-mend never sees or keeps your token.",
      ),
    agent: async (rest, ctx) => {
      const listed = await listHarnesses(runnerOf(pi, host.cwd()));
      const current = host.settings.current.harness ?? listed?.default ?? "Mend's default";
      if (rest === "")
        return say(
          ctx,
          listed === null
            ? `Mend: a new session runs ${current}. This mend cannot list its agents; /mend agent <name> sets one and mend acp checks it.`
            : `Mend: a new session runs ${current}. Agents: ${listed.harnesses.join(", ")}.`,
        );
      if (listed !== null && !listed.harnesses.includes(rest))
        return say(
          ctx,
          `Mend runs ${listed.harnesses.join(", ")} as a conversation, not "${rest}".`,
          "warning",
        );
      host.settings.update({ harness: rest });
      host.listChanged();
      say(
        ctx,
        `Mend: new sessions run ${rest}. This pi session keeps its own; /new starts one with ${rest}.`,
      );
    },
    approvals: async (rest, ctx) => {
      if (rest !== "ask" && rest !== "bypass")
        return say(
          ctx,
          `Mend: the agent ${host.settings.current.approvals === "ask" ? "asks before it acts" : "acts without asking"}. /mend approvals ask|bypass changes it.`,
        );
      host.settings.update({ approvals: rest });
      host.approvalsChanged();
      say(
        ctx,
        rest === "ask"
          ? "Mend: from your next message, the agent asks before it acts."
          : "Mend: from your next message, the agent acts without asking.",
      );
    },
    copy: async (rest, ctx) => {
      if (rest !== "on" && rest !== "off")
        return say(
          ctx,
          `Mend: the copy is ${host.settings.current.copy ? "on" : "off"}. /mend copy on|off changes it; pi --mend-copy turns it on for one run.`,
        );
      host.settings.update({ copy: rest === "on" });
      say(
        ctx,
        rest === "on"
          ? "Mend: the session's files will be copied into this folder from the next start of mend acp (/new, or restart pi)."
          : "Mend: the copy is off from the next start of mend acp (/new, or restart pi).",
      );
    },
    stop: async (_rest, ctx) =>
      say(
        ctx,
        host.stopTurn(ctx)
          ? "Mend: stopping the turn."
          : "Mend: no turn of this session is running here.",
      ),
    help: async (_rest, ctx) => say(ctx, HELP),
  };

  pi.registerCommand("mend", {
    description: "Mend: status, open, pull, stop, login, agent, approvals, copy",
    handler: async (args, ctx) => {
      const [name = "status", ...rest] = args
        .trim()
        .split(/\s+/u)
        .filter((part) => part !== "");
      const run = subcommands[name];
      if (run === undefined) return say(ctx, `Mend: no /mend ${name}.\n${HELP}`, "warning");
      await run(rest.join(" "), ctx);
    },
  });
};
