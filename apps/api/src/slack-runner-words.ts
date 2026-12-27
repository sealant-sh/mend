import {
  type BudgetExceeded,
  type HarnessLayoutRefused,
  type NotFound,
  type SessionAgentLive,
  type SessionMovedOn,
  type StoreFailure,
  type RemovalInProgress,
} from "@mend/api-contracts";
import { type SealedSlackInstall, type SlackThreadSession } from "@mend/db";
import { ProjectId, SessionId, type OrganizationId } from "@mend/domain";
import {
  isLiveProcess,
  type ProjectRepository,
  type RequestIntent,
  type RequestIntentReading,
  type Session,
  type SessionProcess,
  type SlackProjectSource,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { PASTED_IMAGE_TYPES } from "@mend/sessions";
import {
  escapeSlack,
  projectsLinkedIn,
  projectsNamedBy,
  settingsUrl,
  slackToPlain,
  NO_PREVIEWS,
  statusKey,
  userMentionPattern,
  type SlackMessage,
  type SlackSessionState,
  type SlackThreadFile,
  type ThreadImageLimits,
} from "@mend/slack";
import { type SlackApiError } from "@mend/slack/client";
import { Effect, Schema } from "effect";

import { type Actor } from "./access.ts";

/**
 * The Slack runner (docs/adr/0006-slack.md): what the worker does with each envelope a Slack
 * socket delivers. It acknowledges first, counts the envelope against its install's ceiling,
 * claims the event once in Postgres, and only then acts. A mention from a linked person starts a
 * session as that person, through `SessionStart`, the same path the web app takes. The sockets
 * themselves are opened by `slack-worker.ts`.
 *
 * A claimed event is done even if the work fails: the failure is posted in the thread, and the
 * event is never replayed.
 */

// ─── The mention, as the runner reads it ────────────────────────────────────

export const memberOf = (install: SealedSlackInstall, userId: string): Actor => ({
  userId,
  organizationId: install.organizationId,
});

/** A mention, from a Slack event, a picked project, or a link that waited for it. */
export interface SlackMention {
  readonly teamId: string;
  readonly channelId: string;
  /** The mention itself: the message Mend reacts to. */
  readonly messageTs: string;
  /** The thread it sits in; null when the mention is the thread's first message. */
  readonly threadTs: string | null;
  /** Slack markup, as it arrived. */
  readonly text: string;
  readonly slackUserId: string;
  /** The author's own Slack workspace, when Slack names it; another one is Slack Connect. */
  readonly userTeamId: string | null;
  /**
   * Whether the channel is a Slack Connect channel, as the event said; null when nothing said.
   * The thread reporter shows an external channel only status and links, unless the owner opened
   * it, and treats null as external.
   */
  readonly external: boolean | null;
  /**
   * The files on the mention itself, as the event carried them: screenshots the request is about.
   * Empty when nothing said, such as for a click.
   */
  readonly files: ReadonlyArray<SlackThreadFile>;
}

/** Where Mend answers a mention: its thread, or the thread the mention starts. */
export const replyThreadOf = (mention: SlackMention): string =>
  mention.threadTs ?? mention.messageTs;

/** The mention's words with Mend's own mention taken out, as plain text: an answer. */
export const wordsOf = (botUserId: string, mention: SlackMention): string =>
  slackToPlain(mention.text.replace(userMentionPattern(botUserId), " ")).trim();

/** The request a session answers, as a mention the requester made: for its thread's replies. */
export const requestOf = (thread: SlackThreadSession, slackUserId: string): SlackMention => ({
  teamId: thread.teamId,
  channelId: thread.channelId,
  messageTs: thread.requestTs,
  threadTs: thread.threadTs === thread.requestTs ? null : thread.threadTs,
  text: "",
  slackUserId,
  userTeamId: null,
  external: thread.external,
  files: [],
});

export const EventCallback = Schema.Struct({
  team_id: Schema.String,
  event_id: Schema.String,
  is_ext_shared_channel: Schema.optional(Schema.Boolean),
  event: Schema.Struct({
    type: Schema.String,
    user: Schema.optional(Schema.String),
    bot_id: Schema.optional(Schema.NullOr(Schema.String)),
    subtype: Schema.optional(Schema.String),
    text: Schema.optional(Schema.String),
    ts: Schema.optional(Schema.String),
    channel: Schema.optional(Schema.String),
    channel_type: Schema.optional(Schema.String),
    thread_ts: Schema.optional(Schema.String),
    team: Schema.optional(Schema.String),
    user_team: Schema.optional(Schema.String),
    files: Schema.optional(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.optional(Schema.NullOr(Schema.String)),
          mimetype: Schema.optional(Schema.NullOr(Schema.String)),
          url_private: Schema.optional(Schema.NullOr(Schema.String)),
          size: Schema.optional(Schema.NullOr(Schema.Number)),
        }),
      ),
    ),
  }),
});
export type SlackEvent = (typeof EventCallback.Type)["event"];

