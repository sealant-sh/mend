/**
 * The Mend session one pi session drives: its `mend acp` child (started when first needed, ended
 * with the pi session), its ACP session, the options of its next turn and the turn running now.
 *
 * Quitting pi never stops the Mend turn: pi aborts the running turn when it quits, and an abort
 * says nothing of why, so an abort alone never reaches Mend. Only `stop()` sends `session/cancel`,
 * and the extension calls it for a person's explicit stop (Esc in pi's terminal, `/mend stop`).
 */
import {
  AcpClient,
  type AcpFailure,
  type AcpLaunch,
  type PermissionAnswer,
  withoutCredentials,
} from "./acp-client.ts";
import {
  AttachResult,
  type ConfigOption,
  ConfigResult,
  NewSessionResult,
  type PermissionRequest,
  PromptResult,
  resultAs,
  RpcCode,
} from "./protocol.ts";
import { RemoteTurn } from "./turn.ts";

/** How long `mend acp` gets to answer a request other than a prompt. */
const ANSWER_MS = 30_000;
/** How long a new prompt waits for a stopped turn to end before it is sent. */
const PREVIOUS_TURN_WAIT_MS = 5_000;

/** Why the session cannot do what was asked: each has its own line for the person. */
export type Trouble =
  | { readonly _tag: "MendMissing" }
  | { readonly _tag: "SignedOut" }
  | { readonly _tag: "Unreachable"; readonly detail: string }
  | { readonly _tag: "Refused"; readonly message: string }
  /** Esc before the prompt reached Mend: nothing was sent. */
  | { readonly _tag: "Stopped" };

export const troubleOfFailure = (failure: AcpFailure): Trouble => {
  switch (failure._tag) {
    case "MendMissing":
      return { _tag: "MendMissing" };
    case "Exited":
      return { _tag: "Unreachable", detail: withoutCredentials(failure.detail) };
    case "Rpc":
      // Mend's words can name a server; pi shows them and keeps them in its session file.
      return failure.error.code === RpcCode.authRequired
        ? { _tag: "SignedOut" }
        : { _tag: "Refused", message: withoutCredentials(failure.error.message) };
  }
};

/**
 * What the next turn runs with, as `mend acp`'s config option values. Ask before acting is not one:
 * `mend acp --approvals` pins it for the child's life.
 */
export interface TurnChoice {
  readonly model: string;
  readonly thoughtLevel: string;
}

export interface SessionHooks {
  readonly permission: (request: PermissionRequest) => Promise<PermissionAnswer>;
  /** The ACP session this pi session drives changed: keep its id in pi's session. */
  readonly attached: (acpSessionId: string) => void;
  /** `mend acp` sent its options: the models and thinking levels it offers. */
  readonly options: (options: ReadonlyArray<ConfigOption>) => void;
  /** Something happened in the session outside a turn of this pi, or the child went away. */
  readonly note: (text: string) => void;
}

type Ready = { readonly ok: true; readonly client: AcpClient; readonly sessionId: string };
type Started = Ready | { readonly ok: false; readonly trouble: Trouble };

export class MendSession {
  readonly #launch: AcpLaunch;
  readonly #hooks: SessionHooks;
  #storedId: string | null;
  #starting: Promise<Started> | null = null;
  #ready: Ready | null = null;
  #options: ReadonlyArray<ConfigOption> = [];
  #turn: RemoteTurn | null = null;
  /** A prompt not sent yet, while `mend acp` starts or the turn's options are set. */
  #startingPrompt: AbortController | null = null;
  /** Every `mend acp` child this session started and has not seen end: shutdown ends them all. */
  readonly #clients = new Set<AcpClient>();
  #shuttingDown = false;

  constructor(launch: AcpLaunch, hooks: SessionHooks, storedId: string | null) {
    this.#launch = launch;
    this.#hooks = hooks;
    this.#storedId = storedId;
  }

  /** The ACP session id, once there is one. */
  get acpSessionId(): string | null {
    return this.#ready?.sessionId ?? this.#storedId;
  }

  get options(): ReadonlyArray<ConfigOption> {
    return this.#options;
  }

