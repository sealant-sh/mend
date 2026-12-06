import {
  SettingsFailure,
  DotfilesView,
  DotfilesSnapshotView,
  DotfilesSnapshotFileView,
  MendApi,
  CurrentUser,
} from "@mend/api-contracts";
import { ProjectsRepo, UserDotfilesRepo } from "@mend/db";
import { dotfilesRepositoryUrlCredentialIssue } from "@mend/domain";
import { MaintenanceActions, DotfilesCloner } from "@mend/sessions";
import { DotfilesStore } from "@mend/store";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { Budgets } from "../../budgets.ts";
import { budgetExceeded } from "../../session-budgets.ts";
import { reachableSource } from "./shared.ts";

/** Dotfiles are per-user, so a change touches every project that keeps hot workspaces. */
const rewarmAllHotSessions = Effect.gen(function* () {
  const projects = yield* ProjectsRepo;
  const maintenanceActions = yield* MaintenanceActions;
  const all = yield* projects.listAll();
  yield* Effect.forEach(
    all.filter((project) => project.hotSessions > 0),
    (project) => maintenanceActions.reconcileHotSessions(project.id),
  );
});

/**
 * The current user's dotfiles — repository knob + store snapshot. Contents arrive from the
 * machine that HAS them (CLI sync, web upload); the server's own home is never scanned.
 */
const dotfilesView = (userId: string) =>
  Effect.gen(function* () {
    const userDotfiles = yield* UserDotfilesRepo;
    const store = yield* DotfilesStore;
    const repository = yield* userDotfiles.repository(userId);
    const startAgentsAfterInstall = yield* userDotfiles.startAgentsAfterInstall(userId);
    const snapshot = yield* store
      .current(userId)
      .pipe(Effect.mapError((error) => new SettingsFailure({ message: error.message })));
    return new DotfilesView({
      repository,
      startAgentsAfterInstall,
      snapshot:
        snapshot === null
          ? null
          : new DotfilesSnapshotView({
              sha: snapshot.sha,
              source: snapshot.source,
              committedAt: snapshot.committedAt,
              files: snapshot.files.map((file) => new DotfilesSnapshotFileView(file)),
            }),
    });
  });

export const DotfilesHandlers = HttpApiBuilder.group(MendApi, "dotfiles", (handlers) =>
  handlers
    .handle("get", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        return yield* dotfilesView(caller.user.id).pipe(
          Effect.catchTag("SettingsFailure", (error) => Effect.die(error)),
        );
      }),
    )
    .handle("startAfterInstall", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const userDotfiles = yield* UserDotfilesRepo;
        yield* userDotfiles.setStartAgentsAfterInstall(
          caller.user.id,
          payload.startAgentsAfterInstall,
        );
        return yield* dotfilesView(caller.user.id);
      }),
    )
    .handle("repository", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const userDotfiles = yield* UserDotfilesRepo;
        if (payload.repository !== null) {
          const credentialIssue = dotfilesRepositoryUrlCredentialIssue(payload.repository.url);
          if (credentialIssue !== null) {
            return yield* new SettingsFailure({ message: credentialIssue });
          }
          const prepareCloneEnv = yield* reachableSource(
            payload.repository.url,
            (message) => new SettingsFailure({ message }),
          );
          // Tried before it is saved, through the launch's own clone and pack (same bounds, same
          // git environment, the caller's own git access): a repository that cannot be cloned,
          // has no such branch or subdirectory, or packs past the cap is refused here with that
          // reason, instead of being left out of every launch after it. The clone is a launch's
          // clone, so it holds one of the account's launch slots: saves cannot start clones past
          // that budget.
          const budgets = yield* Budgets;
          const cloner = yield* DotfilesCloner;
          const tried = yield* budgets.withLaunchSlot(
            caller.user.id,
            cloner.archive(caller.user.id, payload.repository, { prepareCloneEnv }).pipe(
              Effect.mapError((error) => new SettingsFailure({ message: error.message })),
              Effect.as(true),
            ),
          );
          if (tried === null) {
            return yield* budgetExceeded("accountLaunchesInFlight", budgets.limits);
          }
        }
        yield* userDotfiles.setRepository(caller.user.id, payload.repository);
        yield* rewarmAllHotSessions;
        return yield* dotfilesView(caller.user.id);
      }),
    )
    .handle("snapshot", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const store = yield* DotfilesStore;
        yield* store
          .snapshot(caller.user.id, payload.files, {
            source: payload.source,
            merge: payload.merge,
          })
          .pipe(Effect.mapError((error) => new SettingsFailure({ message: error.message })));
        yield* rewarmAllHotSessions;
        return yield* dotfilesView(caller.user.id);
      }),
    )
    .handle("clearSnapshot", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const store = yield* DotfilesStore;
        yield* store
          .clear(caller.user.id)
          .pipe(Effect.mapError((error) => new SettingsFailure({ message: error.message })));
        yield* rewarmAllHotSessions;
        return yield* dotfilesView(caller.user.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "dotfiles">>(),
  Layer.satisfiesErrorType<never>(),
);