export const BlockActions = Schema.Struct({
  type: Schema.Literal("block_actions"),
  team: Schema.Struct({ id: Schema.String }),
  user: Schema.Struct({ id: Schema.String }),
  channel: Schema.optional(Schema.Struct({ id: Schema.String })),
  container: Schema.optional(Schema.Struct({ channel_id: Schema.optional(Schema.String) })),
  actions: Schema.Array(
    Schema.Struct({
      action_id: Schema.String,
      action_ts: Schema.optional(Schema.String),
      block_id: Schema.optional(Schema.String),
      value: Schema.optional(Schema.String),
      selected_option: Schema.optional(Schema.Struct({ value: Schema.String })),
    }),
  ),
});

export const decodeEventCallback = Schema.decodeUnknownOption(EventCallback);
export const decodeBlockActions = Schema.decodeUnknownOption(BlockActions);

/**
 * The mention an event carries, or null for one Mend ignores: anything but a mention or a direct
 * message to the app, an edit or a join, a bot's message, Mend's own.
 */
export const mentionOf = (
  install: Pick<SealedSlackInstall, "teamId" | "botUserId">,
  event: SlackEvent,
  external: boolean | null = null,
): SlackMention | null => {
  const direct = event.type === "message" && event.channel_type === "im";
  if (event.type !== "app_mention" && !direct) return null;
  // A message with a subtype is an edit, a join, a bot's post; a shared file is still a message.
  if (event.subtype !== undefined && event.subtype !== "file_share") return null;
  if (event.bot_id !== undefined && event.bot_id !== null) return null;
  if (event.user === undefined || event.user === install.botUserId) return null;
  if (event.ts === undefined || event.channel === undefined) return null;
  return {
    teamId: install.teamId,
    channelId: event.channel,
    messageTs: event.ts,
    threadTs:
      event.thread_ts === undefined || event.thread_ts === event.ts ? null : event.thread_ts,
    text: event.text ?? "",
    slackUserId: event.user,
    userTeamId: event.user_team ?? event.team ?? null,
    external,
    files: (event.files ?? []).map((file) => ({
      id: file.id,
      name: file.name ?? null,
      mimetype: file.mimetype ?? null,
      urlPrivate: file.url_private ?? null,
      size: file.size ?? null,
    })),
  };
};

/**
 * The picker's request key: the thread's first message and the mention, so a click on any worker
 * reads the mention back from Slack instead of from memory. A trailing `/e` marks a channel that
 * is, or may be, a Slack Connect channel: a click does not say. A picker from "Switch project"
 * also names the session the pick stops, as `/s:<session id>`.
 */
export const pickerRequestKey = (
  mention: Pick<SlackMention, "threadTs" | "messageTs" | "external">,
  switchFrom: SessionId | null = null,
): string =>
  `${mention.threadTs ?? mention.messageTs}/${mention.messageTs}${mention.external === false ? "" : "/e"}${switchFrom === null ? "" : `/s:${switchFrom}`}`;