  get turn(): RemoteTurn | null {
    return this.#turn;
  }

  /** Start the child and attach the ACP session, once; later calls share the first. */
  ready(): Promise<Started> {
    if (this.#ready !== null && this.#ready.client.alive) return Promise.resolve(this.#ready);
    if (this.#starting === null)
      this.#starting = this.#start().then(async (started) => {
        this.#starting = null;
        if (!started.ok) return started;
        // pi closed this session while the child was starting: it ends with the rest.
        if (this.#shuttingDown) {
          await started.client.close();
          return { ok: false, trouble: { _tag: "Unreachable", detail: "pi is closing" } } as const;
        }
        this.#ready = started;
        return started;
      });
    return this.#starting;
  }

  async #start(): Promise<Started> {
    if (this.#shuttingDown)
      return { ok: false, trouble: { _tag: "Unreachable", detail: "pi is closing" } };
    let sessionId: string | null = null;
    const client = new AcpClient(this.#launch, {
      update: (from, update) => {
        if (from !== sessionId) return;
        if (update.sessionUpdate === "config_option_update") {
          this.#options = update.configOptions;
          this.#hooks.options(this.#options);
          return;
        }
        const turn = this.#turn;
        if (turn !== null && turn.outcome === null) turn.push(update);
        else if (
          update.sessionUpdate === "agent_message_chunk" ||
          update.sessionUpdate === "tool_call"
        )
          this.#hooks.note(
            "A turn sent from elsewhere is running in the Mend session · /mend open",
          );
      },
      permission: (request) =>
        request.sessionId === sessionId
          ? this.#hooks.permission(request)
          : Promise.resolve({ outcome: { outcome: "cancelled" } }),
      exited: (failure) => {
        this.#clients.delete(client);
        // A child that ended is never handed out again: the next need starts a new one.
        if (this.#ready?.client === client) this.#ready = null;
        this.#turn?.end({ _tag: "Failed", failure });
        if (!this.#shuttingDown) this.#hooks.note(exitNote(failure));
      },
    });
    this.#clients.add(client);
    void client.exited.then(() => this.#clients.delete(client));
    const fail = async (failure: AcpFailure): Promise<Started> => {
      await client.close();
      return { ok: false, trouble: troubleOfFailure(failure) };
    };
    const init = await client.request(
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "pi", title: "pi" },
      },
      ANSWER_MS,
    );
    if (!init.ok) return fail(init.failure);
    const cwd = this.#launch.cwd;
    if (this.#storedId !== null) {
      const resumed = await client.request(
        "session/resume",
        { sessionId: this.#storedId, cwd },
        ANSWER_MS,
      );
      if (resumed.ok) {
        sessionId = this.#storedId;
        this.#setOptions(resultAs(AttachResult, resumed.value)?.configOptions);
        return { ok: true, client, sessionId };
      }
      // A session this machine never started one for: the next prompt starts a new one.
      const unknown =
        resumed.failure._tag === "Rpc" && resumed.failure.error.code === RpcCode.resourceNotFound;
      if (!unknown) return fail(resumed.failure);
    }
    const created = await client.request("session/new", { cwd, mcpServers: [] }, ANSWER_MS);
    if (!created.ok) return fail(created.failure);
    const answer = resultAs(NewSessionResult, created.value);
    if (answer === null)
      return fail({
        _tag: "Exited",
        detail: "mend acp answered session/new in a shape pi-mend cannot read",
      });
    sessionId = answer.sessionId;
    this.#setOptions(answer.configOptions);
    return { ok: true, client, sessionId };
  }

