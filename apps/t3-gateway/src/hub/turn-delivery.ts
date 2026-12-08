import type { OrchestrationMessageContext, ThreadContextRecord } from "@mend/t3-contracts";
import { logFailure } from "@mend/telemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { turnInputOf } from "../images.ts";
import { MendCommandRefused } from "../mend-client.ts";
import type { MendTurn } from "../mend-workbench.ts";
import type { MendProject } from "../mend-workbench.ts";
import { referencedContextThreads, compileMessageContext } from "../message-context.ts";
import * as Queueing from "../queue.ts";
import { readRepositorySkills } from "../repository-skills.ts";
import { worktreePathOf } from "../shell.ts";
import {
  type WorkspaceSkills,
  deliveredSkills,
  mentionsSkill,
  skillInvocationOf,
} from "../skills.ts";
import type { TurnIds, ImagePlacement, SentImage } from "../state.ts";
import { threadProjectionOf } from "../thread-projection.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptQueues } from "./kept-queues.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { PLACEMENTS_AT_ONCE } from "./limits.ts";
import { cancelOpenTurn, EMPTY_CONVERSATION, queueNow } from "./model.ts";
import type { PublishAll } from "./publish-all.ts";
import type { QueueKeeping } from "./queue-keeping.ts";
import type { Refresh } from "./refresh.ts";
import { refused, asCommandRefusal, NOT_KEPT, reasonOf } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";

/**
 * Delivering a message as a Mend turn (`POST /turns`): its context, invocation and images placed in
 * the workspace, and the turn Mend answered adopted into the thread.
 */