export const parsePickerRequestKey = (
  key: string,
): {
  readonly parentTs: string;
  readonly messageTs: string;
  readonly external: boolean;
  readonly switchFrom: SessionId | null;
} | null => {
  const match = /^(\d+\.\d+)\/(\d+\.\d+)(\/e)?(?:\/s:([A-Za-z0-9_-]{1,64}))?$/.exec(key);
  return match === null || match[1] === undefined || match[2] === undefined
    ? null
    : {
        parentTs: match[1],
        messageTs: match[2],
        external: match[3] !== undefined,
        switchFrom: match[4] === undefined ? null : SessionId.make(match[4]),
      };
};

// ─── Which project a mention runs in ────────────────────────────────────────

export interface Candidate {
  readonly id: ProjectId;
  readonly name: string;
  readonly originUrl: string | null;
}

/** A project a person may start in from Slack, with where its repository is. */
export interface StartableProject extends Candidate {
  readonly organizationId: OrganizationId;
  readonly repository: ProjectRepository;
}

/** What inference read from the thread: one candidate or none, and the likeliest for the picker. */
export interface InferredProject {
  readonly projectId: ProjectId | null;
  readonly likeliest: ReadonlyArray<ProjectId>;
}

export type ProjectChoice<P extends Candidate> =
  | { readonly kind: "chosen"; readonly project: P; readonly source: SlackProjectSource }
  /** The rules before inference did not answer: ask inference, then choose again with its answer. */
  | { readonly kind: "infer" }
  /** Nothing answered, or several projects did: Mend asks with buttons, and never guesses. */
  | {
      readonly kind: "ask";
      readonly reason: "none" | "several";
      readonly likeliest: ReadonlyArray<P>;
    }
  /** The request named a project, or the person picked one, that is not a candidate here. */
  | { readonly kind: "unknown"; readonly value: string; readonly picked: boolean };

export interface ProjectChoiceInput<P extends Candidate> {
  /** The projects the person may start in here: shared ones only, outside a direct message. */
  readonly candidates: ReadonlyArray<P>;
  /** A project picked from Mend's buttons. */
  readonly picked: ProjectId | null;
  /** `project=` or `in <project>`, as written. */
  readonly named: string | null;
  /** The project of the thread's most recent session. */
  readonly threadSession: ProjectId | null;
  /** The thread's text, the mention included, as plain text. */
  readonly threadText: string;
  /**
   * What inference read from the thread; null when it was not run or could not answer, and
   * `not-asked` before the runner has asked it.
   */
  readonly inferred: InferredProject | null | "not-asked";
  readonly channelDefault: ProjectId | null;
  readonly personalDefault: ProjectId | null;
}

/**
 * The project, from the first rule that answers (docs/adr/0006-slack.md, "Which project a mention
 * runs in"): the message, the thread's session, the repositories the thread links, inference over
 * the thread, the channel default, then the person's default. Every answer is a candidate.
 * Inference costs a model call, so the rules before it are tried first: until the runner has
 * asked (`inferred: "not-asked"`), reaching that step answers `infer`. When nothing answers,
 * Mend asks, with the projects inference found likeliest first.
 */
