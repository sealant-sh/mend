import { ProjectSettingsRepo, SessionsRepo, WorktreesRepo } from "@mend/db";
import type { ProjectId, SessionId } from "@mend/domain";
import {
  applyInterviewAnswer,
  applyOutlineAccepted,
  featureMapRequestOf,
  readOutlineAnswer,
} from "@mend/domain/feature-interview";
import { type AgentRequest, checkoutCommits, FeatureMap } from "@mend/domain/workbench";
import { Clock, Effect, Schema } from "effect";

import type { Caller } from "./caller.ts";

/** A map is one document under a revision, so a write someone else's landed before is made again. */
const MAX_ATTEMPTS = 6;

export type FeatureMapWrite<A> =
  | { readonly ok: true; readonly output: A }
  | { readonly ok: false; readonly error: string };

/** One repository a calling session reads. */
export interface CallerRepository {
  readonly name: string;
  readonly storePath: string;
  readonly commit: string;
}

/**
 * The project a calling session works in and what it reads: the base of its worktree in each
 * repository, in the project's order. `commits` is absent when the workspace is one repository.
 */
export const callerReading = Effect.fnUntraced(function* (caller: Pick<Caller, "sessionId">) {
  const session = yield* (yield* SessionsRepo)
    .byId(caller.sessionId)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  if (session === null) return { error: "Session not found." } as const;
  const placed = yield* (yield* WorktreesRepo)
    .checkoutsOf(session.worktreeId)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  const [first] = placed?.checkouts ?? [];
  if (
    placed === null ||
    first === undefined ||
    placed.checkouts.some((each) => !each.worktree.baseSha)
  )
    return { error: "Could not resolve this session's base commit." } as const;
  const commits = checkoutCommits(placed);
  return {
    projectId: session.projectId,
    sessionId: session.id,
    commit: first.worktree.baseSha,
    ...(commits === undefined ? {} : { commits }),
    repositories: placed.checkouts.map(
      ({ repository, worktree }): CallerRepository => ({
        name: repository.name,
        storePath: repository.storePath,
        commit: worktree.baseSha,
      }),
    ),
  };
});

/** Change a project's feature map, over whatever was saved meanwhile. `error` changes nothing. */
export const writeFeatureMap = Effect.fn("writeFeatureMap")(function* <A>(
  projectId: ProjectId,
  transform: (
    map: FeatureMap,
  ) => { readonly map: FeatureMap; readonly output: A } | { readonly error: string },
) {
  const settings = yield* ProjectSettingsRepo;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const snapshot = yield* settings.featureMap(projectId);
    const result = transform(snapshot.map);
    if ("error" in result) return { ok: false, error: result.error } satisfies FeatureMapWrite<A>;
    if (!Schema.is(FeatureMap)(result.map)) {
      return {
        ok: false,
        error: "The resulting feature map failed validation. Check IDs, links, and field limits.",
      } satisfies FeatureMapWrite<A>;
    }
    const saved = yield* settings.saveFeatureMap(projectId, {
      revision: snapshot.revision,
      map: result.map,
    });
    if (saved !== null) return { ok: true, output: result.output } satisfies FeatureMapWrite<A>;
  }
  return {
    ok: false,
    error: "Feature map changed concurrently; retry this tool call.",
  } satisfies FeatureMapWrite<A>;
});

/**
 * An answered request of the interview, written into the map: a question's answer into the
 * charter, an accepted outline as the start of mapping. Safe to repeat, and nothing for any other
 * request: both the route that takes the answer and the agent's waiting call settle it.
 */
export const settleInterviewRequest = Effect.fn("settleInterviewRequest")(function* (
  request: Pick<AgentRequest, "sessionId" | "detail" | "answers" | "status">,
) {
  const asked = featureMapRequestOf(request.detail);
  const { answers } = request;
  if (asked === null || answers === null || request.status !== "resolved") return;
  const session = yield* (yield* SessionsRepo)
    .byId(request.sessionId)
    .pipe(Effect.catch(() => Effect.succeed(null)));
  if (session === null) return;
  const sessionId: SessionId = request.sessionId;
  const now = yield* Clock.currentTimeMillis;
  const written = yield* writeFeatureMap(session.projectId, (map) => {
    const next =
      asked.kind === "ask"
        ? applyInterviewAnswer(map, { sessionId, ask: asked, answers, now })
        : readOutlineAnswer(answers).accepted
          ? applyOutlineAccepted(map, { sessionId, now })
          : null;
    return next === null ? { error: UNCHANGED } : { map: next, output: null };
  });
  if (!written.ok && written.error !== UNCHANGED)
    yield* Effect.logWarning("feature map: an answer was not written to the charter").pipe(
      Effect.annotateLogs({ sessionId, reason: written.error }),
    );
});

const UNCHANGED = "unchanged";
