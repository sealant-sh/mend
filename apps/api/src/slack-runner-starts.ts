import { LaunchRequest } from "@mend/api-contracts";
import { type SealedSlackInstall } from "@mend/db";
import { ProjectId } from "@mend/domain";
import {
  currentAgentProcess,
  type RequestIntentReading,
  type Session,
} from "@mend/domain/workbench";
import { NO_THREAD_PROJECT, type ThreadProjectOptions } from "@mend/inference";
import {
  DEFAULT_MENTION_VOCABULARY,
  isDirectMessage,
  parseMention,
  projectPicker,
  reactionFor,
  renderOpeningTurn,
  sessionUrl,
  slackToPlain,
  NO_PREVIEWS,
  editedReceipt,
  postedReceipt,
  receiptAfter,
  storedReceipt,
  statusMessage,
  switchOffered,
  threadContext,
  turnImages,
  type SlackSessionState,
  type SlackThreadMessage,
} from "@mend/slack";
import { updateRefusalOf } from "@mend/slack/client";
import { Effect, Option } from "effect";

import type { SlackRunnerContext } from "./slack-runner-context.ts";
import type { makeSlackRunnerTalk } from "./slack-runner-talk.ts";
import type { makeSlackRunnerThreads } from "./slack-runner-threads.ts";
import {
  type SlackMention,
  type SwitchedSession,
  chooseProject,
  emptyRequest,
  followUpWhenNotLive,
  intentOfRequest,
  launchFailed,
  memberOf,
  notResumed,
  notSent,
  notStarted,
  pickable,
  pickerRequestKey,
  quietly,
  refusalDetail,
  refusalWords,
  renderingOf,
  replyThreadOf,
  slackStateOf,
  startingAnew,
  unknownProject,
} from "./slack-runner-words.ts";

