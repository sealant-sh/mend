import type { TurnSelection } from "@mend/domain/workbench";
import { type HistoryPosition } from "@mend/domain/workbench";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  type MendCommand,
  type MendLaunchOptions,
  type MendRequestResponse,
  answered,
  decodePastedImage,
  decodeRequest,
  decodeSession,
  decodeShell,
  decodeTurn,
  decodeTurnSteer,
  decodeUpgradeTicket,
  MendHttp,
} from "./mend-client.ts";
import {
  MendPastedImage,
  MendShell,
  MendRequest,
  MendSession,
  MendTurn,
  MendTurnSteer,
} from "./mend-workbench.ts";

/** What a person says into a session in Mend: turns, steers, interrupts, answers, pasted images and shells. */
export interface MendTurnsShape {
  /**
   * `POST /api/sessions/:id/images`: an image placed in the session's live workspace; Mend
   * answers the path the agent sees. Steering rights, 10 MiB, PNG, JPEG, GIF or WebP.
   */
  readonly pasteImage: (
    deviceToken: string,
    sessionId: string,
    bytes: Uint8Array,
  ) => MendCommand<MendPastedImage>;
  /**
   * `POST /api/sessions/:id/shell`: a shell beside the agent in the session's live workspace.
   * Its owner's alone (`steering.owned`); a workspace that is not running is Mend's 409.
   */
  readonly openShell: (deviceToken: string, sessionId: string) => MendCommand<MendShell>;
  /** `POST /api/processes/:id/stop`: ends a shell. */
  readonly stopShell: (deviceToken: string, processId: string) => MendCommand<void>;
  /**
   * `POST /api/upgrade-tickets` for a `tty`: Mend's single-use, thirty-second ticket that opens
   * `/api/tty?process=` for this process and nothing else. Redacted: it is never logged.
   */
  readonly ttyTicket: (deviceToken: string, processId: string) => MendCommand<Redacted.Redacted>;
  /** `POST /api/sessions/:id/turns`: one input for the session's live protocol agent. */
  readonly submitTurn: (
    deviceToken: string,
    sessionId: string,
    input: string,
    selection?: TurnSelection | null,
    receipt?: { readonly clientMessageId: string; readonly historyPosition: HistoryPosition },
  ) => MendCommand<MendTurn>;
  /**
   * `POST /api/sessions/:id/launch` in protocol mode, with the prompt as its opening turn or, for
   * an empty prompt, none. What the options leave out runs on what the session's last protocol
   * agent recorded (mend#493).
   */
  readonly launchProtocol: (
    deviceToken: string,
    sessionId: string,
    prompt: string,
    options?: MendLaunchOptions,
  ) => MendCommand<MendSession>;
  readonly steerTurn: (
    deviceToken: string,
    turnId: string,
    input: {
      readonly input: string;
      readonly clientSteerId: string;
      readonly historyPosition?: HistoryPosition;
      readonly selection?: TurnSelection;
    },
  ) => MendCommand<MendTurnSteer>;
  /** `POST /api/turns/:id/interrupt`. */
  readonly interruptTurn: (deviceToken: string, turnId: string) => MendCommand<void>;
  /** `POST /api/requests/:id/respond`. */
  readonly respondRequest: (
    deviceToken: string,
    requestId: string,
    response: MendRequestResponse,
  ) => MendCommand<MendRequest>;
}

