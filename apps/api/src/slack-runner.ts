import {
  ConversationTurnsRepo,
  ConversationRequestsRepo,
  AuditEventsRepo,
  SessionControlEventsRepo,
  SessionProcessesRepo,
  SessionsRepo,
  SlackDefaultsRepo,
  SlackEventClaimsRepo,
  SlackInstallsRepo,
  SlackLinksRepo,
  SlackThreadsRepo,
  type SealedSlackInstall,
  WorktreesRepo,
  ProjectRepositories,
} from "@mend/db";
import { ProjectId, SessionId, type OrganizationId } from "@mend/domain";
import { type SlackLinkedMentionJob } from "@mend/domain/workbench";
import { ThreadProjectReader } from "@mend/inference";
import { SlackReports } from "@mend/jobs";
import { makeWindowLimiter } from "@mend/network";
import { SealantClients, withInteractiveSealant } from "@mend/sealant";
import { ResourceStatusReads, ConversationActions, LaunchActions } from "@mend/sessions";
import {
  DEFAULT_MENTION_VOCABULARY,
  helpMessage,
  linkPrompt,
  linkUrl,
  outsiderMessage,
  parseMention,
  requestKeyOfPicker,
  setsChannelDefault,
  SLACK_ACTIONS,
  threadOfChannelSettings,
} from "@mend/slack";
import { SlackApi } from "@mend/slack/client";
import type { SlackEnvelope } from "@mend/slack/socket";
import { SecretCipher, StoreReads, type StoreServices } from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Clock, Config, Effect, FiberSet, Layer, Option, type Fiber, type Scope } from "effect";
import * as Context from "effect/Context";

import { ProjectAccess } from "./access.ts";
import { OwnerLanding } from "./owner-landing.ts";
import { SessionStart } from "./session-start.ts";
import { SessionSteering } from "./session-steering.ts";
import { makeSlackRunnerChannels } from "./slack-runner-channels.ts";
import type { SlackRunnerContext } from "./slack-runner-context.ts";
import { makeSlackRunnerFollowUps } from "./slack-runner-follow-ups.ts";
import { makeSlackRunnerStarts } from "./slack-runner-starts.ts";
import { makeSlackRunnerTalk } from "./slack-runner-talk.ts";
import { makeSlackRunnerThreads } from "./slack-runner-threads.ts";
import {
  SLACK_EVENTS_PER_MINUTE,
  SLACK_INFERENCES_PER_HOUR,
  SLACK_LINKED_REQUEST_MAX_AGE_MS,
  type SlackMention,
  type SlackRunnerOptions,
  decodeBlockActions,
  decodeEventCallback,
  mentionOf,
  notLinkedYet,
  onlyRequester,
  parsePickerRequestKey,
  pickNotLinked,
  requestGone,
} from "./slack-runner-words.ts";

// ─── The service ────────────────────────────────────────────────────────────

/** What building SlackRunner needs: `makeSlackRunner` and `SlackRunner.layer` share it. */
type SlackRunnerRequirements =
  | AuditEventsRepo
  | OwnerLanding
  | ProjectAccess
  | ProjectRepositories
  | SealantClients
  | SecretCipher
  | SessionControlEventsRepo
  | ConversationActions
  | LaunchActions
  | ResourceStatusReads
  | SessionStart
  | SessionSteering
  | SlackApi
  | SlackDefaultsRepo
  | SlackEventClaimsRepo
  | SlackInstallsRepo
  | SlackLinksRepo
  | SlackReports
  | SlackThreadsRepo
  | StoreServices
  | ThreadProjectReader
  | WorktreesRepo
  | SessionsRepo
  | ConversationRequestsRepo
  | ConversationTurnsRepo
  | SessionProcessesRepo;

