import { type SealedSlackInstall, type SlackThreadSession } from "@mend/db";
import { SessionId } from "@mend/domain";
import {
  isCredentialProvider,
  loginChoiceOf,
  unchosenLoginSummary,
  type AgentTurn,
  type RequestIntentReading,
} from "@mend/domain/workbench";
import {
  NO_THREAD_PROJECT,
  THREAD_PROJECT_CANDIDATE_LIMIT,
  THREAD_PROJECT_ENTRY_LIMIT,
} from "@mend/inference";
import { asSealantUser } from "@mend/sealant";
import {
  DEFAULT_MENTION_VOCABULARY,
  fetchLimit,
  imageRefusal,
  isDirectMessage,
  isStoppedState,
  projectPicker,
  reactionFor,
  skippedImage,
  switchOffered,
  type ParsedMention,
  type SlackThreadFile,
  type SlackThreadMessage,
  type ThreadContext,
  type ThreadImage,
  type ThreadImageSkip,
} from "@mend/slack";
import { exitUnlessInterrupted } from "@mend/telemetry";
import { Cause, Effect } from "effect";

import { type Actor } from "./access.ts";
import type { SlackRunnerContext } from "./slack-runner-context.ts";
import type { makeSlackRunnerTalk } from "./slack-runner-talk.ts";
import {
  CREDENTIALED_HARNESSES,
  SLACK_TURN_IMAGE_LIMITS,
  type SlackMention,
  type SwitchedSession,
  earlierNotStopped,
  memberOf,
  notSwitched,
  onlySwitcher,
  pickable,
  pickerRequestKey,
  requestGone,
  requestOf,
  type StartableProject,
} from "./slack-runner-words.ts";

