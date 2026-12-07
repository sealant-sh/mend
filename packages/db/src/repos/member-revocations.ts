import { PgClient } from "@effect/sql-pg";
import { OrganizationId, ProjectId, SessionId } from "@mend/domain";
import { and, eq, isNull } from "drizzle-orm";
import { Clock, DateTime, Effect, Layer, Schema } from "effect";
import * as Context from "effect/Context";

import { MendDB } from "../client.ts";
import { type MendPointer, tryNotifyEvent } from "../events.ts";
import {
  agentSessions,
  agentTurns,
  deviceTokens,
  nodeRevocations,
  projects,
  sessionEmbeds,
} from "../schema/workbench.ts";
import { cancelOpenTurnRows } from "./agent-conversation.ts";
import { disableOwnerSharedControl } from "./agent-sessions.ts";
import { DevicesRepo } from "./devices.ts";
import { deleteImportedConversationsOf } from "./imported-conversations.ts";
import { type LastOwnerError, type MemberNotFoundError } from "./organizations.ts";
import { deleteMembership } from "./organizations/internal.ts";
import { endSharedControlOfMember } from "./session-shared-control.ts";
import { SlackLinksRepo } from "./slack-links.ts";
import { UsersRepo } from "./users.ts";

/** The committed removal's facts, retained before cascading membership links disappear. */
export const MemberRevocation = Schema.Struct({
  organizationId: OrganizationId,
  userId: Schema.String,
  revocationId: Schema.NullOr(Schema.String),
  nodeRevocationId: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  requestedAt: Schema.Date,
  unshared: Schema.Array(Schema.Struct({ id: SessionId, projectId: ProjectId })),
  /** Other people's sessions where the member's ask or grant of shared control ended. */
  released: Schema.Array(Schema.Struct({ id: SessionId, projectId: ProjectId })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  queuedSessions: Schema.Array(Schema.Struct({ id: SessionId, projectId: ProjectId })),
  linkedSlackFacts: Schema.Array(
    Schema.Struct({ teamId: Schema.String, slackUserId: Schema.String }),
  ),
});

/** Immutable facts for postcommit dispatch and notification. */
export type MemberRevocation = typeof MemberRevocation.Type;

/** Membership deletion and every local credential/control revocation have one durable outcome. */
export class MemberRevocationsRepo extends Context.Service<
  MemberRevocationsRepo,
  {
    /**
     * All local mutations and SSH debt commit together, or none do. The transaction body remains
     * interruptible even while the caller masks the commit-to-dispatch handoff. No events are sent.
     */
    readonly beginRemoval: (input: {
      readonly organizationId: OrganizationId;
      readonly userId: string;
      readonly actorUserId: string;
      readonly revocationLeaseMs: number;
    }) => Effect.Effect<MemberRevocation, MemberNotFoundError | LastOwnerError>;
    /** Postcommit pointers; failure of one does not skip the others. */
    readonly announce: (removed: MemberRevocation) => Effect.Effect<void>;
  }
>()("@mend/db/repos/MemberRevocationsRepo") {
  /** The existing repositories share this PostgreSQL client's ambient transaction connection. */
  static readonly layer: Layer.Layer<
    MemberRevocationsRepo,
    never,
    MendDB | PgClient.PgClient | UsersRepo | DevicesRepo | SlackLinksRepo
  > = Layer.effect(
    MemberRevocationsRepo,
    Effect.gen(function* () {
      const db = yield* MendDB;
      const pg = yield* PgClient.PgClient;
      const users = yield* UsersRepo;
      const devices = yield* DevicesRepo;
      const slackLinks = yield* SlackLinksRepo;

      const beginRemoval: MemberRevocationsRepo["Service"]["beginRemoval"] = (input) =>
        db
          .transaction((tx) =>
            Effect.gen(function* () {
              const revocationId = crypto.randomUUID();
              const nodeRevocationId = crypto.randomUUID();
              const requestedAt = yield* DateTime.nowAsDate;
              const linkedSlackFacts = (yield* slackLinks.listForUser(input.userId)).filter(
                (link) => link.organizationId === input.organizationId,
              );
              const last = yield* deleteMembership(tx, input.organizationId, input.userId, {
                id: revocationId,
                actorUserId: input.actorUserId,
                leaseMs: input.revocationLeaseMs,
              });
              // Paired compute node revocation is owed for every org removal (ADR 0030 Section 3):
              // org-scoped nodes always, plus unscoped nodes when this was their last org.
              const nodeOwed = {
                id: nodeRevocationId,
                lastOrganization: last,
                actorUserId: input.actorUserId,
                requestedAt,
                attempts: 0,
                nextAttemptAt: new Date((yield* Clock.currentTimeMillis) + input.revocationLeaseMs),
                outstanding: null,
                lastError: null,
              };
              yield* tx
                .insert(nodeRevocations)
                .values({
                  userId: input.userId,
                  organizationId: input.organizationId,
                  ...nodeOwed,
                })
                .onConflictDoUpdate({
                  target: [nodeRevocations.userId, nodeRevocations.organizationId],
                  set: nodeOwed,
                })
                .pipe(Effect.orDie);
              if (last) {
                yield* users.deactivate(input.userId);
                yield* users.revokeAuthSessions(input.userId);
                yield* devices.revokeAllForUser(input.userId);
              } else {
                // Their keys for this organization end with the membership, so being added back
                // never revives one (docs/adr/0023, decision 3). Their sign-ins and devices stay.
                yield* tx
                  .update(deviceTokens)
                  .set({ revokedAt: requestedAt })
                  .where(
                    and(
                      eq(deviceTokens.userId, input.userId),
                      eq(deviceTokens.kind, "access_key"),
                      eq(deviceTokens.organizationId, input.organizationId),
                      isNull(deviceTokens.revokedAt),
                    ),
                  )
                  .pipe(Effect.orDie);
              }
              // Their embed grants and unspent links for this organization end with it, for good:
              // being added back never revives one (docs/adr/0031).
              yield* tx
                .update(sessionEmbeds)
                .set({ revokedAt: requestedAt })
                .where(
                  and(
                    eq(sessionEmbeds.userId, input.userId),
                    eq(sessionEmbeds.organizationId, input.organizationId),
                    isNull(sessionEmbeds.revokedAt),
                  ),
                )
                .pipe(Effect.orDie);
              yield* deleteImportedConversationsOf(tx, input.userId, input.organizationId).pipe(
                Effect.orDie,
              );
              const unshared = yield* disableOwnerSharedControl(
                tx,
                input.userId,
                input.organizationId,
              );
              // Their own asks and grants of shared control end with the membership too.
              const released = yield* endSharedControlOfMember(
                tx,
                input.userId,
                input.organizationId,
              );
              // A competing claim must see these turns cancelled once the locked rows are released.
              const queued = yield* tx
                .select({
                  turnId: agentTurns.id,
                  id: agentSessions.id,
                  projectId: projects.id,
                })
                .from(agentTurns)
                .innerJoin(agentSessions, eq(agentTurns.sessionId, agentSessions.id))
                .innerJoin(projects, eq(agentSessions.projectId, projects.id))
                .where(
                  and(
                    eq(agentTurns.author, input.userId),
                    eq(agentTurns.status, "queued"),
                    isNull(agentSessions.settledAt),
                    eq(projects.organizationId, input.organizationId),
                  ),
                )
                .for("update", { of: agentTurns })
                .pipe(Effect.orDie);
              yield* cancelOpenTurnRows(
                tx,
                queued.map((turn) => turn.turnId),
              );
              return Schema.decodeUnknownSync(MemberRevocation)({
                organizationId: input.organizationId,
                userId: input.userId,
                revocationId: last ? revocationId : null,
                nodeRevocationId,
                requestedAt,
                unshared,
                released,
                queuedSessions: [
                  ...new Map(
                    queued.map((turn) => [turn.id, { id: turn.id, projectId: turn.projectId }]),
                  ).values(),
                ],
                linkedSlackFacts,
              });
            }).pipe(Effect.interruptible),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));

      const announce = Effect.fnUntraced(function* (removed: MemberRevocation) {
        const events: ReadonlyArray<MendPointer> = [
          { type: "organization", organizationId: removed.organizationId },
          ...removed.unshared.flatMap(
            (session): ReadonlyArray<MendPointer> => [
              {
                type: "session",
                sessionId: session.id,
                projectId: session.projectId,
              },
              {
                type: "shared-control-off",
                sessionId: session.id,
                projectId: session.projectId,
                ownerUserId: removed.userId,
              },
            ],
          ),
          ...removed.released.map(
            (session): MendPointer => ({
              type: "session",
              sessionId: session.id,
              projectId: session.projectId,
            }),
          ),
          ...removed.queuedSessions.map(
            (session): MendPointer => ({
              type: "agent-conversation",
              sessionId: session.id,
              projectId: session.projectId,
            }),
          ),
        ];
        for (const event of events) {
          // The pointer is a hint the clients read again on; a NOTIFY that fails is logged and
          // the rest still go out. Only the query's typed failure is recovered here.
          yield* tryNotifyEvent(pg, event).pipe(
            Effect.catch((error) =>
              Effect.logWarning("member revocation: a pointer could not be published").pipe(
                Effect.annotateLogs({
                  revocationId: removed.revocationId,
                  event: event.type,
                  cause: error.message,
                }),
              ),
            ),
          );
        }
      });
      return { beginRemoval, announce };
    }),
  );
}