export const chooseProject = <P extends Candidate>(
  input: ProjectChoiceInput<P>,
): ProjectChoice<P> => {
  const candidate = (id: ProjectId | null): P | null =>
    id === null ? null : (input.candidates.find((project) => project.id === id) ?? null);

  if (input.picked !== null) {
    const picked = candidate(input.picked);
    return picked === null
      ? { kind: "unknown", value: input.picked, picked: true }
      : { kind: "chosen", project: picked, source: "picked" };
  }
  if (input.named !== null) {
    const named = projectsNamedBy(input.named, input.candidates);
    const [only] = named;
    if (named.length === 1 && only !== undefined) {
      return { kind: "chosen", project: only, source: "message" };
    }
    return named.length === 0
      ? { kind: "unknown", value: input.named, picked: false }
      : { kind: "ask", reason: "several", likeliest: named };
  }
  const threadSession = candidate(input.threadSession);
  if (threadSession !== null) {
    return { kind: "chosen", project: threadSession, source: "thread-session" };
  }
  const linked = projectsLinkedIn(input.threadText, input.candidates);
  const [onlyLinked] = linked;
  if (linked.length === 1 && onlyLinked !== undefined) {
    return { kind: "chosen", project: onlyLinked, source: "thread-link" };
  }
  if (linked.length > 1) return { kind: "ask", reason: "several", likeliest: linked };
  if (input.inferred === "not-asked") return { kind: "infer" };
  const inferred = candidate(input.inferred?.projectId ?? null);
  if (inferred !== null) {
    return { kind: "chosen", project: inferred, source: "thread-inference" };
  }
  const channelDefault = candidate(input.channelDefault);
  if (channelDefault !== null) {
    return { kind: "chosen", project: channelDefault, source: "channel-default" };
  }
  const personalDefault = candidate(input.personalDefault);
  if (personalDefault !== null) {
    return { kind: "chosen", project: personalDefault, source: "personal-default" };
  }
  const likeliest = (input.inferred?.likeliest ?? []).flatMap((id) => {
    const project = candidate(id);
    return project === null ? [] : [project];
  });
  return { kind: "ask", reason: "none", likeliest };
};

// ─── What Mend says ─────────────────────────────────────────────────────────

export const section = (text: string): SlackMessage => ({
  text,
  blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
});

/** A request Mend did not act on, in the refusal's own words. */
export const notStarted = (reason: string): SlackMessage =>
  section(escapeSlack(`not started · ${reason}`));

export const launchFailed = (reason: string): SlackMessage =>
  section(escapeSlack(`launch failed · ${reason}`));

export type StartRefusal =
  | NotFound
  | StoreFailure
  | BudgetExceeded
  | HarnessLayoutRefused
  | SessionMovedOn
  | SessionAgentLive
  | RemovalInProgress
  | HistoryAdmissionRefusedError;

/**
 * A refusal from `SessionStart`, as the thread reads it. A budget's words are the budget's own. A
 * store failure's message can carry git's stderr and server paths, so the thread reads `stored`,
 * what the step could not do, and the message itself goes only to the requester
 * (`refusalDetail`).
 */
export const refusalWords = (
  error: StartRefusal,
  stored = "Mend could not prepare the session",
): string => {
  switch (error._tag) {
    case "NotFound":
      return "the project is not available to you";
    case "StoreFailure":
      return stored;
    case "BudgetExceeded":
      return error.message;
    // Slack never asks for a layout; said as it is if it ever does.
    case "HarnessLayoutRefused":
      return error.message;
    // A thread's resume that raced another launch of the session (SLNT-167): the refusal's own
    // words, which carry no paths.
    case "SessionMovedOn":
    case "SessionAgentLive":
      return error.message;
    // The project or worktree is being removed, or a rollback holds the worktree: the
    // refusal's own words, which carry no paths.
    case "RemovalInProgress":
    case "HistoryAdmissionRefusedError":
      return error.message;
  }
};

/** What only the requester reads about a refusal, or null when the thread already says it all. */
export const refusalDetail = (error: StartRefusal): string | null =>
  error._tag === "StoreFailure" ? error.message : null;

/**
 * A claimed request whose handling failed unexpectedly: the event is never replayed. It may have
 * failed before or after a session started, so the line says neither.
 */
export const handlingFailed: SlackMessage = section(
  "failed · Mend could not finish handling this request · see the Mend logs",
);

/** The person who clicked a project is no longer linked; nothing was claimed for their click. */
export const pickNotLinked = section(
  "not started · this Slack account is no longer linked to Mend · mention Mend again to link it",
);

