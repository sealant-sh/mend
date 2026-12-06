import {
  MendApi,
  CurrentUser,
  GitKeyView,
  StoreFailure,
  GitKeyCheckAccepted,
  GitKeyCheckRefused,
  GitKeyCheckUnreachable,
  GitKeyCheckNoKey,
  GitBridgeStatusView,
  SettingsFailure,
  GitAuthorView,
  GitAccessView,
} from "@mend/api-contracts";
import { UserGitAccessRepo, UserGitAuthorRepo, UserEvents } from "@mend/db";
import { gitAuthorIssue, normalizeGitAuthor } from "@mend/domain/workbench";
import { MendKeys, checkMendKeyWithGitHub, AgentBridge } from "@mend/store";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

/** The machine's Mend git key — public half only, ever (docs/GIT-ACCESS.md). */
export const GitKeysHandlers = HttpApiBuilder.group(MendApi, "gitKeys", (handlers) =>
  handlers
    .handle("show", () =>
      Effect.gen(function* () {
        const keys = yield* MendKeys;
        const caller = yield* CurrentUser;
        const key = yield* keys.read(caller.user.id, caller.user.email).pipe(Effect.orDie);
        return key === null
          ? new GitKeyView({ exists: false, publicKey: null, fingerprint: null })
          : new GitKeyView({
              exists: true,
              publicKey: key.publicKey,
              fingerprint: key.fingerprint,
            });
      }),
    )
    .handle("init", () =>
      Effect.gen(function* () {
        const keys = yield* MendKeys;
        const caller = yield* CurrentUser;
        const key = yield* keys
          .ensure(caller.user.id, caller.user.email)
          .pipe(
            Effect.mapError(
              (error) =>
                new StoreFailure({ message: `Could not create the Mend key: ${error.stderr}` }),
            ),
          );
        yield* gitAccessChanged(caller.user.id);
        return new GitKeyView({
          exists: true,
          publicKey: key.publicKey,
          fingerprint: key.fingerprint,
        });
      }),
    )
    .handle("check", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const check = yield* checkMendKeyWithGitHub(caller.user.id, caller.user.email).pipe(
          Effect.orDie,
        );
        switch (check.state) {
          case "accepted":
            return new GitKeyCheckAccepted(check);
          case "refused":
            return new GitKeyCheckRefused(check);
          case "unreachable":
            return new GitKeyCheckUnreachable(check);
          case "no-key":
            return new GitKeyCheckNoKey(check);
        }
      }),
    )
    .handle("bridgeStatus", () =>
      Effect.gen(function* () {
        const bridge = yield* AgentBridge;
        const caller = yield* CurrentUser;
        const bridgeStatus = yield* bridge.status(caller.user.id);
        return new GitBridgeStatusView(bridgeStatus);
      }),
    )
    .handle("access", () => gitAccessView())
    .handle("setAccess", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const gitAccess = yield* UserGitAccessRepo;
        yield* gitAccess.setMode(caller.user.id, payload.mode);
        // Choosing the key creates it, so the page can show what to add on the git host.
        if (payload.mode === "mend-key") {
          const keys = yield* MendKeys;
          yield* keys
            .ensure(caller.user.id, caller.user.email)
            .pipe(
              Effect.mapError(
                (error) =>
                  new StoreFailure({ message: `Could not create the Mend key: ${error.stderr}` }),
              ),
            );
        }
        yield* gitAccessChanged(caller.user.id);
        return yield* gitAccessView();
      }),
    )
    .handle("author", () => gitAuthorView())
    .handle("setAuthor", ({ payload }) =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        const issue = gitAuthorIssue(payload);
        if (issue !== null) {
          return yield* new SettingsFailure({ message: `git author not saved · ${issue}` });
        }
        yield* (yield* UserGitAuthorRepo).set(caller.user.id, normalizeGitAuthor(payload));
        return yield* gitAuthorView();
      }),
    )
    .handle("clearAuthor", () =>
      Effect.gen(function* () {
        const caller = yield* CurrentUser;
        yield* (yield* UserGitAuthorRepo).clear(caller.user.id);
        return yield* gitAuthorView();
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "gitKeys">>(),
  Layer.satisfiesErrorType<never>(),
);

/**
 * The calling account's git author: its setting, else the name and email it registered with
 * (the session's own account row, which exists for every caller).
 */
const gitAuthorView = () =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const resolved = yield* (yield* UserGitAuthorRepo).resolve(caller.user.id);
    return new GitAuthorView(
      resolved ?? { name: caller.user.name, email: caller.user.email, source: "account" },
    );
  });

/** The pointer the first-run checklist and Settings re-read this user's git access on. */
const gitAccessChanged = (userId: string) =>
  Effect.gen(function* () {
    const events = yield* UserEvents;
    yield* events.changed(userId, "git-access");
  });

/** The calling user's git access: mode, their key (public half), the bridge's presence. */
const gitAccessView = () =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const gitAccess = yield* UserGitAccessRepo;
    const keys = yield* MendKeys;
    const bridge = yield* AgentBridge;
    const mode = (yield* gitAccess.mode(caller.user.id)) ?? "mend-key";
    const key = yield* keys.read(caller.user.id, caller.user.email).pipe(Effect.orDie);
    const bridgeStatus = yield* bridge.status(caller.user.id);
    return new GitAccessView({
      mode,
      key:
        key === null
          ? new GitKeyView({ exists: false, publicKey: null, fingerprint: null })
          : new GitKeyView({
              exists: true,
              publicKey: key.publicKey,
              fingerprint: key.fingerprint,
            }),
      bridge: new GitBridgeStatusView(bridgeStatus),
    });
  });
