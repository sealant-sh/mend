import { type SealedSlackInstall } from "@mend/db";
import {
  imagesNotAttached,
  reactionFor,
  type SlackMessage,
  type SlackReaction,
  type ThreadImage,
} from "@mend/slack";
import { Cause, Effect } from "effect";

import type { SlackRunnerContext } from "./slack-runner-context.ts";
import {
  type SlackMention,
  type StartRefusal,
  handlingFailed,
  quietly,
  refusalDetail,
  refusalWords,
  replyThreadOf,
} from "./slack-runner-words.ts";

/** What the runner says in a thread: whispers, replies, reactions and refusals. */
export const makeSlackRunnerTalk = (ctx: SlackRunnerContext) => {
  const { cipher, slack } = ctx;
  /** The bot token, or null (logged) when it cannot be unsealed. */
  const botTokenOf = (install: SealedSlackInstall) =>
    cipher
      .decrypt(install.sealedBotToken)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("slack runner: bot token not unsealed").pipe(
            Effect.annotateLogs({ organizationId: install.organizationId, cause: error.message }),
            Effect.as(null),
          ),
        ),
      );

  /**
   * A reply only the requester sees: in the mention's thread when it has one, else in the
   * channel. An ephemeral message posted into a thread nobody has replied to yet is accepted
   * (`ok: true`) and shown nowhere — no reply count, no message in the channel.
   */
  const whisper = (token: string, mention: SlackMention, message: SlackMessage) =>
    quietly(
      "chat.postEphemeral",
      slack.postEphemeral(token, {
        channel: mention.channelId,
        user: mention.slackUserId,
        ...(mention.threadTs === null ? {} : { threadTs: mention.threadTs }),
        text: message.text,
        blocks: message.blocks,
      }),
    );

  /** A reply in the mention's thread, which everyone in it reads. */
  const say = (token: string, mention: SlackMention, message: SlackMessage) =>
    slack.postMessage(token, {
      channel: mention.channelId,
      threadTs: replyThreadOf(mention),
      text: message.text,
      blocks: message.blocks,
    });

  /** Put `reaction` on the request, and take off the one it replaces. */
  const react = (
    token: string,
    mention: SlackMention,
    reaction: SlackReaction | null,
    replacing: SlackReaction | null = null,
  ) =>
    Effect.gen(function* () {
      const at = { channel: mention.channelId, timestamp: mention.messageTs };
      if (reaction !== null) {
        yield* quietly("reactions.add", slack.reactionsAdd(token, { ...at, name: reaction }));
      }
      if (replacing !== null && replacing !== reaction) {
        yield* quietly(
          "reactions.remove",
          slack.reactionsRemove(token, { ...at, name: replacing }),
        );
      }
    });

  const refuse = (token: string, mention: SlackMention, message: SlackMessage, loud: boolean) =>
    Effect.gen(function* () {
      if (loud) yield* quietly("chat.postMessage", say(token, mention, message));
      else yield* whisper(token, mention, message);
      yield* react(token, mention, reactionFor("refused"));
    });

  /**
   * A refusal from `SessionStart`, in the thread in words that name no path or stderr, and in
   * full only to the requester.
   */
  const refuseStart = (
    token: string,
    mention: SlackMention,
    wording: (reason: string) => SlackMessage,
    error: StartRefusal,
    stored: string,
  ) =>
    Effect.gen(function* () {
      yield* refuse(token, mention, wording(refusalWords(error, stored)), true);
      const detail = refusalDetail(error);
      if (detail !== null) yield* whisper(token, mention, wording(detail));
    });

  /**
   * Past its claim, a request that fails unexpectedly is reported in its thread, as a line that
   * names nothing internal, with ❌ on the request; the cause goes to the log. Best effort: a
   * Slack write that fails here is dropped. An interruption (shutdown) posts nothing.
   */
  const reportingFailure =
    (install: SealedSlackInstall, mention: SlackMention) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, never, R> =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("slack runner: request handling failed").pipe(
              Effect.annotateLogs({
                organizationId: install.organizationId,
                channelId: mention.channelId,
                messageTs: mention.messageTs,
                cause: Cause.pretty(cause),
              }),
            );
            if (Cause.hasInterruptsOnly(cause)) return undefined;
            const token = yield* botTokenOf(install);
            if (token === null) return undefined;
            yield* quietly("chat.postMessage", say(token, mention, handlingFailed));
            yield* react(token, mention, reactionFor("failed"), reactionFor("starting"));
            return undefined;
          }).pipe(
            // Best effort: a Slack write that fails here is logged and dropped; so is a bug in
            // the report itself, which must not end the runner.
            Effect.catchCause((reportCause) =>
              Cause.hasInterruptsOnly(reportCause)
                ? Effect.succeed(undefined)
                : Effect.logWarning("slack runner: the failure was not reported", reportCause).pipe(
                    Effect.as(undefined),
                  ),
            ),
          ),
        ),
      );

  /** Tell the requester which images their turn left out, if any. */
  const sayWhatWasLeftOut = (
    token: string,
    mention: SlackMention,
    images: ReadonlyArray<ThreadImage>,
  ) => {
    const message = imagesNotAttached(images);
    return message === null ? Effect.void : whisper(token, mention, message);
  };

  return {
    botTokenOf,
    whisper,
    say,
    react,
    refuse,
    refuseStart,
    reportingFailure,
    sayWhatWasLeftOut,
  };
};