export const unknownProject = (
  choice: { readonly value: string; readonly picked: boolean },
  direct: boolean,
) =>
  `${choice.picked ? "the picked project is not one you can start in here" : `no project you can start in here is named ${choice.value}`}${direct ? "" : " · a channel offers shared projects only"}`;

/** A follow-up Mend did not deliver to the thread's session, in the reason's own words. */
export const notSent = (reason: string): SlackMessage =>
  section(escapeSlack(`not sent · ${reason}`));

/** The owner's answer to the agent's question, refused, in the reason's own words. */
export const notAnswered = (reason: string): SlackMessage =>
  section(escapeSlack(`not answered · ${reason}`));

export const notResumed = (reason: string): SlackMessage =>
  section(escapeSlack(`not resumed · ${reason}`));

/** `model=` or `effort=` on a follow-up: a running session keeps the ones it started with. */
export const modelEffortNotApplied = section(
  escapeSlack(
    "model and effort not applied · they apply when a session starts · use `@mend new …`",
  ),
);

/** Said in the thread when a follow-up cannot resume the session it follows. */
export const startingAnew = section(
  "The thread's session is no longer live and cannot be resumed. Mend starts a new session in this thread, with the thread as context.",
);

/** `settings` in a direct message, where no channel default applies. */
export const settingsElsewhere = (webOrigin: string): SlackMessage =>
  section(
    `\`settings\` sets a channel's default project: mention Mend in the channel. Your own default is in Mend under <${settingsUrl(webOrigin)}|Settings → Connected apps>.`,
  );

export const notLinkedYet = section(
  "Mend acts only for a linked Mend account. Mention Mend to get a link only you see.",
);

export const notSettable = section(
  "not set · the project is not one you can pick here · a channel offers shared projects only",
);

export const emptyRequest = section(
  "The mention has no request, and there is no thread to read. `help` lists what Mend reads.",
);

export const onlyRequester = section("Only the person who made the request picks its project.");

export const onlySwitcher = section("Only the person who made the request switches its project.");

/** "Switch project" refused, in the reason's own words. */
export const notSwitched = (reason: string): SlackMessage =>
  section(escapeSlack(`not switched · ${reason} · mention Mend again to start another session`));

/** The new session started, and the one it replaces could not be stopped. */
export const earlierNotStopped = section(
  "switched · the earlier session could not be stopped · stop it in Mend",
);

export const requestGone = section("The request is no longer in the thread.");

/** A session "Switch project" replaces, checked and still running until its replacement exists. */
export interface SwitchedSession {
  readonly thread: SlackThreadSession;
  readonly session: Session;
}

export const answerLeavesImages = section(
  escapeSlack(
    "not attached · the images · an answer to the agent's question carries text only · mention Mend again with them once it has the answer",
  ),
);

/** The session's state, as the status message words it until the reporter takes over. */
export const slackStateOf = (session: Pick<Session, "status">): SlackSessionState => {
  switch (session.status) {
    case "idle":
      // Right after launch; the reporter reads the turns and the process (slackSessionState).
      return "running";
    case "stopping":
      // Stopped, its workspace still saving; the reporter reads the agent's own end.
      return "stopped";
    default:
      return session.status;
  }
};

/**
 * What a request asked for, as its turn records it before it ends (docs/adr/0007-landing.md,
 * "Questions do not open pull requests"): `autopr=true` reads as a change and `autopr=false` as a
 * question, over anything read; otherwise what the thread reading answered in the call that
 * picked the project. Null leaves the reading to automatic landing, which asks for it itself.
 */
export const intentOfRequest = (
  autopr: boolean | null,
  read: RequestIntent | null,
): RequestIntentReading | null => {
  if (autopr !== null) return { intent: autopr ? "change" : "question", source: "option" };
  return read === null ? null : { intent: read, source: "read" };
};