export const makeTurnDelivery = (
  h: HubBase &
    KeptThreads &
    KeptQueues &
    KeptChoices &
    HubState &
    ThreadSources &
    PublishAll &
    Refresh &
    QueueKeeping,
) => {
  const {
    adoptedTurns,
    conversations,
    hubScope,
    images,
    keepQueue,
    keeper,
    locked,
    mend,
    projectReadOrder,
    publishAll,
    queueOf,
    readItemsAfter,
    refreshConversation,
    rememberIds,
    requestRefresh,
    sentImages,
    sessionIdOf,
    sourceOf,
    timings,
    unrecorded,
    authState,
    threadState,
    imageState,
  } = h;
  /** The message is its Mend turn, by the id `POST /turns` answered; it keeps the client's ids. */
  const adopt = (sessionId: string, entry: Queueing.QueueEntry, answer: MendTurn) =>
    Effect.gen(function* () {
      // The exact identity still belongs to this message after Stop; its late answer is not
      // evidence that the cancelled work started again.
      const turn =
        entry.state === "cancelled"
          ? cancelOpenTurn(answer, sourceOf(sessionId)?.session.updatedAt ?? answer.createdAt)
          : answer;
      const ids: TurnIds = {
        sessionId,
        turnId: turn.id,
        runId: entry.runId,
        messageId: entry.messageId,
      };
      rememberIds(ids);
      // The ids first: until they are kept, the message stays kept as being sent (593-R2-2).
      const recorded = yield* threadState.recordTurnIds(ids, yield* Clock.currentTimeMillis).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logError("t3 gateway could not record a turn's ids", {
            cause: error.message,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!recorded && keeper !== null) {
        const waiting = unrecorded.get(sessionId) ?? [];
        waiting.push({ stored: { ...Queueing.storedEntryOf(entry), state: "sending" }, ids });
        unrecorded.set(sessionId, waiting);
      }
      Queueing.adopted(queueOf(sessionId), entry);
      const conversation = conversations.get(sessionId) ?? EMPTY_CONVERSATION;
      if (!conversation.turns.some((known) => known.id === turn.id)) {
        conversations.set(sessionId, { ...conversation, turns: [...conversation.turns, turn] });
        // Kept until a read shows it: a read from before Mend took it may still land.
        const adopted = adoptedTurns.get(sessionId) ?? new Map<string, MendTurn>();
        adopted.set(turn.id, turn);
        adoptedTurns.set(sessionId, adopted);
      }
      // Taken back while it was being sent: its own turn, by id, is interrupted.
      if (entry.takenBack) {
        yield* Effect.forkIn(
          mend.interruptTurn(entry.token, turn.id).pipe(
            Effect.catch((error) =>
              Effect.logWarning("t3 gateway could not interrupt a taken-back turn", {
                cause: error.message,
              }),
            ),
            logFailure("t3 gateway's interrupt of a taken-back turn failed", { sessionId }),
          ),
          hubScope,
        );
      }
    });
  const workspaceSkills = new Map<string, WorkspaceSkills>();
  const deliveredSkillsOf = (deviceToken: string, project: MendProject) =>
    Effect.all(
      [
        project.inheritUserSkills === false ? Effect.succeed([]) : mend.listSkills(deviceToken),
        mend.projectSkills(deviceToken, project.id),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map(([user, ofProject]) => deliveredSkills(user, ofProject)));
  const authorizeContext = (entry: {
    readonly text: string;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly token: string;
  }) =>
    Effect.gen(function* () {
      const threads = yield* referencedContextThreads(entry, authState.environmentId).pipe(
        Effect.mapError(
          (error) => new ThreadCommandRefused({ reason: error.message, authorization: false }),
        ),
      );
      for (const thread of threads) {
        const sourceId = sessionIdOf(thread.threadId);
        if (sourceOf(sourceId) === null)
          return yield* refused("The referenced thread is not visible in this environment.");
        yield* asCommandRefusal(mend.sessionDetail(entry.token, sourceId));
      }
    });
  const contextTranscriptOf = (token: string, thread: ThreadContextRecord) =>
    Effect.gen(function* () {
      const sourceId = sessionIdOf(thread.threadId);
      yield* asCommandRefusal(mend.sessionDetail(token, sourceId));
      yield* refreshConversation(sourceId);
      const items = yield* readItemsAfter(sourceId, 0);
      const source = sourceOf(sourceId);
      if (source === null)
        return yield* refused("The referenced thread is not visible in this environment.");
      const projection = threadProjectionOf(source, items);
      return {
        threadId: projection.thread.id,
        title: projection.thread.title,
        updatedAt: projection.updatedAt,
        items: projection.visibleTurnItems,
      };
    });
  const invocationOf = (
    sessionId: string,
    entry: Pick<Queueing.QueueEntry, "text" | "token" | "context">,
  ) =>
    Effect.gen(function* () {
      const text = yield* Effect.gen(function* () {
        const source = sourceOf(sessionId);
        if (source === null || !mentionsSkill(entry.text)) return entry.text;
        const harness = source.session.harness;
        if (harness !== "claude") return skillInvocationOf(harness, entry.text, new Set());
        const skills = yield* deliveredSkillsOf(entry.token, source.project).pipe(
          Effect.catch((error) =>
            Effect.logWarning("t3 gateway could not read the skills a message names", {
              cause: error.message,
            }).pipe(Effect.as([])),
          ),
        );
        const repository = yield* readRepositorySkills(
          mend,
          entry.token,
          {
            projectId: source.project.id,
            sessionId,
            worktreeId: source.session.worktreeId,
          },
          worktreePathOf(source.project, source.session),
        ).pipe(Effect.catch(() => Effect.succeed({ claude: [], codex: [] })));
        return skillInvocationOf(
          harness,
          entry.text,
          new Set([
            ...skills.map((skill) => skill.name),
            ...repository.claude
              .filter((skill) => skill.userInvocable !== false)
              .map((skill) => skill.name),
          ]),
        );
      });
      return yield* compileMessageContext(
        { text, context: entry.context },
        authState.environmentId,
        (thread) => contextTranscriptOf(entry.token, thread),
      ).pipe(
        Effect.mapError(
          (error) =>
            new MendCommandRefused({
              operation: "compile message context",
              status: 409,
              tag: "MessageContextRefused",
              detail: error.message,
            }),
        ),
      );
    });
  /**
   * The message's images placed in the session's workspace (`POST /api/sessions/:id/images`).
   * A placement holds for the session and the agent it was made for: a retry after "not live"
   * places only what is not placed yet, and a new agent, whose workspace may be another, gets
   * each image placed again.
   */
  const placeImages = (sessionId: string, entry: Pick<Queueing.QueueEntry, "imageIds" | "token">) =>
    Effect.forEach(
      entry.imageIds,
      (imageId) =>
        Effect.gen(function* () {
          const processId = sourceOf(sessionId)?.agent.id ?? null;
          const known = images.get(imageId);
          const placement = known?.placement ?? null;
          if (
            known !== undefined &&
            placement !== null &&
            placement.sessionId === sessionId &&
            placement.processId === processId
          ) {
            return { imageId, name: known.name, path: placement.path };
          }
          const kept =
            keeper === null
              ? null
              : yield* imageState
                  .imageBytes(keeper.id, imageId)
                  .pipe(Effect.orElseSucceed(() => null));
          if (kept === null || keeper === null) {
            return yield* new MendCommandRefused({
              operation: "POST /api/sessions/:id/images",
              status: 410,
              tag: "ImageGone",
              detail: "An image of this message is no longer kept by the gateway.",
            });
          }
          const placed = yield* mend.pasteImage(entry.token, sessionId, kept.bytes);
          if (processId !== null) {
            const next: ImagePlacement = { sessionId, processId, path: placed.path };
            images.set(imageId, { ...kept.image, placement: next });
            yield* imageState.recordImagePlacement(keeper.id, imageId, next).pipe(
              Effect.catch((error) =>
                Effect.logWarning("t3 gateway could not record where Mend placed an image", {
                  cause: error.message,
                }),
              ),
            );
          }
          return { imageId, name: kept.image.name, path: placed.path };
        }),
      { concurrency: PLACEMENTS_AT_ONCE },
    );
  /** `POST /turns` with the message: Mend answers its turn. */
  /** The images a message carried when Mend took its turn: what its turn named, in order. */
  const keepSentImages = (
    messageId: string,
    placed: ReadonlyArray<{ readonly imageId: string; readonly path: string }>,
  ) =>
    Effect.suspend(() => {
      if (placed.length === 0 || keeper === null) return Effect.void;
      const sent = placed.map(({ imageId, path }): SentImage => ({ imageId, path }));
      sentImages.set(messageId, sent);
      return imageState.recordSentImages(keeper.id, messageId, sent).pipe(
        Effect.catch((error) =>
          Effect.logWarning("t3 gateway could not record a message's images", {
            cause: error.message,
          }),
        ),
      );
    });
  const sendTurn = (
    sessionId: string,
    entry: Queueing.QueueEntry,
    resolve = false,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const post = entry.post;
      if (post === null) return;
      if (!resolve) {
        const current = yield* mend.nativeHistory(entry.token, sessionId).pipe(Effect.result);
        const held =
          current._tag === "Failure" ||
          current.success.fence != null ||
          current.success.position?.historyRevision !== post.position.historyRevision ||
          current.success.position.worktreeEpoch !== post.position.worktreeEpoch;
        if (held) {
          yield* locked(
            Effect.gen(function* () {
              entry.state = "queued";
              entry.historyHeld = true;
              entry.error = Queueing.HISTORY_HELD;
              queueOf(sessionId).held = true;
              yield* keepQueue(sessionId, queueOf(sessionId));
              yield* publishAll;
            }),
          );
          return;
        }
      }
      const sent = yield* Effect.gen(function* () {
        if (post.input === null) {
          const text = yield* invocationOf(sessionId, entry);
          const placed = yield* placeImages(sessionId, entry);
          post.input = turnInputOf(text, placed);
          post.images = placed.map(({ imageId, path }) => ({ imageId, path }));
          // Mend's turn for this post is newer than any turn known now (`turnAwaitingAnswer`).
          post.afterOrdinal = Math.max(
            -1,
            ...(conversations.get(sessionId)?.turns ?? []).map((turn) => turn.ordinal),
            ...(sourceOf(sessionId)?.turns ?? []).map((turn) => turn.ordinal),
          );
        }
        post.uncertain = true;
        const kept = yield* locked(keepQueue(sessionId, queueOf(sessionId)));
        if (!kept)
          return yield* new MendCommandRefused({
            operation: "keep message",
            status: 409,
            tag: "NotKept",
            detail: NOT_KEPT,
          });
        return yield* mend.submitTurn(entry.token, sessionId, post.input, entry.selection, {
          clientMessageId: post.id,
          historyPosition: post.position,
        });
      }).pipe(Effect.result);
      yield* locked(
        Effect.gen(function* () {
          const queue = queueOf(sessionId);
          if (sent._tag === "Success") {
            post.uncertain = false;
            yield* keepSentImages(entry.messageId, post.images);
            yield* adopt(sessionId, entry, sent.success);
          } else if (sent.failure._tag === "MendUnavailable") {
            entry.state = "queued";
            entry.historyHeld = true;
            entry.error = Queueing.POST_UNCERTAIN;
            queue.held = true;
          } else {
            post.uncertain = false;
            post.input = null;
            if (
              sent.failure._tag === "MendCommandRefused" &&
              (sent.failure.tag === "ProtocolSessionNotLive" ||
                sent.failure.tag === "SessionNotLive")
            ) {
              Queueing.notLive(queue, entry, {
                now: yield* queueNow,
                readsBegun: projectReadOrder.latest(),
                refusal: sent.failure.message,
                timings,
              });
            } else if (
              sent.failure._tag === "MendCommandRefused" &&
              sent.failure.tag === "HistoryAdmissionRefusedError"
            ) {
              entry.state = "queued";
              entry.historyHeld = true;
              entry.error = sent.failure.message;
              queue.held = true;
            } else Queueing.fail(queue, entry, reasonOf(sent.failure));
          }
          yield* keepQueue(sessionId, queue);
          yield* publishAll;
        }),
      );
      yield* requestRefresh(`conversation:${sessionId}`);
    });
  return {
    authorizeContext,
    contextTranscriptOf,
    deliveredSkillsOf,
    invocationOf,
    keepSentImages,
    placeImages,
    sendTurn,
    workspaceSkills,
  };
};

export type TurnDelivery = ReturnType<typeof makeTurnDelivery>;
