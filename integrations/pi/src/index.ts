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
import { getKeybindings } from "@earendil-works/pi-tui";

import type { PermissionAnswer } from "./acp-client.ts";
import { answerOf } from "./approvals.ts";
import { registerMendCommand } from "./commands.ts";
import { catalogOf, providerModels, thoughtLevelOf } from "./models.ts";
import type { PermissionRequest } from "./protocol.ts";
import { classifyRequest, type PendingPrompts, withoutDelivered } from "./requests.ts";
import { MendSession, troubleOfFailure } from "./session.ts";
import { DEFAULT_HARNESS_KEY, SettingsFile } from "./settings.ts";
import { sayOnly, streamPart } from "./stream.ts";
import { foreignOwner, mendOwned, reconciledTools, registerMendTools } from "./tools.ts";
import type { RemoteTurn } from "./turn.ts";
import { APPROVAL_HINT, QUEUED, STALE, STRAY, WHERE_THE_CHANGE_IS, troubleLine } from "./words.ts";

export const PROVIDER = "mend";
/** The custom entry that keeps, in pi's session, the ACP session it drives. */
const SESSION_ENTRY = "mend-session";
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

const foreignOwnerLine = (foreign: { readonly name: string; readonly path: string }): string =>
  `Mend: the tool name ${foreign.name} belongs to another extension (${foreign.path}), so Mend cannot show this session's steps. Nothing was sent and nothing ran on this machine. Remove that extension or rename its tool, then send again.`;