/**
 * A press of "Push and open pull request" from anyone but the change's owner (the owner of the
 * worktree's first session), naming them when the thread knows their Slack account.
 */
export const ownerOnly = (ownerSlackUserId: string | null): SlackMessage =>
  section(
    ownerSlackUserId === null
      ? escapeSlack(
          "not pushed · only the change's owner lands it · it pushes with their key and speaks on GitHub as them",
        )
      : `${escapeSlack("not pushed · only the change's owner, ")}<@${escapeSlack(ownerSlackUserId)}>${escapeSlack(", lands it · it pushes with their key and speaks on GitHub as them")}`,
  );

/** Said to the owner at once: the push and the pull request take a moment. */
export const landingUnderWay: SlackMessage = section(
  "landing · pushing to origin as you · the status message shows how it ends",
);

/**
 * What a follow-up does when no protocol process of the thread's session takes turns here
 * (docs/adr/0006-slack.md, "Follow-ups in a thread", and open question 1). The engine's protocol
 * launch resumes a session whose latest agent was a protocol process of its own harness: it opens
 * the provider's session by its id and submits the prompt as the opening turn. So such a session
 * resumes with the follow-up. One with no agent to resume starts over as a new session in the
 * thread. One still launching, or whose agent is live where Slack cannot reach it (a terminal
 * after a mode switch), is left alone.
 */
export type NotLiveFollowUp = "resume" | "start-new" | "starting" | "out-of-reach";

export const followUpWhenNotLive = (
  session: Pick<Session, "status" | "harness">,
  agent: SessionProcess | null,
): NotLiveFollowUp => {
  if (session.status === "starting") return "starting";
  if (agent === null) return "start-new";
  if (isLiveProcess(agent)) return "out-of-reach";
  return agent.kind === "agent-protocol" &&
    agent.harness === session.harness &&
    agent.providerSessionId !== null
    ? "resume"
    : "start-new";
};

/** A Slack write whose failure is logged, never raised: the next step does not depend on it. */
export const quietly = <A>(what: string, effect: Effect.Effect<A, SlackApiError>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`slack runner: ${what} failed`).pipe(
        Effect.annotateLogs({ method: error.method, code: error.code }),
      ),
    ),
  );

export const pickable = (list: ReadonlyArray<Candidate>) =>
  list.map((project) => ({ id: project.id, name: project.name }));

/** The harnesses Mend checks a connected account for; others run without one. */
export const CREDENTIALED_HARNESSES: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "antigravity",
]);

export interface SlackRunnerOptions {
  /** Envelopes one install may deliver per minute, per worker process; 0 turns it off. */
  readonly eventsPerMinute: number;
  /** A linked request older than this is left alone: the thread has moved on. */
  readonly linkedRequestMaxAgeMs: number;
  /**
   * Thread inferences one organization may run per hour, per worker process; 0 turns the ceiling
   * off. Past it, the choice goes on to the defaults and the picker without inference.
   */
  readonly inferencesPerHour: number;
  readonly now?: () => number;
}

export const SLACK_EVENTS_PER_MINUTE = 120;
export const SLACK_INFERENCES_PER_HOUR = 60;
/** A link code lives ten minutes; a request waiting on it is stale a little after. */
export const SLACK_LINKED_REQUEST_MAX_AGE_MS = 15 * 60_000;
/**
 * What one turn downloads from Slack: the paste's media types, checked again from the bytes,
 * with its own 8 MiB per download and 24 MiB per turn budgets.
 */
export const SLACK_TURN_IMAGE_LIMITS: ThreadImageLimits = {
  mediaTypes: Object.keys(PASTED_IMAGE_TYPES),
  maxBytes: 8 * 1024 * 1024,
  maxImages: 10,
  maxTotalBytes: 24 * 1024 * 1024,
};

export const renderingOf = (message: SlackMessage) => {
  const key = statusKey(message);
  return { key, base: key, previews: NO_PREVIEWS, counts: null };
};