/** How the runner starts a session for a thread, or resumes the one it had. */
export const makeSlackRunnerStarts = (
  ctx: SlackRunnerContext,
  prior: ReturnType<typeof makeSlackRunnerTalk> & ReturnType<typeof makeSlackRunnerThreads>,
) => {
  const {
    resourceStatus,
    defaults,
    threads,
    sessions,
    audit,
    slack,
    start,
    engineConversationActions,
    processes,
    reports,
    now,
  } = ctx;
  const {
    whisper,
    say,
    react,
    refuse,
    refuseStart,
    sayWhatWasLeftOut,
    readThread,
    attachImages,
    credentialProblem,
    candidatesFor,
    inferProject,
    recordIntent,
    stopSwitched,
  } = prior;
  /** Start a session for a linked person, or say why not. */
  const startFor = Effect.fn("SlackRunner.startFor")(function* (
    install: SealedSlackInstall,
    token: string,
    mention: SlackMention,
    userId: string,
    picked: ProjectId | null,
    /**
     * The session this one replaces, when the requester switched its project. It is stopped
     * only once this one is created: every check before that leaves it running.
     */
    replacing: SwitchedSession | null = null,
  ) {
    const direct = isDirectMessage(mention.channelId);
    const candidates = yield* candidatesFor(memberOf(install, userId), mention.channelId);
    const parsed = parseMention(mention.text, install.botUserId, {
      ...DEFAULT_MENTION_VOCABULARY,
      projects: candidates,
    });
    if (parsed.rejected.length > 0) {
      const reasons = parsed.rejected.map(
        (rejected) => `${rejected.option}=${rejected.value} · ${rejected.reason}`,
      );
      return yield* refuse(token, mention, notStarted(reasons.join("; ")), false);
    }

    const thread =
      mention.threadTs === null
        ? Option.some<ReadonlyArray<SlackThreadMessage>>([])
        : yield* readThread(token, mention.channelId, mention.threadTs, mention.messageTs).pipe(
            Effect.map(Option.some),
            Effect.catch((error) =>
              refuse(
                token,
                mention,
                notStarted(`the thread could not be read · ${error.code}`),
                true,
              ).pipe(Effect.as(Option.none())),
            ),
          );
    if (Option.isNone(thread)) return;
    const context = threadContext(thread.value, {
      teamId: install.teamId,
      botUserId: install.botUserId,
      mentionTs: mention.messageTs,
    });
    // The mention as the thread read it is the latest word on its files; a click or a link that
    // waited carries none of its own.
    const requestFiles =
      thread.value.find((message) => message.ts === mention.messageTs)?.files ?? mention.files;
    const images = turnImages(requestFiles, context);
    if (
      parsed.prompt === "" &&
      context.messages.length === 0 &&
      turnImages(requestFiles).length === 0
    ) {
      return yield* whisper(token, mention, emptyRequest);
    }

    const threadSession =
      mention.threadTs === null
        ? null
        : yield* threads.latestInThread({
            teamId: install.teamId,
            channelId: mention.channelId,
            threadTs: mention.threadTs,
          });
    const threadSessionProject =
      threadSession === null
        ? null
        : yield* sessions.byId(threadSession.sessionId).pipe(
            Effect.map((session) => session.projectId),
            Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)),
          );
    const names = (id: string) => (id === install.botUserId ? "mend" : undefined);
    const choiceInput = {
      candidates,
      picked,
      named: parsed.options.project?.value ?? null,
      threadSession: threadSessionProject,
      threadText: [...thread.value.map((message) => message.text), mention.text]
        .map((text) => slackToPlain(text, names))
        .join("\n"),
      channelDefault:
        (yield* defaults.channelDefault(install.teamId, mention.channelId))?.projectId ?? null,
      personalDefault: yield* defaults.personalDefault(userId),
    };
    const first = chooseProject({ ...choiceInput, inferred: "not-asked" });
    // Inference runs only when the message, the thread's session and its links left the
    // choice open, and it also reads the natural options the parser left in the request.
    const inference =
      first.kind === "infer"
        ? yield* inferProject(install, userId, candidates, parsed, context)
        : NO_THREAD_PROJECT;
    const choice =
      first.kind === "infer"
        ? chooseProject({
            ...choiceInput,
            inferred: {
              projectId: inference.projectId === null ? null : ProjectId.make(inference.projectId),
              likeliest: inference.likeliest.map((id) => ProjectId.make(id)),
            },
          })
        : first;
    if (choice.kind === "unknown") {
      return yield* refuse(token, mention, notStarted(unknownProject(choice, direct)), false);
    }
    if (choice.kind === "ask" || choice.kind === "infer") {
      const likeliest = choice.kind === "ask" ? choice.likeliest : [];
      const rest = candidates.filter((project) => !likeliest.includes(project));
      return yield* whisper(
        token,
        mention,
        projectPicker({
          requestKey: pickerRequestKey(mention),
          reason: choice.kind === "ask" ? choice.reason : "none",
          likeliest: pickable(likeliest.length > 0 ? likeliest : candidates),
          all: pickable([...likeliest, ...rest]),
        }),
      );
    }

    // What the request said wins over what inference read in it.
    const chosen: ThreadProjectOptions = {
      harness: parsed.options.harness?.value ?? inference.options.harness,
      model: parsed.options.model?.value ?? inference.options.model,
      effort: parsed.options.effort?.value ?? inference.options.effort,
      branch: parsed.options.branch?.value ?? inference.options.branch,
    };
    const harness = chosen.harness ?? install.settings.defaultHarness;
    const noCredential = yield* credentialProblem(userId, harness);
    if (noCredential !== null) {
      return yield* refuse(token, mention, notStarted(noCredential), true);
    }

    // Provision first, then launch: the thread hears about the session while its workspace
    // builds, which takes minutes. Both halves are SessionStart's, with its checks.
    const created = yield* start
      .createAs(memberOf(install, userId), choice.project.id, {
        harness,
        label: null,
        name: null,
        base: chosen.branch,
        origin: "slack",
        // `autopr=` is the session's own override (docs/adr/0007-landing.md); a project set
        // to off still wins over it.
        autoLand: parsed.options.autopr,
      })
      .pipe(Effect.result);
    if (created._tag === "Failure") {
      return yield* refuseStart(
        token,
        mention,
        notStarted,
        created.failure,
        "the worktree could not be created",
      );
    }
    const session = created.success;
    // Before the stop, so the reporter already finds the request the replacement's.
    yield* threads.record({
      sessionId: session.id,
      teamId: install.teamId,
      channelId: mention.channelId,
      threadTs: replyThreadOf(mention),
      requestTs: mention.messageTs,
      slackUserId: mention.slackUserId,
      projectSource: choice.source,
      external: mention.external !== false,
    });
    if (replacing !== null) yield* stopSwitched(token, mention, userId, replacing);
    yield* audit.record({
      organizationId: choice.project.organizationId,
      actorUserId: userId,
      action: "slack.session_started",
      subjectType: "session",
      subjectId: session.id,
      data: {
        teamId: install.teamId,
        channelId: mention.channelId,
        messageTs: mention.messageTs,
        slackUserId: mention.slackUserId,
        projectId: choice.project.id,
        projectName: choice.project.name,
        projectSource: choice.source,
        ...(replacing === null ? {} : { switchedFrom: replacing.session.id }),
      },
    });
    yield* react(token, mention, reactionFor("starting"));
    const resourceStatusLines = (yield* resourceStatus.forWorktree(
      session.projectId,
      session.worktreeId,
    )).map((each) => each.statusLine);
    const status = (state: SlackSessionState, current: Session) =>
      statusMessage({
        project: choice.project.name,
        source: choice.source,
        harness,
        branch: current.branch,
        state,
        recorded: current.sealantRunId !== null,
        change: null,
        url: sessionUrl(install.webOrigin, current.id),
        switchSession: switchOffered(state, []) ? current.id : null,
        previews: NO_PREVIEWS,
        resourceStatusLines,
      });
    const shown = status("starting", session);
    const posted = yield* say(token, mention, shown).pipe(
      Effect.map((message) => message.ts),
      Effect.catch((error) =>
        Effect.logWarning("slack runner: status message not posted").pipe(
          Effect.annotateLogs({ code: error.code }),
          Effect.as(null),
        ),
      ),
    );
    const posting = postedReceipt(renderingOf(shown));
    const postedStatus = storedReceipt(posting);
    if (posted !== null) {
      yield* threads.setStatusTs(session.id, posted, { state: "starting", status: postedStatus });
    }
    /** Move the status message on from `starting`, or ask the reporter once it has. */
    const updateStatus = (state: SlackSessionState, current: Session) =>
      Effect.gen(function* () {
        if (posted === null) return;
        const next = status(state, current);
        const claimed = storedReceipt(editedReceipt(renderingOf(next), now()));
        const moved = yield* threads.claimStatus(
          session.id,
          { state: "starting", status: postedStatus },
          { state, status: claimed },
        );
        const edited =
          moved &&
          (yield* slack.update(token, { channel: mention.channelId, ts: posted, ...next }).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("slack runner: chat.update failed").pipe(
                Effect.annotateLogs({ method: error.method, code: error.code }),
                Effect.andThen(
                  threads.claimStatus(
                    session.id,
                    { state, status: claimed },
                    {
                      state,
                      status: storedReceipt(receiptAfter(posting, updateRefusalOf(error), now())),
                    },
                  ),
                ),
                Effect.as(false),
              ),
            ),
          ));
        if (!edited) yield* reports.request({ _tag: "Session", id: session.id });
      });

    const attached = yield* attachImages(token, session.id, userId, images);
    yield* sayWhatWasLeftOut(token, mention, attached);
    const opening = renderOpeningTurn({
      prompt: parsed.prompt,
      context,
      requesterUserId: mention.slackUserId,
      requestFiles,
      images: new Map(attached.map((image) => [image.file.id, image])),
    });
    const launched = yield* start
      .launchAs(
        userId,
        session,
        new LaunchRequest({
          mode: "protocol",
          prompt: opening,
          ...(chosen.model === null ? {} : { model: chosen.model }),
          ...(chosen.effort === null ? {} : { effort: chosen.effort }),
        }),
      )
      .pipe(Effect.result);
    if (launched._tag === "Failure") {
      yield* quietly(
        "chat.postMessage",
        say(
          token,
          mention,
          launchFailed(refusalWords(launched.failure, "the session could not be launched")),
        ),
      );
      const detail = refusalDetail(launched.failure);
      if (detail !== null) yield* whisper(token, mention, launchFailed(detail));
      yield* react(token, mention, reactionFor("failed"), reactionFor("starting"));
      yield* updateStatus("failed", session);
      return;
    }
    yield* updateStatus(slackStateOf(launched.success), launched.success);
    yield* recordIntent(session.id, intentOfRequest(parsed.options.autopr, inference.intent));
  });

  /**
   * A follow-up whose session no longer takes turns here: resume it with the prompt as its
   * opening turn when the engine can (`followUpWhenNotLive`), through `SessionStart.launchAs`,
   * the web app's launch with its launch slot, as the person who sent it. Otherwise say so in
   * the thread and start a new session there, with the thread as context. True when the session
   * took the turn.
   */
  const resumeOrStartAnew = Effect.fnUntraced(function* (
    install: SealedSlackInstall,
    token: string,
    mention: SlackMention,
    userId: string,
    session: Session,
    prompt: string,
    reading: RequestIntentReading | null,
  ) {
    const agent = currentAgentProcess(yield* processes.listForSession(session.id));
    switch (followUpWhenNotLive(session, agent)) {
      case "starting":
        yield* refuse(
          token,
          mention,
          notSent("the session is still starting · mention Mend again once it runs"),
          false,
        );
        return false;
      case "out-of-reach":
        yield* refuse(
          token,
          mention,
          notSent("the session's agent runs where Slack cannot reach it · send it from Mend"),
          false,
        );
        return false;
      case "start-new":
        yield* quietly("chat.postMessage", say(token, mention, startingAnew));
        yield* startFor(install, token, mention, userId, null);
        return false;
      case "resume":
        break;
    }
    // A resume's workspace starts on the owner's credentials; in a worktree that runs per
    // person the sender's turn then runs on their own login (docs/adr/0016, decision 6), which
    // is checked as the web app's turns are.
    const noCredential = yield* credentialProblem(session.ownerUserId ?? userId, session.harness);
    if (noCredential !== null) {
      yield* refuse(token, mention, notResumed(noCredential), true);
      return false;
    }
    const steeringRefused = yield* engineConversationActions.steeringRefusal(session, userId);
    if (steeringRefused !== null) {
      yield* refuse(token, mention, notResumed(steeringRefused), true);
      return false;
    }
    const resumed = yield* start
      .launchAs(userId, session, new LaunchRequest({ mode: "protocol", prompt }))
      .pipe(Effect.result);
    if (resumed._tag === "Failure") {
      yield* refuseStart(
        token,
        mention,
        notResumed,
        resumed.failure,
        "the session could not be resumed",
      );
      return false;
    }
    yield* recordIntent(session.id, reading);
    return true;
  });

  return { startFor, resumeOrStartAnew };
};