export class SlackRunner extends Context.Service<
  SlackRunner,
  {
    /**
     * Acknowledge the envelope, count it against its install's ceiling, and hand the work to a
     * fiber of its own; returns once acknowledged. Above the ceiling the envelope is dropped.
     */
    readonly receive: (
      organizationId: OrganizationId,
      envelope: SlackEnvelope,
    ) => Effect.Effect<Fiber.Fiber<void> | null>;
    /** The mention a person made before they linked, run now that they have. */
    readonly runLinked: (job: SlackLinkedMentionJob) => Effect.Effect<void>;
    /** Until every envelope handed off so far is done: for tests and shutdown. */
    readonly idle: Effect.Effect<void>;
  }
>()("@mend/api-server/SlackRunner") {
  static readonly layer: Layer.Layer<SlackRunner, Config.ConfigError, SlackRunnerRequirements> =
    Layer.effect(
      SlackRunner,
      Effect.gen(function* () {
        return yield* makeSlackRunner(yield* runnerOptions);
      }),
    );
}

export const makeSlackRunner = (
  options: SlackRunnerOptions,
): Effect.Effect<SlackRunner["Service"], never, SlackRunnerRequirements | Scope.Scope> =>
  Effect.gen(function* () {
    const resourceStatus = yield* ResourceStatusReads;
    const installs = yield* SlackInstallsRepo;
    const links = yield* SlackLinksRepo;
    const defaults = yield* SlackDefaultsRepo;
    const threads = yield* SlackThreadsRepo;
    const claims = yield* SlackEventClaimsRepo;
    const sessions = yield* SessionsRepo;
    const worktrees = yield* WorktreesRepo;
    const audit = yield* AuditEventsRepo;
    const cipher = yield* SecretCipher;
    const slack = yield* SlackApi;
    const access = yield* ProjectAccess;
    const projectRepositories = yield* ProjectRepositories;
    const start = yield* SessionStart;
    const sealant = yield* SealantClients;
    const reader = yield* ThreadProjectReader;
    const storeReads = yield* StoreReads;
    const conversationActions = yield* ConversationActions;
    const launchActions = yield* LaunchActions;
    const engineConversationActions = yield* ConversationActions;
    const steering = yield* SessionSteering;
    const conversationTurns = yield* ConversationTurnsRepo;
    const conversationRequests = yield* ConversationRequestsRepo;
    const controls = yield* SessionControlEventsRepo;
    const processes = yield* SessionProcessesRepo;
    const ownerLanding = yield* OwnerLanding;
    const reports = yield* SlackReports;
    const clock = yield* Clock.Clock;
    const now = options.now ?? (() => clock.currentTimeMillisUnsafe());
    const ceiling = makeWindowLimiter();
    const inferenceCeiling = makeWindowLimiter(60 * 60_000);
    const work = yield* FiberSet.make<void>();

    const ctx: SlackRunnerContext = {
      resourceStatus,
      installs,
      links,
      defaults,
      threads,
      claims,
      sessions,
      worktrees,
      audit,
      cipher,
      slack,
      access,
      projectRepositories,
      start,
      sealant,
      reader,
      storeReads,
      conversationActions,
      launchActions,
      engineConversationActions,
      steering,
      conversationTurns,
      conversationRequests,
      controls,
      processes,
      ownerLanding,
      reports,
      clock,
      now,
      ceiling,
      inferenceCeiling,
      work,
      options,
    };
    const step0 = makeSlackRunnerTalk(ctx);
    const step1 = makeSlackRunnerThreads(ctx, { ...step0 });
    const step2 = makeSlackRunnerStarts(ctx, { ...step0, ...step1 });
    const step3 = makeSlackRunnerFollowUps(ctx, { ...step0, ...step1, ...step2 });
    const step4 = makeSlackRunnerChannels(ctx, { ...step0, ...step1, ...step2, ...step3 });
    const {
      botTokenOf,
      whisper,
      reportingFailure,
      offerSwitch,
      switchable,
      startFor,
      followUp,
      landFromThread,
      channelSettings,
      changeChannelDefault,
      listSessions,
    } = { ...step0, ...step1, ...step2, ...step3, ...step4 };

    /**
     * A mention, read from the top: an outsider is refused, `help` is answered for anyone, an
     * unlinked person gets a link, and a linked one gets `settings`, `list`, a follow-up to the
     * thread's latest session, or a new session (`new`, or a thread without one). `linkedUserId`
     * is set when the mention waited for a link, and it must still be that person's link.
     */
    const runMention = Effect.fn("SlackRunner.runMention")(function* (
      install: SealedSlackInstall,
      mention: SlackMention,
      linkedUserId: string | null,
    ) {
      const token = yield* botTokenOf(install);
      if (token === null) return;
      if (mention.userTeamId !== null && mention.userTeamId !== install.teamId) {
        return yield* whisper(token, mention, outsiderMessage(install.teamName));
      }
      const { command } = parseMention(mention.text, install.botUserId);
      if (command === "help") {
        const bot = yield* slack.usersInfo(token, install.botUserId).pipe(Effect.option);
        return yield* whisper(
          token,
          mention,
          helpMessage({
            botName: Option.isSome(bot) ? bot.value.name : "mend",
            harnesses: DEFAULT_MENTION_VOCABULARY.harnesses,
          }),
        );
      }
      const link = yield* links.bySlackUser(install.teamId, mention.slackUserId);
      if (linkedUserId !== null && link?.userId !== linkedUserId) return;
      if (link === null) {
        const { code } = yield* links.mintCode({
          teamId: install.teamId,
          slackUserId: mention.slackUserId,
          request: {
            channelId: mention.channelId,
            messageTs: mention.messageTs,
            threadTs: mention.threadTs,
            text: mention.text,
            ...(mention.external === null ? {} : { external: mention.external }),
            ...(mention.files.length === 0 ? {} : { files: mention.files }),
          },
        });
        return yield* whisper(token, mention, linkPrompt(linkUrl(install.webOrigin, code)));
      }
      if (command === "settings") {
        return yield* channelSettings(install, token, mention, link.userId);
      }
      if (command === "list") return yield* listSessions(install, token, mention, link.userId);
      // `new` starts another session in the thread; anything else follows up its latest one.
      const latest =
        command === "new" || mention.threadTs === null
          ? null
          : yield* threads.latestInThread({
              teamId: install.teamId,
              channelId: mention.channelId,
              threadTs: mention.threadTs,
            });
      if (latest !== null) {
        return yield* followUp(install, token, mention, link.userId, latest);
      }
      yield* startFor(install, token, mention, link.userId, null);
    });

    /** Past the claim, or the redeemed link code, a failure is the thread's to hear about. */
    const runClaimed = (
      install: SealedSlackInstall,
      mention: SlackMention,
      linkedUserId: string | null,
    ) => runMention(install, mention, linkedUserId).pipe(reportingFailure(install, mention));

    const onEvent = Effect.fnUntraced(function* (install: SealedSlackInstall, body: unknown) {
      const callback = decodeEventCallback(body);
      if (Option.isNone(callback) || callback.value.team_id !== install.teamId) return;
      const claimed = yield* claims.claim({
        eventId: callback.value.event_id,
        teamId: install.teamId,
      });
      if (!claimed) return;
      const mention = mentionOf(
        install,
        callback.value.event,
        callback.value.is_ext_shared_channel ?? null,
      );
      if (mention === null) return;
      // A message can arrive as two events (a mention and a direct message); one of them acts.
      const first = yield* claims.claim({
        eventId: `message:${install.teamId}:${mention.channelId}:${mention.messageTs}`,
        teamId: install.teamId,
      });
      if (!first) return;
      yield* runClaimed(install, mention, null);
    });

    const onInteraction = Effect.fnUntraced(function* (install: SealedSlackInstall, body: unknown) {
      const decoded = decodeBlockActions(body);
      if (Option.isNone(decoded) || decoded.value.team.id !== install.teamId) return;
      const payload = decoded.value;
      const [action] = payload.actions;
      // "Open in Mend", "Review in Mend" and "Link your Mend account" are links: the
      // acknowledgement is all.
      if (action === undefined) return;
      const channel = payload.channel?.id ?? payload.container?.channel_id;
      if (action.action_id === SLACK_ACTIONS.landChange) {
        if (action.value === undefined || channel === undefined) return;
        // One landing per press, however many times Slack delivers it.
        if (action.action_ts !== undefined) {
          const first = yield* claims.claim({
            eventId: `land:${install.teamId}:${action.value}:${action.action_ts}`,
            teamId: install.teamId,
          });
          if (!first) return;
        }
        const token = yield* botTokenOf(install);
        if (token === null) return;
        return yield* landFromThread(
          install,
          token,
          channel,
          payload.user.id,
          SessionId.make(action.value),
        );
      }
      if (action.action_id === SLACK_ACTIONS.switchProject) {
        if (action.value === undefined || channel === undefined) return;
        const token = yield* botTokenOf(install);
        if (token === null) return;
        return yield* offerSwitch(
          install,
          token,
          channel,
          payload.user.id,
          SessionId.make(action.value),
        );
      }
      if (
        setsChannelDefault(action.action_id) ||
        action.action_id === SLACK_ACTIONS.clearChannelDefault
      ) {
        const threadTs = threadOfChannelSettings(action.block_id ?? "");
        if (channel === undefined || threadTs === null) return;
        const clearing = action.action_id === SLACK_ACTIONS.clearChannelDefault;
        const projectId = clearing ? null : (action.value ?? action.selected_option?.value);
        if (projectId === undefined) return;
        // One change per click, however many times Slack delivers it.
        if (action.action_ts !== undefined) {
          const first = yield* claims.claim({
            eventId: `settings:${install.teamId}:${channel}:${action.action_ts}`,
            teamId: install.teamId,
          });
          if (!first) return;
        }
        const token = yield* botTokenOf(install);
        if (token === null) return;
        const at: SlackMention = {
          teamId: install.teamId,
          channelId: channel,
          messageTs: threadTs,
          threadTs: null,
          text: "",
          slackUserId: payload.user.id,
          userTeamId: null,
          external: null,
          files: [],
        };
        const link = yield* links.bySlackUser(install.teamId, payload.user.id);
        if (link === null) return yield* whisper(token, at, notLinkedYet);
        return yield* changeChannelDefault(install, token, at, link.userId, projectId);
      }
      const picking =
        action.action_id === SLACK_ACTIONS.otherProject ||
        action.action_id.startsWith(SLACK_ACTIONS.pickProject);
      if (!picking) return;
      const key = parsePickerRequestKey(requestKeyOfPicker(action.block_id ?? "") ?? "");
      const projectId = action.value ?? action.selected_option?.value;
      if (key === null || projectId === undefined || channel === undefined) return;
      const token = yield* botTokenOf(install);
      if (token === null) return;
      const clicker: SlackMention = {
        teamId: install.teamId,
        channelId: channel,
        messageTs: key.messageTs,
        threadTs: key.parentTs === key.messageTs ? null : key.parentTs,
        text: "",
        slackUserId: payload.user.id,
        userTeamId: null,
        external: key.external,
        files: [],
      };
      const request = yield* slack
        .conversationsReplies(token, { channel, ts: key.parentTs, latest: key.messageTs })
        .pipe(
          Effect.map((messages) => messages.find((message) => message.ts === key.messageTs)),
          Effect.catch(() => Effect.succeed(undefined)),
        );
      if (request === undefined || request.userId === null) {
        return yield* whisper(token, clicker, requestGone);
      }
      if (request.userId !== payload.user.id) return yield* whisper(token, clicker, onlyRequester);
      // The link before the claim: a click from someone unlinked since leaves the pick open.
      const link = yield* links.bySlackUser(install.teamId, payload.user.id);
      if (link === null) return yield* whisper(token, clicker, pickNotLinked);
      // One pick per request, and one switch per session, however many clicks or workers.
      const first = yield* claims.claim({
        eventId:
          key.switchFrom === null
            ? `pick:${install.teamId}:${channel}:${key.messageTs}`
            : `switch:${install.teamId}:${key.switchFrom}`,
        teamId: install.teamId,
      });
      if (!first) return;
      const mention = {
        ...clicker,
        text: request.text,
        userTeamId: request.teamId,
        files: request.files,
      };
      yield* Effect.gen(function* () {
        // A switch checks the session it replaces first; it is stopped only once the new one
        // exists, so a refusal on the way leaves the requester with the session they had.
        const replacing =
          key.switchFrom === null
            ? null
            : yield* switchable(install, token, mention, link.userId, key.switchFrom);
        if (key.switchFrom !== null && replacing === null) return;
        yield* startFor(install, token, mention, link.userId, ProjectId.make(projectId), replacing);
      }).pipe(reportingFailure(install, mention));
    });

    const handle = (organizationId: OrganizationId, envelope: SlackEnvelope) =>
      Effect.gen(function* () {
        const install = yield* installs.byOrganization(organizationId);
        if (install === null) return;
        if (envelope.type === "events_api") return yield* onEvent(install, envelope.body);
        if (envelope.type === "interactive") return yield* onInteraction(install, envelope.body);
      }).pipe(
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("slack runner: envelope handling failed").pipe(
            Effect.annotateLogs({
              organizationId,
              envelopeId: envelope.envelopeId,
              cause: String(cause),
            }),
          ),
        ),
      );

    const receive = Effect.fnUntraced(function* (
      organizationId: OrganizationId,
      envelope: SlackEnvelope,
    ) {
      // Before anything else: an envelope Slack does not hear back about is delivered again.
      yield* envelope.ack;
      const wait = ceiling.take(organizationId, options.eventsPerMinute, now());
      if (wait !== null) {
        yield* Effect.logWarning(
          "slack runner: over the install's events per minute, dropped",
        ).pipe(Effect.annotateLogs({ organizationId, envelopeId: envelope.envelopeId }));
        return null;
      }
      return yield* FiberSet.run(
        work,
        handle(organizationId, envelope).pipe(withInteractiveSealant),
      );
    });

    const runLinked = Effect.fn("SlackRunner.runLinked")(function* (job: SlackLinkedMentionJob) {
      const age = now() - Date.parse(job.linkedAt);
      if (!(age <= options.linkedRequestMaxAgeMs)) {
        return yield* Effect.logInfo("slack runner: linked request is stale, left alone").pipe(
          Effect.annotateLogs({ teamId: job.teamId, messageTs: job.request.messageTs }),
        );
      }
      const install = yield* installs.byTeam(job.teamId);
      if (install === null || install.organizationId !== job.organizationId) return;
      yield* runClaimed(
        install,
        {
          teamId: job.teamId,
          channelId: job.request.channelId,
          messageTs: job.request.messageTs,
          threadTs: job.request.threadTs,
          text: job.request.text,
          slackUserId: job.slackUserId,
          // The outsider check ran before the code was minted.
          userTeamId: null,
          external: job.request.external ?? null,
          files: job.request.files ?? [],
        },
        job.userId,
      );
    });

    return {
      receive,
      runLinked: (job: SlackLinkedMentionJob) => runLinked(job).pipe(withInteractiveSealant),
      idle: FiberSet.awaitEmpty(work),
    };
  });

const runnerOptions = Config.all({
  eventsPerMinute: Config.Int("MEND_SLACK_EVENTS_PER_MINUTE").pipe(
    Config.withDefault(SLACK_EVENTS_PER_MINUTE),
  ),
  linkedRequestMaxAgeMs: Config.succeed(SLACK_LINKED_REQUEST_MAX_AGE_MS),
  inferencesPerHour: Config.Int("MEND_SLACK_INFERENCES_PER_HOUR").pipe(
    Config.withDefault(SLACK_INFERENCES_PER_HOUR),
  ),
});