  #setOptions(options: ReadonlyArray<ConfigOption> | undefined): void {
    if (options === undefined) return;
    this.#options = options;
    this.#hooks.options(options);
  }

  /** Set the options the next turn runs with, where they differ from what `mend acp` holds. */
  async #choose(ready: Ready, choice: TurnChoice): Promise<string | null> {
    const wanted: ReadonlyArray<readonly [string, string]> = [
      ["model", choice.model],
      ["thought_level", choice.thoughtLevel],
    ];
    for (const [configId, value] of wanted) {
      const option = this.#options.find((candidate) => candidate.id === configId);
      if (option === undefined || option.currentValue === value) continue;
      if (!option.options.some((offered) => offered.value === value)) continue;
      const set = await ready.client.request(
        "session/set_config_option",
        { sessionId: ready.sessionId, configId, value },
        ANSWER_MS,
      );
      if (!set.ok)
        return set.failure._tag === "Rpc" ? set.failure.error.message : "mend acp stopped";
      this.#setOptions(resultAs(ConfigResult, set.value)?.configOptions);
    }
    return null;
  }

  /** Send `text` as a turn of the Mend session; the first one starts the session. */
  async prompt(
    text: string,
    choice: TurnChoice,
    signal?: AbortSignal,
  ): Promise<RemoteTurn | Trouble> {
    // Until the prompt is sent, `/mend stop` stops it here: there is no turn in Mend to cancel yet.
    const starting = new AbortController();
    this.#startingPrompt = starting;
    try {
      return await this.#send(text, choice, signal, starting.signal);
    } finally {
      if (this.#startingPrompt === starting) this.#startingPrompt = null;
    }
  }

  async #send(
    text: string,
    choice: TurnChoice,
    signal: AbortSignal | undefined,
    stopped: AbortSignal,
  ): Promise<RemoteTurn | Trouble> {
    const previous = this.#turn;
    // A turn just stopped is still ending in Mend; its last updates must not land in this one.
    if (previous !== null && previous.outcome === null)
      await Promise.race([
        previous.ended,
        new Promise<void>((resolve) => setTimeout(resolve, PREVIOUS_TURN_WAIT_MS).unref()),
      ]);
    const ready = await this.ready();
    if (!ready.ok) return ready.trouble;
    const refused = await this.#choose(ready, choice);
    if (refused !== null) return { _tag: "Refused", message: refused };
    if (signal?.aborted === true || stopped.aborted) return { _tag: "Stopped" };
    const turn = new RemoteTurn();
    this.#turn = turn;
    if (this.#storedId !== ready.sessionId) {
      this.#storedId = ready.sessionId;
      this.#hooks.attached(ready.sessionId);
    }
    void ready.client
      .request("session/prompt", { sessionId: ready.sessionId, prompt: [{ type: "text", text }] })
      .then((answer) =>
        turn.end(
          answer.ok
            ? {
                _tag: "Ended",
                stopReason: resultAs(PromptResult, answer.value)?.stopReason ?? "end_turn",
              }
            : { _tag: "Failed", failure: answer.failure },
        ),
      );
    return turn;
  }

  /**
   * The person asked to stop the running turn: Esc in pi's terminal, or `/mend stop`. Sent at once.
   * Nothing else calls it; an abort without one of those (pi quitting) never stops the Mend turn.
   */
  stop(): boolean {
    if (this.#shuttingDown) return false;
    // Still starting (`mend acp`, a reconnect, the turn's options): it is never sent.
    const starting = this.#startingPrompt;
    if (starting !== null) {
      starting.abort();
      return true;
    }
    const turn = this.#turn;
    const ready = this.#ready;
    if (turn === null || ready === null || turn.outcome !== null || this.#shuttingDown)
      return false;
    turn.stopped = true;
    ready.client.notify("session/cancel", { sessionId: ready.sessionId });
    return true;
  }

  /** pi is closing this session: end every child, never the Mend session or its turn. */
  async shutdown(): Promise<void> {
    this.#shuttingDown = true;
    this.#ready = null;
    const starting = this.#starting;
    await Promise.all([...this.#clients].map((client) => client.close()));
    if (starting !== null) await starting;
    await Promise.all([...this.#clients].map((client) => client.close()));
  }
}

const exitNote = (failure: AcpFailure): string =>
  failure._tag === "MendMissing"
    ? "mend is not on pi's PATH: install it with `npm install -g @sealant/mend`."
    : `mend acp stopped${failure._tag === "Exited" && failure.detail !== "" ? `: ${failure.detail}` : ""}. The next message starts it again.`;