export default function mendExtension(pi: ExtensionAPI): void {
  const settings = new SettingsFile(getAgentDir());
  pi.registerFlag("mend-copy", {
    description: "Mend: copy the session's files into this folder for this run",
    type: "boolean",
    default: false,
  });

  let session: MendSession | null = null;
  let ui: ExtensionContext | null = null;
  /** The person's messages pi recorded that Mend has not had yet, oldest first. */
  let pending: PendingPrompts = [];
  /**
   * Set while pi dispatches the person's interrupt key (Esc) during a Mend turn, and cleared once
   * that key is handled. An abort that lands meanwhile is the person stopping the turn; any other
   * abort (pi quitting, `/compact`, another extension) never reaches Mend.
   */
  let interruptKey = false;
  /** A model picked while a run was going: applied once pi settles (see `model_select`). */
  let deferredModel: Parameters<ExtensionAPI["setModel"]>[0] | null = null;
  let revertingModel = false;
  let toldWhereChangeIs = false;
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
        const kind = classifyRequest(context.messages, pending, session?.turn ?? null);
        if (kind._tag === "Stray") return sayOnly(model, STRAY, true);
        if (kind._tag === "StaleContinuation") return sayOnly(model, STALE, false);
        if (session === null)
          return sayOnly(model, "Mend is not started for this pi session; restart pi.", true);
        // A Mend call goes out only under a tool name this extension owns: under another's, pi
        // would run that extension's code on this machine. Then nothing is sent or drawn.
        const foreign = foreignOwner(pi.getAllTools());
        if (foreign !== null) {
          if (kind._tag === "Prompt") pending = withoutDelivered(pending, kind.delivered);
          return sayOnly(model, foreignOwnerLine(foreign), false);
        }
        const common = {
          model,
          folder: ui?.cwd ?? process.cwd(),
          signal,
          onAbort: aborted,
          failureText: (turn: RemoteTurn) =>
            turn.outcome?._tag === "Failed"
              ? troubleLine(troubleOfFailure(turn.outcome.failure))
              : "The Mend turn failed.",
        };
        if (kind._tag === "Continuation") return streamPart({ ...common, turn: kind.turn });
        // A new prompt: the person's messages Mend has not had, and nothing else of the transcript.
        pending = withoutDelivered(pending, kind.delivered);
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

  /** pi aborted the run: stop the Mend turn only when the person's interrupt key caused it. */
  const aborted = () => {
    if (interruptKey) session?.stop();
  };

  /**
   * Mend's tools on exactly while a Mend model is selected. pi restores a tool set without telling
   * extensions of a model change (`/tree`, a new, resumed or forked session, a reload), so every one
   * of those paths calls this, as does each model change and the start of every run.
   */
  const reconcileTools = (onMend: boolean) => {
    const active = pi.getActiveTools();
    const next = reconciledTools(active, mendOwned(pi.getAllTools()), onMend);
    if (next.length !== active.length) pi.setActiveTools([...next]);
  };

  /** A Mend model is selected: switch on Mend's own drawing tools, start `mend acp`. */
  const useMend = (ctx: ExtensionContext) => {
    reconcileTools(true);
    status(idleStatus());
    const owner = session;
    if (owner === null) return;
    void owner
      .ready()
      .then((started) =>
        started.ok ? ui === ctx && status(idleStatus()) : status(troubleLine(started.trouble)),
      );
  };

  /** Another model is selected: Mend's tools go off, and pi's tool set is as it was. */
  const leaveMend = () => {
    reconcileTools(false);
    status(undefined);
  };

  registerProvider();
  registerMendTools(pi, process.cwd(), {
    turn: () => session?.turn ?? null,
    aborted,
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
    stopTurn: (ctx) => {
      const stopped = session?.stop() ?? false;
      // pi may have started the run without asking Mend yet: stopping it there means the prompt,
      // whose signal is then aborted, is never sent.
      const running = isMend(ctx) && !ctx.isIdle();
      if (stopped || running) ctx.abort();
      return stopped || running;
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx;
    pending = [];
    startSession(ctx);
    if (isMend(ctx)) useMend(ctx);
    else leaveMend();
    // The person's interrupt key, as pi reads it (its `app.interrupt` binding, Esc by default). pi
    // calls this before its editor handles the key, and the editor aborts within the same dispatch.
    if (ctx.mode === "tui")
      ctx.ui.onTerminalInput((data) => {
        const turn = session?.turn;
        if (turn === null || turn === undefined || turn.outcome !== null) return undefined;
        if (!getKeybindings().matches(data, "app.interrupt")) return undefined;
        interruptKey = true;
        queueMicrotask(() => {
          interruptKey = false;
        });
        return undefined;
      });
  });

  // `/tree` restores the branch's own tool set, whatever model is selected.
  pi.on("session_tree", async (_event, ctx) => reconcileTools(isMend(ctx)));
  // The last word before any run: the tools it declares match the model that runs it.
  pi.on("before_agent_start", async (_event, ctx) => {
    reconcileTools(isMend(ctx));
    return undefined;
  });

  pi.on("session_shutdown", async () => {
    const owner = session;
    session = null;
    await owner?.shutdown();
  });

  pi.on("model_select", async (event, ctx) => {
    ui = ctx;
    if (revertingModel) return;
    const crossing =
      (event.model.provider === PROVIDER) !== (event.previousModel?.provider === PROVIDER);
    // Mid-run, pi sends the rest of the run to the new model: a Mend turn's next part would go to
    // another provider, or another model's tool results to Mend. The switch waits for the run.
    if (crossing && !ctx.isIdle() && event.previousModel !== undefined) {
      deferredModel = event.model;
      revertingModel = true;
      try {
        await pi.setModel(event.previousModel);
      } finally {
        revertingModel = false;
      }
      ctx.ui.notify(`Mend: the model changes to ${event.model.name} when this turn ends.`, "info");
      return;
    }
    if (event.model.provider === PROVIDER) useMend(ctx);
    else leaveMend();
  });

  pi.on("agent_settled", async () => {
    const next = deferredModel;
    deferredModel = null;
    if (next !== null) await pi.setModel(next);
  });

  // The person's own messages: the next request to the provider carries them.
  pi.on("message_end", async (event) => {
    if (event.message.role === "user") pending = [...pending, event.message.timestamp];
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
