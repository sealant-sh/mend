import {
  AuditEventsRepo,
  type LastOwnerError,
  type MemberNotFoundError,
  MemberRevocationsRepo,
  ProjectsRepo,
  SessionControlEventsRepo,
  UserEvents,
} from "@mend/db";
import type { OrganizationId } from "@mend/domain";
import { forkSealantBackground, SealantNodes } from "@mend/sealant";
import { MaintenanceActions } from "@mend/sessions";
import { Cause, Duration, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { ConnectionRegistry } from "./connections.ts";
import {
  SSH_KEY_REVOCATION_LEASE,
  SshKeyFirstAttemptLimit,
  type SshKeyRevocationOutcome,
  SshKeyRevoker,
} from "./ssh-key-revocation.ts";

export interface RemoveMemberInput {
  readonly organizationId: OrganizationId;
  readonly userId: string;
  readonly actorUserId: string;
}

/** What a removal leaves for the owner to know: the workspace SSH keys not yet archived. */
export interface MemberRemovalOutcome {
  readonly sshKeys: SshKeyRevocationOutcome;
}

export class MemberRemoval extends Context.Service<
  MemberRemoval,
  {
    /**
     * Durable local revocation commits before this answers. Connection closure, session stopping
     * and hot-pool draining are dispatched before notifications and continue in the layer scope.
     */
    readonly remove: (
      input: RemoveMemberInput,
    ) => Effect.Effect<MemberRemovalOutcome, MemberNotFoundError | LastOwnerError>;
  }
>()("@mend/api-server/MemberRemoval") {
  static readonly layer: Layer.Layer<
    MemberRemoval,
    never,
    | AuditEventsRepo
    | ConnectionRegistry
    | MemberRevocationsRepo
    | SessionControlEventsRepo
    | MaintenanceActions
    | SshKeyRevoker
    | SealantNodes
    | UserEvents
    | ProjectsRepo
  > = Layer.effect(
    MemberRemoval,
    Effect.gen(function* () {
      const audit = yield* AuditEventsRepo;
      const connections = yield* ConnectionRegistry;
      const controlEvents = yield* SessionControlEventsRepo;
      const revocations = yield* MemberRevocationsRepo;
      const projects = yield* ProjectsRepo;
      const revoker = yield* SshKeyRevoker;
      const sealantNodes = yield* SealantNodes;
      const maintenanceActions = yield* MaintenanceActions;
      const userEvents = yield* UserEvents;
      const scope = yield* Effect.scope;

      /**
       * End what the account left running, then let each pool drop its standbys. Every agent, shell
       * and Service of theirs ends, in their own executors and in others' they joined, and every
       * executor they started is retired: others working in it are stopped with words to start
       * their own, and it saves through the normal Stop (`SessionEngine.windDownPerson`, mend#558).
       */
      const windDown = (input: RemoveMemberInput) =>
        Effect.gen(function* () {
          const done = yield* maintenanceActions.windDownPerson(input.userId, input.organizationId);
          if (done.remaining > 0) {
            yield* Effect.logWarning(
              "member removal: some of the account's processes are still running",
            ).pipe(Effect.annotateLogs({ userId: input.userId, remaining: done.remaining }));
          }
          const inOrganization = yield* projects.listForOrganization(input.organizationId);
          yield* Effect.forEach(
            inOrganization,
            (project) => maintenanceActions.reconcileHotSessions(project.id),
            { discard: true },
          );
        });

      /**
       * Revoke the removed member's paired compute nodes for this organization (and any unscoped
       * nodes when this was their last organization membership, ADR 0030 Section 3).
       */
      const revokePairedNodes = (input: RemoveMemberInput, lastOrganization: boolean) =>
        Effect.gen(function* () {
          const nodes = yield* sealantNodes.list(input.userId);
          for (const node of nodes) {
            if (node.revokedAt !== null) continue;
            const matchesScope =
              node.organizationId === input.organizationId ||
              (lastOrganization && node.organizationId === null);
            if (!matchesScope) continue;
            const revoked = yield* sealantNodes.revoke(input.userId, node.id).pipe(Effect.option);
            if (revoked._tag === "None") {
              yield* Effect.logWarning(
                "member removal: failed to revoke paired compute node; continuing",
              ).pipe(
                Effect.annotateLogs({
                  organizationId: input.organizationId,
                  userId: input.userId,
                  nodeId: node.id,
                }),
              );
              continue;
            }
            yield* audit
              .record({
                organizationId: input.organizationId,
                actorUserId: input.actorUserId,
                action: "node.revoked",
                subjectType: "compute_node",
                subjectId: revoked.value.node.id,
                data: {
                  name: revoked.value.node.name,
                  disconnected: revoked.value.disconnected,
                  memberRemoved: true,
                },
              })
              .pipe(bestEffort("node revocation audit"));
          }
        });

      const remove = Effect.fn("MemberRemoval.remove")((input: RemoveMemberInput) =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            // The transaction body remains interruptible. Its commit and this short handoff do not:
            // a request disconnect after commit cannot skip dispatching local cleanup to layer scope.
            const removed = yield* revocations.beginRemoval({
              ...input,
              revocationLeaseMs: Duration.toMillis(SSH_KEY_REVOCATION_LEASE),
            });
            const { revocationId, requestedAt } = removed;
            const closing =
              revocationId === null
                ? connections.closeForMembership(input.userId, input.organizationId)
                : connections.closeForUser(input.userId);
            yield* forkSealantBackground(
              closing.pipe(Effect.asVoid, bestEffort("closing connections"), Effect.interruptible),
              scope,
            );
            yield* forkSealantBackground(
              windDown(input).pipe(bestEffort("winding down sessions"), Effect.interruptible),
              scope,
            );
            yield* forkSealantBackground(
              revokePairedNodes(input, revocationId !== null).pipe(
                bestEffort("revoking paired compute nodes"),
                Effect.interruptible,
              ),
              scope,
            );
            return yield* restore(
              Effect.gen(function* () {
                // Every local revocation is already committed. Each delivery is independent of the
                // others; notification failure cannot strand credentials or prevent cleanup dispatch.
                yield* (
                  revocationId === null
                    ? userEvents.leftOrganization(input.userId, input.organizationId)
                    : userEvents.changed(input.userId, "access")
                ).pipe(bestEffort("access notification"));
                yield* revocations.announce(removed).pipe(bestEffort("change notifications"));
                for (const session of removed.unshared) {
                  yield* controlEvents
                    .record({
                      sessionId: session.id,
                      actorUserId: input.actorUserId,
                      kind: "shared-control-off",
                      refId: null,
                    })
                    .pipe(bestEffort("shared control audit"));
                }
                yield* audit
                  .record({
                    organizationId: input.organizationId,
                    actorUserId: input.actorUserId,
                    action: input.actorUserId === input.userId ? "member.left" : "member.removed",
                    subjectType: "member",
                    subjectId: input.userId,
                  })
                  .pipe(bestEffort("removal audit"));
                for (const link of removed.linkedSlackFacts) {
                  yield* audit
                    .record({
                      organizationId: input.organizationId,
                      actorUserId: input.actorUserId,
                      action: "slack.link_removed",
                      subjectType: "member",
                      subjectId: input.userId,
                      data: {
                        teamId: link.teamId,
                        slackUserId: link.slackUserId,
                        memberRemoved: true,
                      },
                    })
                    .pipe(bestEffort("Slack link audit"));
                }
                if (revocationId === null) {
                  const kept: MemberRemovalOutcome = { sshKeys: { removed: 0, outstanding: 0 } };
                  return kept;
                }
                // Only now the platform: no workspace SSH key of theirs opens a new connection at the
                // gateway. Every key is tried, for at most `SshKeyFirstAttemptLimit`; what the platform
                // does not archive in that time stays owed, the worker retries it, and the owner is told.
                // An interrupted removal leaves the row too, so nothing below this line is lost with it.
                const firstAttemptLimit = yield* SshKeyFirstAttemptLimit;
                const sshKeys = yield* revoker
                  .attempt({
                    id: revocationId,
                    userId: input.userId,
                    organizationId: input.organizationId,
                    actorUserId: input.actorUserId,
                    requestedAt,
                    attempts: 0,
                    outstanding: null,
                    lastError: null,
                  })
                  .pipe(
                    Effect.timeoutOrElse({
                      duration: firstAttemptLimit,
                      orElse: () =>
                        Effect.logWarning(
                          "member removal: SSH key revocation still running at the limit; the sweep takes it",
                        ).pipe(
                          Effect.annotateLogs({ userId: input.userId }),
                          Effect.as<SshKeyRevocationOutcome>({ removed: 0, outstanding: null }),
                        ),
                    }),
                    // `attempt` has no typed failure: what it cannot archive it reports as
                    // outstanding. A defect is a bug, logged in full; the removal has committed and
                    // the sweep owns the row, so the answer still says the keys are owed.
                    Effect.catchDefect((defect) =>
                      Effect.logError(
                        "member removal: the first SSH key revocation attempt died",
                        Cause.die(defect),
                      ).pipe(
                        Effect.annotateLogs({ userId: input.userId }),
                        Effect.as<SshKeyRevocationOutcome>({ removed: 0, outstanding: null }),
                      ),
                    ),
                  );
                if (sshKeys.outstanding !== 0) {
                  yield* audit
                    .record({
                      organizationId: input.organizationId,
                      actorUserId: input.actorUserId,
                      action: "ssh_key.revocation_pending",
                      subjectType: "member",
                      subjectId: input.userId,
                      data: { removed: sshKeys.removed, outstanding: sshKeys.outstanding },
                    })
                    .pipe(bestEffort("SSH revocation audit"));
                }
                return { sshKeys };
              }),
            );
          }),
        ),
      );

      return { remove };
    }),
  );
}

/**
 * A delivery after the revocation committed. Its typed failure is logged and the next delivery
 * still runs. The SQL-backed repos below die on a database error rather than fail typed, so a
 * defect is caught here too, and only here: the removal is already durable, and turning it into
 * an error would send the owner to remove someone who is already gone. A defect is logged at
 * error level with its whole cause; an interruption passes through.
 */
const bestEffort =
  (operation: string) =>
  <E>(effect: Effect.Effect<void, E>): Effect.Effect<void> =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.logWarning("member removal: postcommit delivery failed").pipe(
          Effect.annotateLogs({ operation, cause: String(error) }),
        ),
      ),
      Effect.catchDefect((defect) =>
        Effect.logError("member removal: postcommit delivery died", Cause.die(defect)).pipe(
          Effect.annotateLogs({ operation }),
        ),
      ),
    );
