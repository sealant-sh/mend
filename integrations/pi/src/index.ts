/**
 * Mend in pi. A person picks a Mend model in pi and types; a Mend session's agent does the work in
 * its workspace, and its words, thinking, edits and commands show in pi as pi's own. pi's model
 * never thinks and pi's tools never run while a Mend model is selected: pi is the window.
 *
 * The extension starts `mend acp --client pi` (ADR 0029) and speaks ACP to it; it holds no Mend
 * login. See the package README for what a person gets.
 */
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";

import type { PermissionAnswer } from "./acp-client.ts";
import { answerOf } from "./approvals.ts";
import { registerMendCommand } from "./commands.ts";
import { catalogOf, providerModels, thoughtLevelOf } from "./models.ts";
import type { PermissionRequest } from "./protocol.ts";
import { classifyRequest, type SentPrompt } from "./requests.ts";
import { MendSession } from "./session.ts";
import { DEFAULT_HARNESS_KEY, SettingsFile } from "./settings.ts";
import { sayOnly, streamPart } from "./stream.ts";
import { registerMendTools } from "./tools.ts";
import type { RemoteTurn } from "./turn.ts";
import { APPROVAL_HINT, QUEUED, STALE, STRAY, WHERE_THE_CHANGE_IS, troubleLine } from "./words.ts";

export const PROVIDER = "mend";
/** The custom entry that keeps, in pi's session, the ACP session it drives. */
const SESSION_ENTRY = "mend-session";
/** The tools a Mend turn is drawn with; they must be active while a Mend model is selected. */
const DRAWING_TOOLS = ["bash", "edit", "write", "read", "mend_tool"];
const STATUS_KEY = "mend";

const isMend = (ctx: ExtensionContext): boolean => ctx.model?.provider === PROVIDER;

/** The ACP session a pi session drives, from the newest entry on its branch. */
const storedSessionOf = (ctx: ExtensionContext): string | null => {
  let found: string | null = null;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY) continue;
    const data: unknown = entry.data;
    const id =
      typeof data === "object" && data !== null && "acpSessionId" in data
        ? data.acpSessionId
        : null;
    if (typeof id === "string") found = id;
  }
  return found;
};