export const makeMendTurns: Effect.Effect<MendTurnsShape, never, MendHttp> = Effect.gen(
  function* () {
    const { command } = yield* MendHttp;
    const pasteImage = (deviceToken: string, sessionId: string, bytes: Uint8Array) =>
      answered(
        command(
          "POST /api/sessions/:id/images",
          `/api/sessions/${encodeURIComponent(sessionId)}/images`,
          deviceToken,
          { contentsBase64: Buffer.from(bytes).toString("base64") },
          decodePastedImage,
        ),
        "POST /api/sessions/:id/images",
      );
    const openShell = (deviceToken: string, sessionId: string) =>
      answered(
        command(
          "POST /api/sessions/:id/shell",
          `/api/sessions/${encodeURIComponent(sessionId)}/shell`,
          deviceToken,
          {},
          decodeShell,
        ),
        "POST /api/sessions/:id/shell",
      );
    const stopShell = (deviceToken: string, processId: string) =>
      command(
        "POST /api/processes/:id/stop",
        `/api/processes/${encodeURIComponent(processId)}/stop`,
        deviceToken,
        {},
        null,
      ).pipe(Effect.asVoid);
    const ttyTicket = (deviceToken: string, processId: string) =>
      answered(
        command(
          "POST /api/upgrade-tickets",
          "/api/upgrade-tickets",
          deviceToken,
          { target: "tty", process: processId },
          decodeUpgradeTicket,
        ),
        "POST /api/upgrade-tickets",
      ).pipe(Effect.map((minted) => Redacted.make(minted.ticket)));
    const submitTurn = (
      deviceToken: string,
      sessionId: string,
      input: string,
      selection?: TurnSelection | null,
      receipt?: { readonly clientMessageId: string; readonly historyPosition: HistoryPosition },
    ) =>
      receipt === undefined
        ? answered(
            command(
              "POST /api/sessions/:id/turns",
              `/api/sessions/${encodeURIComponent(sessionId)}/turns`,
              deviceToken,
              { input, ...(selection == null ? {} : { selection }) },
              decodeTurn,
            ),
            "POST /api/sessions/:id/turns",
          )
        : answered(
            command(
              "POST /api/sessions/:id/messages",
              `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
              deviceToken,
              { input, ...(selection == null ? {} : { selection }), ...receipt, queue: true },
              Schema.decodeUnknownEffect(
                Schema.Struct({ _tag: Schema.Literal("Turn"), turn: MendTurn }),
              ),
            ),
            "POST /api/sessions/:id/messages",
          ).pipe(Effect.map((result) => result.turn));
    const launchProtocol = (
      deviceToken: string,
      sessionId: string,
      prompt: string,
      options: MendLaunchOptions = {},
    ) =>
      answered(
        command(
          "POST /api/sessions/:id/launch",
          `/api/sessions/${encodeURIComponent(sessionId)}/launch`,
          deviceToken,
          // No prompt is a launch that only brings the agent up (the gateway's relaunch).
          prompt === ""
            ? { mode: "protocol", ...options }
            : { mode: "protocol", prompt, ...options },
          decodeSession,
        ),
        "POST /api/sessions/:id/launch",
      );
    const steerTurn: MendTurnsShape["steerTurn"] = (deviceToken, turnId, input) =>
      answered(
        command(
          "POST /api/turns/:id/steer",
          `/api/turns/${encodeURIComponent(turnId)}/steer`,
          deviceToken,
          input,
          decodeTurnSteer,
        ),
        "POST /api/turns/:id/steer",
      );
    const interruptTurn = (deviceToken: string, turnId: string) =>
      command(
        "POST /api/turns/:id/interrupt",
        `/api/turns/${encodeURIComponent(turnId)}/interrupt`,
        deviceToken,
        {},
        null,
      ).pipe(Effect.asVoid);
    const respondRequest = (
      deviceToken: string,
      requestId: string,
      response: MendRequestResponse,
    ) =>
      answered(
        command(
          "POST /api/requests/:id/respond",
          `/api/requests/${encodeURIComponent(requestId)}/respond`,
          deviceToken,
          response,
          decodeRequest,
        ),
        "POST /api/requests/:id/respond",
      );

    return MendTurns.of({
      pasteImage,
      openShell,
      stopShell,
      ttyTicket,
      submitTurn,
      launchProtocol,
      steerTurn,
      interruptTurn,
      respondRequest,
    });
  },
);

/** What a person says into a session in Mend: turns, steers, interrupts, answers, pasted images and shells. */
export class MendTurns extends Context.Service<MendTurns, MendTurnsShape>()(
  "@mend/t3-gateway/MendTurns",
) {
  static readonly layer: Layer.Layer<MendTurns, never, MendHttp> = Layer.effect(
    MendTurns,
    makeMendTurns,
  );
}
