import type {
  OrganizationSettingsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionListsRepo,
  WorktreesRepo,
} from "@mend/db";
import {
  WRITE_TOKEN_TTL_MS,
  SessionsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
} from "@mend/db";
import { SessionId, SealantWorkspaceId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import { type Session, type LinuxIdentity, linuxHomeOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  SealantPlatformError,
  type WorkspaceRef,
  type WorkspaceExecReading,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import {
  Effect,
  Duration,
  Deferred,
  Exit,
  Cause,
  Result,
  Clock,
  Context,
  Layer,
  Scope,
} from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { identityFilesOf, gitAuthorConfigText } from "../../harness-layout.ts";
import {
  makePickupTickets,
  pickupAnswerOf,
  type PickupBinding,
  type PickupFile,
  type PickupChannel,
  pickupChannelMatch,
  pickupSiblingMatch,
} from "../../pickup-tickets.ts";
import type { PickupTickets } from "../../pickup-tickets.ts";
import type { PickupPurpose } from "../../pickup-tickets.ts";
import { HelperRequestRefused } from "../../session-socket.ts";
import { makeWriteTokens } from "../../write-tokens.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import {
  type PersonExec,
  personExecPrefix,
  IDENTITY_ANSWER_MS,
  ticketKeyOf,
  channelKeyOf,
} from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";

/** What ExecutorPickups offers the rest of the engine. */
export interface ExecutorPickupsShape {
  readonly pickups: PickupTickets;
  readonly identityAnswers: Map<
    string,
    {
      readonly channel: string;
      readonly answer: ReturnType<typeof pickupAnswerOf>;
      readonly expiresAt: bigint;
    }
  >;
  readonly discardPickup: (ticket: string) => void;
  readonly execAsPerson: (
    workspace: WorkspaceRef,
    as: PersonExec,
    argv: ReadonlyArray<string>,
  ) => Effect.Effect<WorkspaceExecReading, SealantPlatformError>;
  readonly mintPickup: (
    purpose: PickupPurpose,
    session: Session,
    personId: string | null,
    workspace: WorkspaceRef,
    files: readonly PickupFile[],
  ) => Effect.Effect<string>;
  readonly mintIdentityTicket: (input: {
    readonly sessionId: string;
    readonly worktreeId: string;
    readonly launchId: string;
    readonly person: LinuxIdentity;
  }) => Effect.Effect<string>;
  readonly mintWriteTokenTicket: (input: {
    readonly sessionId: string;
    readonly worktreeId: string;
    readonly launchId: string;
    readonly person: LinuxIdentity;
    readonly file: string;
  }) => Effect.Effect<string>;
  readonly endWriteToken: (ticket: string) => Effect.Effect<void>;
  readonly redeemPickup: (
    channel: PickupChannel,
    ticket: string,
  ) => Effect.Effect<ReturnType<typeof pickupAnswerOf>, HelperRequestRefused>;
}

/**
 * Pickups: secrets reach a workspace over the channel, never through argv. Tickets for files,
 * identities and one-off write tokens, their redemption, and execs as a person.
 */
export class ExecutorPickups extends Context.Service<ExecutorPickups, ExecutorPickupsShape>()(
  "@mend/sessions/engine/executors/ExecutorPickups",
) {
  static readonly make: Effect.Effect<
    ExecutorPickupsShape,
    never,
    | Scope.Scope
    | SealantPlatformServices
    | ExecutorIdentity
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | SessionsRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const scope = yield* Effect.scope;
    const sealantProcesses = yield* SealantProcesses;
    const channelTokens = yield* SessionChannelTokensRepo;
    const sessions = yield* SessionsRepo;
    const gitAuthors = yield* UserGitAuthorRepo;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;

    // ── Pickups: secrets reach a workspace over the channel, never through argv ──────────
    // The platform keeps every exec's argv in plaintext for good (review of mend#552/#553,
    // P1-1), so an exec that writes a secret carries a single-use ticket instead and redeems it
    // over the session channel (`pickup-tickets.ts`). Held in memory, by this process, which
    // also serves the channel of every session it launches.
    // A ticket's expiry is forked with this service's logger, tracer and clock, never its build's
    // scope, span or log annotations.
    const runSync = Effect.runSyncWith(yield* capturedServices<never>());
    const pickups = makePickupTickets({
      now: () => clock.currentTimeMillisUnsafe(),
      schedule: (run, ms) => {
        const fiber = runSync(
          clock
            .sleep(Duration.millis(ms))
            .pipe(Effect.andThen(Effect.sync(run)), forkSealantBackground(scope)),
        );
        return () => fiber.interruptUnsafe();
      },
    });

    /**
     * What each identity ticket answered (docs/adr/0016, decision 4), by the ticket's hash, for
     * a minute: a retry from the same channel whose first answer was lost gets the same answer
     * again, never a second token and never a theft warning (review 4 of mend#553, P3-1).
     */
    const identityAnswers = new Map<
      string,
      {
        readonly channel: string;
        readonly answer: ReturnType<typeof pickupAnswerOf>;
        /** Monotonic nanoseconds: a system-clock step cannot stretch the retry window. */
        readonly expiresAt: bigint;
      }
    >();

    /**
     * An identity answer still being made, by the ticket's hash: a retry from the same channel
     * that arrives meanwhile (its first request timed out) waits for it and gets it, never a
     * refusal (review 5 of mend#553, P3-1).
     */
    const identityInFlight = new Map<
      string,
      {
        readonly channel: string;
        readonly done: Deferred.Deferred<ReturnType<typeof pickupAnswerOf>, HelperRequestRefused>;
      }
    >();

    /** A ticket whose exec has ended: forgotten, and so is any identity it answered. */
    const discardPickup = (ticket: string) => {
      pickups.discard(ticket);
      identityAnswers.delete(ticketKeyOf(ticket));
    };

    /**
     * An exec as a person (`PersonExec`): their user, and the session it speaks for named in its
     * environment, which an exec cannot otherwise set (the platform's exec takes argv only). The
     * session id is no secret; the person's token stays in their home.
     */
    const execAsPerson = (
      workspace: WorkspaceRef,
      as: PersonExec,
      argv: ReadonlyArray<string>,
    ): Effect.Effect<WorkspaceExecReading, SealantPlatformError> =>
      sealantProcesses.exec(
        workspace.id,
        [...personExecPrefix(as.sessionId, as.tokenFile), ...argv],
        {
          user: as.user,
        },
      );

    /**
     * A ticket for `files`, bound to the purpose, the session and its worktree, its owner, and
     * the launch of the executor in `workspace` when Mend knows it: one to three reads of the
     * store (the launch row, then the lease and its holder's launch). Nothing reaches the
     * platform.
     */
    const mintPickup = Effect.fnUntraced(function* (
      purpose: PickupBinding["purpose"],
      session: Session,
      personId: string | null,
      workspace: WorkspaceRef,
      files: ReadonlyArray<PickupFile>,
    ) {
      const launchId = yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id));
      return pickups.mint(
        { purpose, sessionId: session.id, worktreeId: session.worktreeId, personId, launchId },
        files,
      );
    });

    /**
     * An identity ticket (docs/adr/0016, decision 4): purpose `session-token`, bound to the
     * person, the session and the launch. It carries no secret: its files are the two paths in
     * the person's home, and their bytes, the person's Mend token and git author, are made only
     * when the exec redeems it (`identityFilesAt`), so a person prepare does not make gets no
     * token. No read: the caller names the worktree.
     */
    const mintIdentityTicket = (input: {
      readonly sessionId: string;
      readonly worktreeId: string;
      readonly launchId: string;
      readonly person: LinuxIdentity;
    }): Effect.Effect<string> =>
      Effect.sync(() => {
        const files = identityFilesOf(linuxHomeOf(input.person));
        return pickups.mint(
          {
            purpose: "session-token",
            sessionId: input.sessionId,
            worktreeId: input.worktreeId,
            personId: input.person.accountId,
            launchId: input.launchId,
          },
          [
            { path: files.token, bytes: new Uint8Array() },
            { path: files.gitAuthor, bytes: new Uint8Array() },
          ],
        );
      });

    /**
     * The Mend tokens of one-off writes (`write-tokens.ts`): each its write's own, revoked,
     * exactly that one, when the write ends (mend#615 review 2).
     */
    const writeTokens = makeWriteTokens({
      now: () => clock.currentTimeMillisUnsafe(),
      revoke: (token) => channelTokens.revokeToken(token),
      fork: (effect) =>
        Effect.suspend(() => effect.pipe(forkSealantBackground(scope), Effect.asVoid)),
      ttl: Duration.millis(WRITE_TOKEN_TTL_MS),
    });

    /**
     * A one-off write's token ticket (`HarnessLayoutSteps.homeForWrite`): purpose `write-token`,
     * bound to the person, the session and the launch, with one file, the write's own token file,
     * whose bytes are minted when it is redeemed and only while the write is open
     * (`write-tokens.ts`).
     */
    const mintWriteTokenTicket = (input: {
      readonly sessionId: string;
      readonly worktreeId: string;
      readonly launchId: string;
      readonly person: LinuxIdentity;
      readonly file: string;
    }): Effect.Effect<string> =>
      Effect.sync(() => {
        const ticket = pickups.mint(
          {
            purpose: "write-token",
            sessionId: input.sessionId,
            worktreeId: input.worktreeId,
            personId: input.person.accountId,
            launchId: input.launchId,
          },
          [{ path: input.file, bytes: new Uint8Array() }],
        );
        writeTokens.track(ticketKeyOf(ticket));
        return ticket;
      });

    /** A one-off write ended: its ticket goes, and the token it minted is revoked. */
    const endWriteToken = (ticket: string): Effect.Effect<void> =>
      Effect.suspend(() => {
        discardPickup(ticket);
        return writeTokens.end(ticketKeyOf(ticket));
      });

    /**
     * What an identity ticket answers, made now: the person's Mend token of the launch, and
     * their git author when they have one. Nothing is minted for a ticket nobody redeems.
     */
    const identityFilesAt = Effect.fnUntraced(function* (
      binding: PickupBinding,
      files: ReadonlyArray<PickupFile>,
    ) {
      if (binding.personId === null || binding.launchId === null) {
        return yield* Effect.fail(
          new HelperRequestRefused({ message: "this identity ticket names no person or launch" }),
        );
      }
      const [tokenFile, configFile] = files;
      if (tokenFile === undefined || configFile === undefined) {
        return yield* Effect.fail(
          new HelperRequestRefused({ message: "this identity ticket names no files" }),
        );
      }
      // The author first: the token is minted last, so nothing after it can fail and leave a
      // token nobody received.
      const author = yield* gitAuthors.resolve(binding.personId);
      const token = yield* channelTokens.issuePerson(binding.launchId, binding.personId);
      return [
        { path: tokenFile.path, bytes: new TextEncoder().encode(token) },
        // Always written: a person who cleared their author gets an empty file, not a stale one.
        {
          path: configFile.path,
          bytes: new TextEncoder().encode(
            gitAuthorConfigText(
              author === null ? null : { name: author.name, email: author.email },
            ),
          ),
        },
      ];
    });

    /**
     * Redeem a ticket presented through `channel` (`pickupChannelMatch`, `pickupSiblingMatch`).
     * The ticket is spent whatever this answers. A ticket presented a second time, or through a
     * channel it does not belong to, is logged as a possible theft: which channel presented which
     * session's ticket, never the ticket. One Mend does not hold (discarded when its exec ended,
     * past the backstop, from before a restart) is logged plainly: usually an exec that ran late.
     */
    const redeemPickup = (
      channel: PickupChannel,
      ticket: string,
    ): Effect.Effect<ReturnType<typeof pickupAnswerOf>, HelperRequestRefused> =>
      Effect.gen(function* () {
        const taken = pickups.take(ticket);
        const refuse = (binding: PickupBinding | null, reason: string) =>
          (binding === null
            ? Effect.logInfo(
                "session engine: pickup refused · the ticket is not one Mend holds now (discarded, expired or from before a restart)",
              )
            : Effect.logWarning(
                "session engine: pickup refused · a ticket presented where it does not belong may have been taken",
              )
          ).pipe(
            Effect.annotateLogs({
              reason,
              presentedBySession: channel.sessionId,
              presentedByLaunch: channel.launchId ?? "none",
              presentedByAccount: channel.accountId ?? "none",
              ...(binding === null
                ? {}
                : {
                    ticketSession: binding.sessionId,
                    ticketLaunch: binding.launchId ?? "none",
                    purpose: binding.purpose,
                  }),
            }),
            Effect.andThen(Effect.fail(new HelperRequestRefused({ message: reason }))),
          );
        if (taken.kind === "unknown") {
          return yield* refuse(null, "this pickup ticket is spent, expired or unknown");
        }
        if (taken.kind === "spent") {
          const key = ticketKeyOf(ticket);
          // The same channel asking again while its first answer is still being made: it waits
          // for that answer. If that one failed, the ticket went back, and this takes it.
          const making = identityInFlight.get(key);
          if (making !== undefined && making.channel === channelKeyOf(channel)) {
            yield* Effect.logInfo(
              "session engine: pickup asked again while its answer is made · a retry",
            ).pipe(
              Effect.annotateLogs({
                sessionId: taken.binding.sessionId,
                purpose: taken.binding.purpose,
              }),
            );
            return yield* Deferred.await(making.done).pipe(
              Effect.catch(() => redeemPickup(channel, ticket)),
            );
          }
          // The same channel asking again for an identity it was answered moments ago: its
          // answer was lost on the way. The same answer, so no second token.
          const answered = identityAnswers.get(key);
          if (
            answered !== undefined &&
            answered.expiresAt > clock.currentTimeNanosUnsafe() &&
            answered.channel === channelKeyOf(channel)
          ) {
            yield* Effect.logInfo("session engine: pickup answered again · a retry").pipe(
              Effect.annotateLogs({
                sessionId: taken.binding.sessionId,
                purpose: taken.binding.purpose,
              }),
            );
            return answered.answer;
          }
          return yield* refuse(
            taken.binding,
            "this pickup ticket was already redeemed, perhaps through another channel",
          );
        }
        const { entry } = taken;
        const match = pickupChannelMatch(entry.binding, channel);
        if (match.kind === "no") return yield* refuse(entry.binding, match.reason);
        if (match.kind === "ask") {
          const other = yield* sessions
            .byId(SessionId.make(channel.sessionId))
            .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
          if (!pickupSiblingMatch(entry.binding, other)) {
            return yield* refuse(entry.binding, "this pickup ticket is another session's");
          }
        }
        if (entry.binding.purpose === "write-token") {
          // A one-off write's own token (`write-tokens.ts`): minted only while its write is
          // open, and that write's alone; one that ended meanwhile has it revoked at once.
          const key = ticketKeyOf(ticket);
          const [file] = entry.files;
          const { personId, launchId } = entry.binding;
          if (file === undefined || personId === null || launchId === null) {
            return yield* refuse(entry.binding, "this write's ticket names no person or file");
          }
          if (!writeTokens.beginMint(key)) {
            return yield* refuse(entry.binding, "this write has ended; nothing was minted");
          }
          const token = yield* channelTokens
            .issueWrite(launchId, personId)
            .pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => writeTokens.mintFailed(key)),
              ),
            );
          yield* writeTokens.minted(key, token);
          yield* Effect.logInfo("session engine: pickup redeemed").pipe(
            Effect.annotateLogs({
              sessionId: entry.binding.sessionId,
              purpose: entry.binding.purpose,
              files: 1,
            }),
          );
          return pickupAnswerOf([{ path: file.path, bytes: new TextEncoder().encode(token) }]);
        }
        if (entry.binding.purpose === "session-token") {
          const key = ticketKeyOf(ticket);
          const done = yield* Deferred.make<
            ReturnType<typeof pickupAnswerOf>,
            HelperRequestRefused
          >();
          identityInFlight.set(key, { channel: channelKeyOf(channel), done });
          const made = yield* identityFilesAt(entry.binding, entry.files).pipe(
            // The store failed mid-answer (a typed failure, or a dropped connection's
            // defect): the ticket goes back, so the exec's retry redeems it rather than
            // reading as a theft.
            Effect.onError(() => Effect.sync(() => pickups.restore(ticket, entry))),
            // Stopped meanwhile (a shutdown): whoever waits on this answer is told, never left
            // waiting, and the interrupt goes on.
            Effect.onInterrupt(() =>
              Deferred.fail(
                done,
                new HelperRequestRefused({ message: "Mend stopped making this identity" }),
              ).pipe(Effect.andThen(Effect.sync(() => identityInFlight.delete(key)))),
            ),
            catchUnlessInterrupted((cause) =>
              Effect.fail(
                new HelperRequestRefused({
                  message: `Mend could not make this identity now: ${
                    Cause.pretty(cause).split("\n")[0] ?? "the store failed"
                  }`,
                }),
              ),
            ),
            Effect.result,
          );
          if (Result.isFailure(made)) {
            yield* Deferred.fail(done, made.failure);
            identityInFlight.delete(key);
            return yield* Effect.fail(made.failure);
          }
          const answer = pickupAnswerOf(made.success);
          const kept = {
            channel: channelKeyOf(channel),
            answer,
            expiresAt: clock.currentTimeNanosUnsafe() + BigInt(IDENTITY_ANSWER_MS) * 1_000_000n,
          };
          identityAnswers.set(key, kept);
          // Swept on its own: nothing keeps the token's bytes past the window.
          yield* clock.sleep(Duration.millis(IDENTITY_ANSWER_MS)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (identityAnswers.get(key) === kept) identityAnswers.delete(key);
              }),
            ),
            forkSealantBackground(scope),
          );
          yield* Deferred.succeed(done, answer);
          identityInFlight.delete(key);
          yield* Effect.logInfo("session engine: pickup redeemed").pipe(
            Effect.annotateLogs({
              sessionId: entry.binding.sessionId,
              purpose: entry.binding.purpose,
              files: made.success.length,
            }),
          );
          return answer;
        }
        const files = entry.files;
        yield* Effect.logInfo("session engine: pickup redeemed").pipe(
          Effect.annotateLogs({
            sessionId: entry.binding.sessionId,
            purpose: entry.binding.purpose,
            files: files.length,
          }),
        );
        return pickupAnswerOf(files);
      }).pipe(
        Effect.mapError((error) =>
          error instanceof Error
            ? error
            : new HelperRequestRefused({ message: "the pickup could not be answered" }),
        ),
      );

    return ExecutorPickups.of({
      pickups,
      identityAnswers,
      discardPickup,
      execAsPerson,
      mintPickup,
      mintIdentityTicket,
      mintWriteTokenTicket,
      endWriteToken,
      redeemPickup,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExecutorPickups,
    never,
    | SealantPlatformServices
    | ExecutorIdentity
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | SessionsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExecutorPickups,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
  > = memoizedLayer(() => this.layerNoDeps.pipe(Layer.provide(ExecutorIdentity.layer)));
}