export default function mendExtension(pi: ExtensionAPI): void {
  const settings = new SettingsFile(getAgentDir());
  pi.registerFlag("mend-copy", {
    description: "Mend: copy the session's files into this folder for this run",
    type: "boolean",
    default: false,
  });

  let session: MendSession | null = null;
  let ui: ExtensionContext | null = null;
  let sent: SentPrompt | null = null;
  let toldWhereChangeIs = false;
  let addedTools: ReadonlyArray<string> = [];
  const harnessKey = () => settings.current.harness ?? DEFAULT_HARNESS_KEY;
  const catalog = () => settings.current.catalogs[harnessKey()] ?? null;

  const status = (text: string | undefined) => ui?.ui.setStatus(STATUS_KEY, text);

  const registerProvider = () =>
    pi.registerProvider(PROVIDER, {
      name: "Mend",
      // Nothing is fetched from here: the stream below speaks to `mend acp`.
      baseUrl: "acp://mend",
      // Not a credential: pi lists a provider's models only when it has a key. Mend's login is the CLI's.
      apiKey: "mend-acp",
      api: "mend-acp",
      models: providerModels(catalog()),
      streamSimple(model, context, options) {
        const signal = options?.signal;
        const kind = classifyRequest(context.messages, sent, session?.turn ?? null);
        if (kind._tag === "Stray") return sayOnly(model, STRAY, true);
        if (kind._tag === "StaleContinuation") return sayOnly(model, STALE, false);
        if (session === null)
          return sayOnly(model, "Mend is not started for this pi session; restart pi.", true);
        const common = {
          model,
          folder: ui?.cwd ?? process.cwd(),
          signal,
          onAbort: () => session?.stop(),
          failureText: (turn: RemoteTurn) =>
            turn.outcome?._tag === "Failed"
              ? troubleLine(
                  turn.outcome.failure._tag === "Rpc"
                    ? { _tag: "Refused", message: turn.outcome.failure.error.message }
                    : turn.outcome.failure._tag === "MendMissing"
                      ? { _tag: "MendMissing" }
                      : { _tag: "Unreachable", detail: turn.outcome.failure.detail },
                )
              : "The Mend turn failed.",
        };
        if (kind._tag === "Continuation") return streamPart({ ...common, turn: kind.turn });
        // A new prompt: the person's newest message, and nothing else of the transcript.
        sent = null;
        const text =
          kind.hadImages && kind.text === ""
            ? "(an image, which Mend sessions do not take from pi yet)"
            : kind.text;
        if (kind.hadImages)
          ui?.ui.notify(
            "Mend: images are not sent to the session; only your words are.",
            "warning",
          );
        status("Mend · turn running · Esc stops it");
        const starting = freshSession()
          .then((owner) =>
            owner === null
              ? ({
                  _tag: "Refused",
                  message: "Mend is not started for this pi session; restart pi.",
                } as const)
              : owner.prompt(
                  text,
                  { model: model.id, thoughtLevel: thoughtLevelOf(options?.reasoning, catalog()) },
                  signal,
                ),
          )
          .then((turn) => {
            if ("_tag" in turn) {
              status(troubleLine(turn));
              return troubleLine(turn);
            }
            void turn.ended.then(() => status(idleStatus()));
            return turn;
          });
        return streamPart({ ...common, turn: starting });
      },
    });

  const idleStatus = () =>
    session?.acpSessionId === null || session === null
      ? "Mend · your first message starts a session from this folder"
      : `Mend · session ready${settings.current.approvals === "ask" ? " · asks before acting" : ""}`;

  const permission = async (request: PermissionRequest): Promise<PermissionAnswer> => {
    const ctx = ui;
    // With no one to ask (print or JSON mode), the step is declined and the turn goes on.
    if (ctx === null || !ctx.hasUI) return answerOf(request.options, undefined);
    status("Mend · waiting for your approval");
    const picked = await ctx.ui.select(
      `Mend asks before it acts: ${request.toolCall.title ?? "a step"}\n${APPROVAL_HINT}`,
      request.options.map((option) => option.name),
      { blockedKind: "permission" },
    );
    status("Mend · turn running · Esc stops it");
    return answerOf(request.options, picked);
  };

  /** `/mend approvals` changed: the next prompt restarts `mend acp` with the new `--approvals`. */
  let restartWanted = false;

  /** The session to prompt: started again first when its `mend acp` must take new flags. */
  const freshSession = async (): Promise<MendSession | null> => {
    const old = session;
    const ctx = ui;
    if (!restartWanted || old === null || ctx === null) return old;
    restartWanted = false;
    // Between turns: the child ends and a new one resumes the same Mend session.
    await old.shutdown();
    startSession(ctx);
    return session;
  };

  const startSession = (ctx: ExtensionContext) => {
    const copy = settings.current.copy || pi.getFlag("mend-copy") === true;
    const harness = settings.current.harness;
    const command = process.env["PI_MEND_COMMAND"] ?? "mend";
    session = new MendSession(
      {
        command,
        args: [
          "acp",
          "--client",
          "pi",
          ...(harness === null ? [] : ["--with", harness]),
          "--approvals",
          settings.current.approvals,
          ...(copy ? [] : ["--no-mirror"]),
        ],
        cwd: ctx.cwd,
      },
      {
        permission,
        attached: (acpSessionId) => pi.appendEntry(SESSION_ENTRY, { acpSessionId }),
        options: (options) => {
          const listed = catalogOf(options);
          if (listed === null) return;
          const known = catalog();
          if (JSON.stringify(known) === JSON.stringify(listed)) return;
          settings.update({ catalogs: { ...settings.current.catalogs, [harnessKey()]: listed } });
          registerProvider();
        },
        note: (text) => {
          ui?.ui.notify(text, "info");
        },
      },
      storedSessionOf(ctx),
    );
  };

  /** A Mend model is selected: draw with pi's tools, start `mend acp`, say where things are. */
  const useMend = (ctx: ExtensionContext) => {
    const active = new Set(pi.getActiveTools());
    addedTools = DRAWING_TOOLS.filter((name) => !active.has(name));
    if (addedTools.length > 0) pi.setActiveTools([...active, ...addedTools]);
    status(idleStatus());
    const owner = session;
    if (owner === null) return;
    void owner
      .ready()
      .then((started) =>
        started.ok ? ui === ctx && status(idleStatus()) : status(troubleLine(started.trouble)),
      );
  };

  const leaveMend = () => {
    if (addedTools.length > 0)
      pi.setActiveTools(pi.getActiveTools().filter((name) => !addedTools.includes(name)));
    addedTools = [];
    status(undefined);
  };

  registerProvider();
  registerMendTools(pi, process.cwd(), {
    turn: () => session?.turn ?? null,
    mendSelected: isMend,
    stop: () => session?.stop(),
    edited: (ctx) => {
      if (toldWhereChangeIs || settings.current.copy || pi.getFlag("mend-copy") === true) return;
      toldWhereChangeIs = true;
      ctx.ui.notify(WHERE_THE_CHANGE_IS, "info");
    },
  });
  registerMendCommand(pi, {
    settings,
    session: () => session,
    cwd: () => ui?.cwd ?? process.cwd(),
    listChanged: registerProvider,
    approvalsChanged: () => {
      restartWanted = true;
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx;
    startSession(ctx);
    if (isMend(ctx)) useMend(ctx);
  });

  pi.on("session_shutdown", async () => {
    const owner = session;
    session = null;
    await owner?.shutdown();
  });

  pi.on("model_select", async (event, ctx) => {
    ui = ctx;
    if (event.model.provider === PROVIDER) useMend(ctx);
    else if (event.previousModel?.provider === PROVIDER) leaveMend();
  });

  // The person's own message: the next request to the provider is this prompt.
  pi.on("message_end", async (event) => {
    if (event.message.role === "user") sent = { timestamp: event.message.timestamp };
  });

  // pi's own models take a message typed mid-turn as steering; a Mend turn is never steered from
  // here, so the message waits and goes as its own turn when this one ends.
  pi.on("input", async (event, ctx) => {
    if (!isMend(ctx) || event.streamingBehavior !== "steer" || event.source === "extension")
      return { action: "continue" };
    pi.sendUserMessage(event.text, { deliverAs: "followUp" });
    status(QUEUED);
    return { action: "handled" };
  });

  // pi does not summarize what it does not hold: the session's history lives in Mend.
  pi.on("session_before_compact", async (_event, ctx) => {
    if (!isMend(ctx)) return undefined;
    ctx.ui.notify(
      "Mend: pi does not compact a Mend session; its history lives in the session.",
      "info",
    );
    return { cancel: true };
  });
  pi.on("session_before_tree", async (event, ctx) => {
    if (!isMend(ctx) || !event.preparation.userWantsSummary) return undefined;
    return {
      summary: {
        summary:
          "This branch's work happened in the Mend session and stays there; pi made no summary of it.",
        details: {},
      },
    };
  });
  pi.on("cache_warming_decision", async (_event, ctx) =>
    isMend(ctx) ? { action: "stop" } : undefined,
  );
}
