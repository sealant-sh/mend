import { type SealedSlackInstall } from "@mend/db";
import { ProjectId } from "@mend/domain";
import {
  channelDefaultChanged,
  channelSettingsMessage,
  isDirectMessage,
  LISTED_SESSIONS,
  sessionListMessage,
  sessionUrl,
} from "@mend/slack";
import { Effect } from "effect";

import type { SlackRunnerContext } from "./slack-runner-context.ts";
import type { makeSlackRunnerFollowUps } from "./slack-runner-follow-ups.ts";
import type { makeSlackRunnerStarts } from "./slack-runner-starts.ts";
import type { makeSlackRunnerTalk } from "./slack-runner-talk.ts";
import type { makeSlackRunnerThreads } from "./slack-runner-threads.ts";
import {
  type SlackMention,
  memberOf,
  notSettable,
  pickable,
  replyThreadOf,
  settingsElsewhere,
  slackStateOf,
} from "./slack-runner-words.ts";

/** A channel's settings and the sessions a person asks the runner to list. */
export const makeSlackRunnerChannels = (
  ctx: SlackRunnerContext,
  prior: ReturnType<typeof makeSlackRunnerTalk> &
    ReturnType<typeof makeSlackRunnerThreads> &
    ReturnType<typeof makeSlackRunnerStarts> &
    ReturnType<typeof makeSlackRunnerFollowUps>,
) => {
  const { links, defaults, threads, audit, access } = ctx;
  const { whisper, candidatesFor } = prior;
  /** Who set a channel default, as the settings reply names them. */
  const setByWords = (install: SealedSlackInstall, setByUserId: string, viewerId: string) =>
    setByUserId === viewerId
      ? Effect.succeed("you")
      : links.listForUser(setByUserId).pipe(
          Effect.map((linked) => {
            const here = linked.find((link) => link.teamId === install.teamId);
            return here === undefined ? "a member" : `<@${here.slackUserId}>`;
          }),
        );

  /**
   * `@mend settings` (docs/adr/0006-slack.md, "Commands"): the channel's default project, with
   * buttons to set or clear it. The choices are the shared projects the member can see.
   */
  const channelSettings = Effect.fnUntraced(function* (
    install: SealedSlackInstall,
    token: string,
    mention: SlackMention,
    userId: string,
  ) {
    if (isDirectMessage(mention.channelId)) {
      return yield* whisper(token, mention, settingsElsewhere(install.webOrigin));
    }
    const candidates = (yield* candidatesFor(
      memberOf(install, userId),
      mention.channelId,
    )).toSorted((a, b) => a.name.localeCompare(b.name));
    const current = yield* defaults.channelDefault(install.teamId, mention.channelId);
    yield* whisper(
      token,
      mention,
      channelSettingsMessage({
        threadTs: replyThreadOf(mention),
        current:
          current === null
            ? null
            : {
                project:
                  candidates.find((project) => project.id === current.projectId)?.name ?? null,
                setBy: yield* setByWords(install, current.setByUserId, userId),
                setOn: current.updatedAt.toISOString().slice(0, 10),
              },
        projects: pickable(candidates),
      }),
    );
  });

  /**
   * A click on the settings reply: set the channel default to a shared project the member can
   * see, or clear it, and write it to the organization's audit log.
   */
  const changeChannelDefault = Effect.fnUntraced(function* (
    install: SealedSlackInstall,
    token: string,
    at: SlackMention,
    userId: string,
    projectId: string | null,
  ) {
    if (isDirectMessage(at.channelId)) return;
    const previous = yield* defaults.channelDefault(install.teamId, at.channelId);
    const nameOf = (id: ProjectId) =>
      access.projectAs(memberOf(install, userId), id).pipe(
        Effect.map((project) => project.name),
        Effect.catchTag("NotFound", () => Effect.succeed(null)),
      );
    const facts = {
      teamId: install.teamId,
      channelId: at.channelId,
      slackUserId: at.slackUserId,
    };
    if (projectId === null) {
      const cleared = yield* defaults.clearChannelDefault(install.teamId, at.channelId);
      if (cleared && previous !== null) {
        yield* audit.record({
          organizationId: install.organizationId,
          actorUserId: userId,
          action: "slack.channel_default_cleared",
          subjectType: "project",
          subjectId: previous.projectId,
          data: { ...facts, projectName: yield* nameOf(previous.projectId) },
        });
      }
      return yield* whisper(token, at, channelDefaultChanged(null));
    }
    const project = (yield* candidatesFor(memberOf(install, userId), at.channelId)).find(
      (candidate) => candidate.id === projectId,
    );
    if (project === undefined) return yield* whisper(token, at, notSettable);
    yield* defaults.setChannelDefault({
      teamId: install.teamId,
      channelId: at.channelId,
      projectId: project.id,
      setByUserId: userId,
    });
    yield* audit.record({
      organizationId: install.organizationId,
      actorUserId: userId,
      action: "slack.channel_default_set",
      subjectType: "project",
      subjectId: project.id,
      data: {
        ...facts,
        projectName: project.name,
        previousProjectId: previous?.projectId ?? null,
      },
    });
    yield* whisper(token, at, channelDefaultChanged(project.name));
  });

  /**
   * `@mend list` (docs/adr/0006-slack.md, "Commands"): the person's sessions started from
   * Slack in this workspace, newest first, with their state and links. Only they see it; a
   * session whose project they can no longer see is left out.
   */
  const listSessions = Effect.fnUntraced(function* (
    install: SealedSlackInstall,
    token: string,
    mention: SlackMention,
    userId: string,
  ) {
    const rows = yield* threads.listForOwner({
      teamId: install.teamId,
      ownerUserId: userId,
      limit: LISTED_SESSIONS + 1,
    });
    const visible = new Map(
      (yield* access.visibleProjectsOf(memberOf(install, userId))).map((project) => [
        project.id,
        project,
      ]),
    );
    yield* whisper(
      token,
      mention,
      sessionListMessage({
        sessions: rows.slice(0, LISTED_SESSIONS).flatMap((row) => {
          const project = visible.get(row.projectId);
          return project === undefined
            ? []
            : [
                {
                  project: project.name,
                  label: row.label,
                  branch: row.branch,
                  state: row.reportedState ?? slackStateOf(row),
                  channelId: row.channelId,
                  url: sessionUrl(install.webOrigin, row.sessionId),
                },
              ];
        }),
        more: rows.length > LISTED_SESSIONS,
      }),
    );
  });

  return { setByWords, channelSettings, changeChannelDefault, listSessions };
};
