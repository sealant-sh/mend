import { type SealedSlackInstall, type SlackThreadSession } from "@mend/db";
import { SessionId } from "@mend/domain";
import { pullRequestMediaLine } from "@mend/domain/workbench";
import {
  answersFromMention,
  DEFAULT_MENTION_VOCABULARY,
  isDirectMessage,
  landedMessage,
  landingLine,
  notLanded,
  parseMention,
  projectsNamedBy,
  renderFollowUpTurn,
  skippedImage,
  turnImages,
} from "@mend/slack";
import { Effect, Result } from "effect";

import type { SlackRunnerContext } from "./slack-runner-context.ts";
import type { makeSlackRunnerStarts } from "./slack-runner-starts.ts";
import type { makeSlackRunnerTalk } from "./slack-runner-talk.ts";
import type { makeSlackRunnerThreads } from "./slack-runner-threads.ts";
import {
  SLACK_TURN_IMAGE_LIMITS,
  type SlackMention,
  answerLeavesImages,
  intentOfRequest,
  landingUnderWay,
  memberOf,
  modelEffortNotApplied,
  notAnswered,
  notLinkedYet,
  notSent,
  ownerOnly,
  requestOf,
  wordsOf,
} from "./slack-runner-words.ts";

/** What the runner does with a reply in a thread that has a session: a message, a land, or a switch. */
export const makeSlackRunnerFollowUps = (
  ctx: SlackRunnerContext,
  prior: ReturnType<typeof makeSlackRunnerTalk> &
    ReturnType<typeof makeSlackRunnerThreads> &
    ReturnType<typeof makeSlackRunnerStarts>,
) => {
  const {
    links,
    threads,
    sessions,
    worktrees,
    access,
    conversationActions,
    steering,
    conversationRequests,
    ownerLanding,
  } = ctx;
  const {
    whisper,
    refuse,
    sayWhatWasLeftOut,
    attachImages,
    candidatesFor,
    recordIntent,
    startFor,
    resumeOrStartAnew,
  } = prior;
  /**
   * A mention in a thread that has a session (docs/adr/0006-slack.md, "Follow-ups in a thread"):
   * a turn for the thread's latest session, through the same steering check as the web app, so
   * the owner always may and anyone else only while the owner shares control. When the agent
   * asked the owner a question, the owner's mention answers it instead. A mention that names
   * another project, harness or base branch asks for another session, and gets one.
   */
  const followUp = Effect.fnUntraced(function* (
    install: SealedSlackInstall,
    token: string,
    mention: SlackMention,
    userId: string,
    thread: SlackThreadSession,
  ) {
    const session = yield* sessions
      .byId(thread.sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null) return yield* startFor(install, token, mention, userId, null);
    const candidates = yield* candidatesFor(memberOf(install, userId), mention.channelId);
    const parsed = parseMention(mention.text, install.botUserId, {
      ...DEFAULT_MENTION_VOCABULARY,
      projects: candidates,
    });
    if (parsed.rejected.length > 0) {
      const reasons = parsed.rejected.map(
        (rejected) => `${rejected.option}=${rejected.value} · ${rejected.reason}`,
      );
      return yield* refuse(token, mention, notSent(reasons.join("; ")), false);
    }
    const { project, harness, branch, model, effort } = parsed.options;
    // A session keeps the model and effort it started with; a new one takes them (`new`).
    const unapplied = model !== null || effort !== null;
    const named = project === null ? [] : projectsNamedBy(project.value, candidates);
    const elsewhere =
      (project !== null && !(named.length === 1 && named[0]?.id === session.projectId)) ||
      (harness !== null && harness.value !== session.harness) ||
      branch !== null;
    if (elsewhere) return yield* startFor(install, token, mention, userId, null);

    const allowed = yield* steering
      .authorizeUser(session, memberOf(install, userId))
      .pipe(Effect.result);
    if (allowed._tag === "Failure") {
      return yield* refuse(
        token,
        mention,
        notSent(
          allowed.failure._tag === "NotFound"
            ? "the session is not available to you"
            : allowed.failure.message,
        ),
        false,
      );
    }
    const sessionProject = yield* access
      .projectAs(memberOf(install, userId), session.projectId)
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)));
    // Everyone in a channel reads what the session posts: a project made private since is out.
    if (
      !isDirectMessage(mention.channelId) &&
      (sessionProject === null || sessionProject.visibility !== "shared")
    ) {
      return yield* refuse(
        token,
        mention,
        notSent("the session's project is private · a channel offers shared projects only"),
        false,
      );
    }
    const images = turnImages(mention.files);

    // The owner's mention answers the agent's question, when it asked one.
    if (session.ownerUserId === userId) {
      const [question] = (yield* conversationRequests
        .listRequests(session.id, true)
        .pipe(Effect.orDie)).filter((request) => request.kind === "user-input");
      if (question !== undefined) {
        const answer = answersFromMention(question.questions, wordsOf(install.botUserId, mention));
        if (answer.kind === "refused") {
          return yield* refuse(token, mention, notAnswered(answer.reason), false);
        }
        const answered = yield* conversationActions
          .respondRequest(question.id, { answers: answer.answers }, userId)
          .pipe(Effect.result);
        if (answered._tag === "Success") {
          if (images.length > 0) yield* whisper(token, mention, answerLeavesImages);
          if (unapplied) yield* whisper(token, mention, modelEffortNotApplied);
          return;
        }
        // Answered in Mend meanwhile, or the agent is gone: the words go on as a turn.
      }
    }

    if (parsed.prompt === "" && images.length === 0) {
      return yield* refuse(token, mention, notSent("the mention has no request"), false);
    }
    // The images ride the paste's path into the session's harness home, and the turn names them.
    const attached =
      sessionProject === null
        ? images.map((file) => skippedImage(file, "not-stored", SLACK_TURN_IMAGE_LIMITS))
        : yield* attachImages(token, session.id, userId, images);
    const turn = renderFollowUpTurn({
      prompt: parsed.prompt,
      requestFiles: mention.files,
      images: new Map(attached.map((image) => [image.file.id, image])),
    });
    const sent = yield* conversationActions
      .submitTurn(session.id, turn, userId)
      .pipe(Effect.result);
    // A turn the sender could not run on their own login (docs/adr/0016, decision 6), or one to
    // another person's opencode session: said, and nothing is resumed or started in its place.
    if (sent._tag === "Failure" && sent.failure._tag === "SessionTurnRefusedError") {
      return yield* refuse(token, mention, notSent(sent.failure.message), false);
    }
    // `autopr=` on a follow-up overrides what its own turn reads as; without it, automatic
    // landing reads the follow-up's intent itself.
    const reading = intentOfRequest(parsed.options.autopr, null);
    if (sent._tag === "Success") yield* recordIntent(session.id, reading, sent.success);
    // A new session in the thread fetches the images again, and says what it left out itself.
    const delivered =
      sent._tag === "Success" ||
      (yield* resumeOrStartAnew(install, token, mention, userId, session, turn, reading));
    if (delivered) yield* sayWhatWasLeftOut(token, mention, attached);
    if (delivered && unapplied) yield* whisper(token, mention, modelEffortNotApplied);
  });

  /**
   * "Push and open pull request" on a turn whose change did not land (docs/adr/0007-landing.md,
   * "Surfaces"): everyone in the thread sees the button, and it lands only for the change's
   * owner, as them, through the same landing as the web app's Land panel. Anyone else is told
   * so where only they read it. The owner hears how it ended; the status message says it to
   * everyone.
   */
  const landFromThread = Effect.fn("SlackRunner.landFromThread")(function* (
    install: SealedSlackInstall,
    token: string,
    channel: string,
    slackUserId: string,
    sessionId: SessionId,
  ) {
    const thread = yield* threads.forSession(sessionId);
    if (thread === null || thread.teamId !== install.teamId || thread.channelId !== channel) {
      return;
    }
    const at = requestOf(thread, slackUserId);
    const link = yield* links.bySlackUser(install.teamId, slackUserId);
    if (link === null) return yield* whisper(token, at, notLinkedYet);
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null) return yield* whisper(token, at, notLanded("the session is gone"));
    // The change's owner, not whoever owns this session: a teammate's session in the owner's
    // worktree lends no key.
    const owner = yield* worktrees.changeOwnerOf(session.worktreeId);
    if (owner === null || owner !== link.userId) {
      // The thread's requester is the session's owner; name them only when they own the change.
      const named = owner !== null && owner === session.ownerUserId ? thread.slackUserId : null;
      return yield* whisper(token, at, ownerOnly(named));
    }
    const project = yield* access
      .projectAs(memberOf(install, link.userId), session.projectId)
      .pipe(Effect.catchTag("NotFound", () => Effect.succeed(null)));
    if (project === null) {
      return yield* whisper(token, at, notLanded("the project is not available to you"));
    }
    // Everyone in a channel reads the status message the landing moves.
    if (!isDirectMessage(channel) && project.visibility !== "shared") {
      return yield* whisper(
        token,
        at,
        notLanded("the session's project is private · a channel offers shared projects only"),
      );
    }
    yield* whisper(token, at, landingUnderWay);
    const landed = yield* ownerLanding
      .landWorktree({
        session,
        project,
        ownerUserId: link.userId,
        trigger: "manual",
        webOrigin: install.webOrigin,
      })
      .pipe(Effect.result);
    if (landed._tag === "Failure") {
      return yield* whisper(token, at, notLanded(landed.failure.message));
    }
    const said = landed.success.map(({ name, result }) => {
      const repository = name === null ? "" : `${name} · `;
      if (Result.isFailure(result)) {
        return { lines: [`${repository}${result.failure.message}`], ran: false, url: null };
      }
      const { landing, pullRequest } = result.success;
      const how =
        pullRequest._tag === "opened" || pullRequest._tag === "updated" ? pullRequest : null;
      const media = how === null ? null : pullRequestMediaLine(how.media);
      return {
        lines: [
          `${repository}${landingLine(landing, [], how?._tag ?? null)}`,
          ...(media === null ? [] : [media]),
        ],
        ran: true,
        url: landing.pullRequest?.url ?? null,
      };
    });
    const words = said.flatMap(({ lines }) => lines).join("\n");
    // Nothing ran: every repository says why.
    if (said.every(({ ran }) => !ran)) return yield* whisper(token, at, notLanded(words));
    const urls = said.flatMap(({ url }) => (url === null ? [] : [url]));
    // One pull request has a button; several are named by their repository's line.
    yield* whisper(token, at, landedMessage(words, urls.length === 1 ? (urls[0] ?? null) : null));
  });

  return { followUp, landFromThread };
};