/** How the runner reads a thread: its messages and images, the project it is about, the login it needs, and a switch between sessions. */
export const makeSlackRunnerThreads = (
  ctx: SlackRunnerContext,
  prior: ReturnType<typeof makeSlackRunnerTalk>,
) => {
  const {
    links,
    threads,
    sessions,
    slack,
    access,
    projectRepositories,
    sealant,
    reader,
    storeReads,
    conversationActions,
    launchActions,
    steering,
    conversationTurns,
    controls,
    reports,
    now,
    inferenceCeiling,
    options,
  } = ctx;
  const { whisper, react } = prior;
  /**
   * The thread up to the mention, with each author's display name looked up. A name Slack will
   * not give stays null, and the message is quoted under the user id.
   */
  const readThread = (token: string, channel: string, parentTs: string, latest: string) =>
    Effect.gen(function* () {
      const messages = yield* slack.conversationsReplies(token, {
        channel,
        ts: parentTs,
        latest,
      });
      const authors = [
        ...new Set(
          messages.flatMap((message) =>
            message.userId === null || message.isBot ? [] : [message.userId],
          ),
        ),
      ].slice(0, 50);
      const names = new Map<string, string>();
      yield* Effect.forEach(
        authors,
        (userId) =>
          slack.usersInfo(token, userId).pipe(
            Effect.map((user) => void names.set(userId, user.displayName)),
            Effect.ignore({ log: "Warn", message: "slack runner: users info failed; skipped" }),
          ),
        { concurrency: 4, discard: true },
      );
      return messages.map(
        (message): SlackThreadMessage =>
          message.userId !== null && names.has(message.userId)
            ? { ...message, displayName: names.get(message.userId) ?? null }
            : message,
      );
    });

  /**
   * Attach a turn's images (`turnImages`) through the paste's path (`storePastedImage`): fetch
   * each from Slack with the bot token and place it as an image `sender` pasted. Co-located: in
   * the session's harness home on this machine, which every workspace of the session mounts.
   * Captured: in its running workspace, as `sender` where it runs per person (docs/adr/0016); a
   * captured session with no running workspace (its opening turn, written before the workspace
   * exists) takes none, and says so (`not-live`). In order, within `SLACK_TURN_IMAGE_LIMITS`; an
   * image that cannot be attached is skipped with why, and nothing here fails the turn.
   */
  const attachImages = (
    token: string,
    sessionId: SessionId,
    sender: string,
    files: ReadonlyArray<SlackThreadFile>,
  ) =>
    Effect.gen(function* () {
      const limits = SLACK_TURN_IMAGE_LIMITS;
      const images: Array<ThreadImage> = [];
      let taken = { count: 0, bytes: 0 };
      for (const file of files) {
        const refusal = imageRefusal(file, taken, limits);
        if (refusal !== null || file.urlPrivate === null) {
          images.push(skippedImage(file, refusal ?? "unreadable", limits));
          continue;
        }
        const cap = fetchLimit(taken, limits);
        const fetched = yield* slack
          .filesDownload(token, file.urlPrivate, { maxBytes: cap.maxBytes })
          .pipe(Effect.result);
        if (fetched._tag === "Failure") {
          if (fetched.failure.code !== "too_large") {
            yield* Effect.logWarning("slack runner: image not fetched").pipe(
              Effect.annotateLogs({ sessionId, fileId: file.id, code: fetched.failure.code }),
            );
          }
          images.push(
            skippedImage(
              file,
              fetched.failure.code === "too_large" ? cap.over : "unreadable",
              limits,
            ),
          );
          continue;
        }
        const stored = yield* conversationActions
          .storePastedImage(sessionId, fetched.success.bytes, sender)
          .pipe(Effect.result);
        if (stored._tag === "Failure") {
          const failure = stored.failure;
          const skip: ThreadImageSkip =
            failure._tag === "SessionNotLiveError"
              ? "not-live"
              : failure._tag === "PastedImageError" && failure.reason === "not-an-image"
                ? "type"
                : failure._tag === "PastedImageError" && failure.reason === "too-large"
                  ? "size"
                  : "not-stored";
          if (skip === "not-stored") {
            yield* Effect.logWarning("slack runner: image not stored").pipe(
              Effect.annotateLogs({ sessionId, fileId: file.id, cause: failure.message }),
            );
          }
          images.push(skippedImage(file, skip, limits));
          continue;
        }
        images.push({
          kind: "attached",
          file,
          path: stored.success.path,
          bytes: stored.success.bytes,
        });
        taken = { count: taken.count + 1, bytes: taken.bytes + stored.success.bytes };
      }
      return images;
    });

  /**
   * Why the owner cannot run this harness, or null. A harness needs the owner's own chosen
   * default account, as the engine asks for it; a platform that does not answer is left to the
   * launch, which reports its own failure.
   */
  const credentialProblem = (userId: string, harness: string) =>
    CREDENTIALED_HARNESSES.has(harness)
      ? sealant
          .connectedAccounts(userId)
          .list()
          .pipe(
            Effect.map((accounts) => {
              const choice = loginChoiceOf(accounts, harness);
              if (choice._tag === "chosen" && choice.account.status === "active") return null;
              if (choice._tag === "unchosen" && isCredentialProvider(harness)) {
                const summary = unchosenLoginSummary(harness, choice.accounts.length);
                return `${summary.wordsAndSessionUse} ${summary.remedy}`;
              }
              return `no active ${harness} account is connected to your Mend account · connect one in Mend under Settings → Connected accounts`;
            }),
            Effect.catch(() => Effect.succeed(null)),
          )
      : Effect.succeed(null);

  /**
   * The projects a person may start in here (docs/adr/0006-slack.md): the ones they can see,
   * and in a channel only the shared ones, since everyone in it reads what Mend posts.
   */
  const candidatesFor = (actor: Actor, channelId: string) =>
    Effect.gen(function* () {
      const visible = (yield* access.visibleProjectsOf(actor)).filter(
        (project) => isDirectMessage(channelId) || project.visibility === "shared",
      );
      const repositories = yield* projectRepositories.firstOfEach(visible.map((row) => row.id));
      return visible.flatMap(({ id, name, organizationId }): ReadonlyArray<StartableProject> => {
        const repository = repositories.get(id);
        return repository === undefined
          ? []
          : [{ id, name, organizationId, originUrl: repository.originUrl, repository }];
      });
    });

  /**
   * Ask inference which candidate the thread is about, as the requester, on their subscription
   * and within their organization's hourly ceiling. Each candidate is described by its name,
   * origin, default branch and the root of that branch's tree; no code is sent. A failure is
   * logged and answers nothing, so the choice goes on to the defaults and the picker.
   */
  const inferProject = (
    install: SealedSlackInstall,
    userId: string,
    candidates: ReadonlyArray<StartableProject>,
    parsed: ParsedMention,
    context: ThreadContext,
  ) =>
    Effect.gen(function* () {
      if (candidates.length === 0) return NO_THREAD_PROJECT;
      const over = inferenceCeiling.take(install.organizationId, options.inferencesPerHour, now());
      if (over !== null) {
        yield* Effect.logWarning(
          "slack runner: over the organization's thread inferences per hour, skipped",
        ).pipe(Effect.annotateLogs({ organizationId: install.organizationId }));
        return NO_THREAD_PROJECT;
      }
      const shown = candidates
        .toSorted((a, b) => a.name.localeCompare(b.name))
        .slice(0, THREAD_PROJECT_CANDIDATE_LIMIT);
      const described = yield* Effect.forEach(
        shown,
        (project) =>
          storeReads
            .listTopLevel(
              project.repository.storePath,
              project.repository.defaultBranch,
              THREAD_PROJECT_ENTRY_LIMIT,
            )
            .pipe(
              Effect.map((listing) => listing.files),
              Effect.catch(() => Effect.succeed([])),
              Effect.map((topLevel) => ({
                id: project.id,
                name: project.name,
                originUrl: project.originUrl,
                defaultBranch: project.repository.defaultBranch,
                topLevel,
              })),
            ),
        { concurrency: 4 },
      );
      const { harness, model, effort, branch } = parsed.options;
      return yield* reader
        .read({
          request: parsed.prompt,
          thread: context.messages.map((message) => ({
            author: message.author,
            text: message.text,
          })),
          candidates: described,
          settled: {
            // A model the request named belongs to the harness the session runs.
            harness: harness?.value ?? (model === null ? null : install.settings.defaultHarness),
            model: model !== null,
            effort: effort !== null,
            branch: branch !== null,
          },
          harnesses: Object.fromEntries(
            DEFAULT_MENTION_VOCABULARY.harnesses.map((name) => [
              name,
              DEFAULT_MENTION_VOCABULARY.models[name] ?? [],
            ]),
          ),
        })
        .pipe(
          asSealantUser(userId),
          Effect.catch((error) =>
            Effect.logWarning("slack runner: thread inference failed").pipe(
              Effect.annotateLogs({
                organizationId: install.organizationId,
                cause: error.message,
              }),
              Effect.as(NO_THREAD_PROJECT),
            ),
          ),
        );
    });

  /**
   * Record a request's intent on its turn while the turn runs, so automatic landing reads it
   * rather than asking inference again. `turn` is the turn when the caller has it; otherwise the
   * session's newest, which a launch just submitted. A turn already read or decided is left as
   * it is.
   */
  const recordIntent = (
    sessionId: SessionId,
    reading: RequestIntentReading | null,
    turn: AgentTurn | null = null,
  ) =>
    Effect.gen(function* () {
      if (reading === null) return;
      const target =
        turn ??
        (yield* conversationTurns.listTurns(sessionId).pipe(Effect.orDie)).reduce<AgentTurn | null>(
          (newest, candidate) =>
            newest === null || candidate.ordinal > newest.ordinal ? candidate : newest,
          null,
        );
      if (target === null || target.intentSource !== null || target.landing !== null) return;
      yield* conversationTurns
        .setTurnIntent(target.id, reading)
        .pipe(Effect.catchTag("AgentTurnNotFoundError", () => Effect.void));
    });

  /**
   * Why "Switch project" is no longer offered for a session, or null while it is: only until
   * its first turn completes, and not once it is stopped.
   */
  const switchRefusal = (thread: SlackThreadSession) =>
    Effect.gen(function* () {
      if (isStoppedState(thread.reportedState)) return "the session is stopped";
      const turns = yield* conversationTurns.listTurns(thread.sessionId).pipe(Effect.orDie);
      return switchOffered(thread.reportedState ?? "starting", turns)
        ? null
        : "the session's first turn has completed";
    });

  /**
   * "Switch project" on a status message: the requester gets a picker of the other projects
   * they can start in here. The pick stops the session and restarts the request (`onInteraction`).
   */
  const offerSwitch = Effect.fnUntraced(function* (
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
    const request = requestOf(thread, slackUserId);
    if (thread.slackUserId !== slackUserId) return yield* whisper(token, request, onlySwitcher);
    const refusal = yield* switchRefusal(thread);
    if (refusal !== null) return yield* whisper(token, request, notSwitched(refusal));
    const link = yield* links.bySlackUser(install.teamId, slackUserId);
    if (link === null) return;
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null) return;
    const others = (yield* candidatesFor(memberOf(install, link.userId), channel)).filter(
      (project) => project.id !== session.projectId,
    );
    yield* whisper(
      token,
      request,
      projectPicker({
        requestKey: pickerRequestKey(request, sessionId),
        reason: "switch",
        likeliest: pickable(others),
        all: pickable(others),
      }),
    );
  });

  /**
   * The session a switch replaces, when the requester may still switch it: the same thread and
   * request, before its first turn completes, and through the same steering check as the web
   * app. Null, after saying why, when not. Nothing is stopped here: the session keeps running
   * until its replacement has been created (`stopSwitched`).
   */
  const switchable = Effect.fnUntraced(function* (
    install: SealedSlackInstall,
    token: string,
    mention: SlackMention,
    userId: string,
    sessionId: SessionId,
  ) {
    const thread = yield* threads.forSession(sessionId);
    if (
      thread === null ||
      thread.teamId !== install.teamId ||
      thread.channelId !== mention.channelId ||
      thread.requestTs !== mention.messageTs ||
      thread.slackUserId !== mention.slackUserId
    ) {
      yield* whisper(token, mention, requestGone);
      return null;
    }
    const refusal = yield* switchRefusal(thread);
    if (refusal !== null) {
      yield* whisper(token, mention, notSwitched(refusal));
      return null;
    }
    const session = yield* sessions
      .byId(sessionId)
      .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
    if (session === null) {
      yield* whisper(token, mention, requestGone);
      return null;
    }
    const allowed = yield* steering
      .authorizeUser(session, memberOf(install, userId))
      .pipe(Effect.result);
    if (allowed._tag === "Failure") {
      yield* whisper(
        token,
        mention,
        notSwitched(
          allowed.failure._tag === "NotFound"
            ? "the session is not available to you"
            : allowed.failure.message,
        ),
      );
      return null;
    }
    return { thread, session } satisfies SwitchedSession;
  });

  /**
   * Stop the session a switch replaced, once its replacement exists, as the requester. The stop
   * is recorded as a control event only when the engine stopped it; when it could not, the
   * requester is told, and the thread is left as it reads. The reporter shows it stopped.
   */
  const stopSwitched = Effect.fn("SlackRunner.stopSwitched")(function* (
    token: string,
    mention: SlackMention,
    userId: string,
    { thread, session }: SwitchedSession,
  ) {
    const stoppedByEngine = yield* launchActions
      .stopSession(session.id, { kind: "person", userId })
      .pipe(exitUnlessInterrupted);
    if (stoppedByEngine._tag === "Failure") {
      yield* Effect.logWarning("slack runner: the switched session was not stopped").pipe(
        Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(stoppedByEngine.cause) }),
      );
      return yield* whisper(token, mention, earlierNotStopped);
    }
    yield* controls.record({
      sessionId: session.id,
      actorUserId: userId,
      kind: "stop",
      refId: null,
    });
    const shown = (yield* threads.forSession(session.id)) ?? thread;
    // The request is the replacement's now (ownsRequestReaction), so only this removes it.
    yield* react(token, mention, null, reactionFor(shown.reportedState ?? "starting"));
    yield* reports.request({ _tag: "Session", id: session.id });
  });

  return {
    readThread,
    attachImages,
    credentialProblem,
    candidatesFor,
    inferProject,
    recordIntent,
    switchRefusal,
    offerSwitch,
    switchable,
    stopSwitched,
  };
};
