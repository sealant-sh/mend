import { NotFound } from "@mend/api-contracts";
import { type EmbedScope, EventBus, type MendPointer, SessionEmbedsRepo } from "@mend/db";
import type { SessionEmbedId, SessionId } from "@mend/domain";
import { Config, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import {
  type Admission,
  makeAccessRecheck,
  type RecheckTiming,
  recheckTimingConfig,
} from "./access-recheck.ts";
import { type ProjectRefusal, ProjectAccess } from "./access.ts";

/** An embed grant's open stream, admitted: the grant, and whose access it runs on. */
export interface EmbedViewer extends Admission {
  readonly embedId: SessionEmbedId;
  readonly sessionId: SessionId;
}

/** A recheck stopped the stream: the grant or its access ended, or could not be checked in time. */
export class EmbedAccessEnded extends Schema.TaggedError<EmbedAccessEnded>()("EmbedAccessEnded", {
  reason: Schema.Literals(["access-ended", "admission-unavailable"]),
}) {}

/**
 * Which pointers a grant's event stream carries (docs/adr/0031, "How a grant ends"): those of its
 * session, its worktree and its project, never an organization's or a person's own.
 */
export const embedAdmits = (scope: EmbedScope, event: MendPointer): boolean => {
  if (!("projectId" in event) || event.projectId !== scope.projectId) return false;
  if ("sessionId" in event) return event.sessionId === scope.sessionId;
  if ("worktreeId" in event) return event.worktreeId === scope.worktreeId;
  return event.type === "project";
};

/**
 * Holds an embed grant's long-lived connections for as long as the grant stands (docs/adr/0031):
 * every access change on the bus, and every sweep, asks again whether the grant is unexpired and
 * unrevoked, whether the credential that minted it stands, and whether that credential still sees
 * the session. A connection that fails any of those is closed.
 */
export class EmbedWatch extends Context.Service<
  EmbedWatch,
  {
    readonly admit: (scope: EmbedScope) => Effect.Effect<EmbedViewer, ProjectRefusal>;
    /** Admits the grant and runs `use` until it ends, or until the grant's access does. */
    readonly hold: <B, E, R>(
      scope: EmbedScope,
      use: (viewer: EmbedViewer) => Effect.Effect<B, E, R>,
    ) => Effect.Effect<B, E | ProjectRefusal | EmbedAccessEnded, R>;
  }
>()("@mend/api-server/EmbedWatch") {
  /**
   * The recheck's timing, `MEND_EMBED_RECHECK_*`: {@link EMBED_RECHECK_TIMING} unless set. Its
   * repositories, access and bus are the composition root's to provide.
   */
  static readonly layerNoDeps: Layer.Layer<
    EmbedWatch,
    Config.ConfigError,
    SessionEmbedsRepo | ProjectAccess | EventBus
  > = Layer.effect(
    EmbedWatch,
    Effect.gen(function* () {
      const timing = yield* recheckTimingConfig("MEND_EMBED_RECHECK", EMBED_RECHECK_TIMING);
      const embeds = yield* SessionEmbedsRepo;
      const access = yield* ProjectAccess;

      /** Whether `scope`'s credential still sees its session; the grant itself is checked apart. */
      const sees = Effect.fnUntraced(function* (scope: EmbedScope) {
        const subject = { userId: scope.userId, credential: scope.credential };
        const session = yield* access.sessionAs(subject, scope.sessionId);
        const viewer = yield* access.viewerOf(subject);
        if (viewer === null) return yield* new NotFound({ id: scope.sessionId });
        return {
          subject,
          embedId: scope.embedId,
          sessionId: scope.sessionId,
          projectId: session.projectId,
          organizationId: viewer.organizationId,
        } satisfies EmbedViewer;
      });

      const admit = Effect.fnUntraced(function* (scope: EmbedScope) {
        const [stands] = yield* embeds.standing([scope.embedId]).pipe(Effect.orDie);
        if (stands !== true) return yield* new NotFound({ id: scope.sessionId });
        return yield* sees(scope);
      });

      const recheck = yield* makeAccessRecheck<EmbedViewer, "access-ended">({
        name: "embed",
        timing,
        groupOf: ({ embedId }) => embedId,
        // A session's removal ends its grants' streams at once, not at the next sweep.
        sessionOf: ({ sessionId }) => sessionId,
        // The grant's own standing, for the whole batch in one query: its deadline, revocation and
        // the credential that minted it.
        known: (batch) =>
          embeds
            .standing(batch.map((viewer) => viewer.embedId))
            .pipe(
              Effect.map((stands) =>
                stands.map((stood): "access-ended" | null => (stood ? null : "access-ended")),
              ),
            ),
        standing: (batch) =>
          Effect.forEach(
            batch,
            (viewer) =>
              access.sessionAs(viewer.subject, viewer.sessionId).pipe(
                Effect.match({
                  onFailure: (): "access-ended" => "access-ended",
                  onSuccess: () => null,
                }),
              ),
            { concurrency: STANDING_CONCURRENCY },
          ),
      });

      return {
        admit,
        hold: (scope, use) =>
          recheck.hold({
            admit: admit(scope),
            use,
            stopped: (stop) =>
              new EmbedAccessEnded({
                reason: stop._tag === "Refused" ? "access-ended" : "admission-unavailable",
              }),
          }),
      };
    }),
  );
}

/** A grant's stream closes within the ADR's 60 seconds of losing access, like a screen's. */
export const EMBED_RECHECK_TIMING: RecheckTiming = {
  sweepEvery: "50 seconds",
  passDeadline: "5 seconds",
  closeGrace: "1 second",
};

const STANDING_CONCURRENCY = 8;
