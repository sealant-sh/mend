import { checkoutPlaceOf, checkoutStandingOf } from "@mend/local-git/checkout-read";
import { Effect, FileSystem, Path, type Scope } from "effect";

import type { ChatOnlyReason } from "./report.ts";
import { MirrorSource } from "./source.ts";
import { emptyState, type MirrorState } from "./state.ts";
import {
  holdLock,
  loadState,
  prepareStateDir,
  retireState,
  saveState,
  type StateDir,
  stateDirOf,
} from "./store.ts";

/**
 * Which folders get a copy (ADR 0029, "Which folders get a copy"). The folder's lock is taken
 * into the caller's scope before anything under `<git-dir>/mend/` is read, and kept only when the
 * answer is to copy.
 */

/** How the tool came to drive the session. */
export type AttachedHow = "started" | "loaded" | "resumed" | "joined";

export interface MirrorAttachment {
  readonly localId: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly worktreeId: string | null;
  readonly how: AttachedHow;
  /** Paths the handoff left behind, when `mend acp` started the session from this folder. */
  readonly leftBehind: ReadonlyArray<string>;
}

export type FolderChoice =
  | {
      readonly _tag: "Copy";
      readonly top: string;
      readonly dir: StateDir;
      readonly worktreeId: string;
      readonly state: MirrorState;
    }
  | { readonly _tag: "ChatOnly"; readonly reason: ChatOnlyReason | null };

const chatOnly = (reason: ChatOnlyReason | null): FolderChoice => ({ _tag: "ChatOnly", reason });

export const chooseFolder = (
  attachment: MirrorAttachment,
  options: { readonly enabled: boolean; readonly stamp: string },
): Effect.Effect<
  FolderChoice,
  never,
  FileSystem.FileSystem | Path.Path | MirrorSource | Scope.Scope
> =>
  Effect.gen(function* () {
    if (!options.enabled) return chatOnly(null);
    const worktreeId = attachment.worktreeId;
    if (worktreeId === null) return chatOnly({ _tag: "NoWorktree" });
    const paths = yield* Path.Path;
    const source = yield* MirrorSource;

    // Git runs as its own process and is awaited: nothing here holds up reading the protocol.
    const found = yield* Effect.tryPromise({
      try: (signal) => checkoutPlaceOf(attachment.cwd, signal),
      catch: (cause) =>
        ({ _tag: "not-a-checkout", words: `git could not run · ${String(cause)}` }) as const,
    }).pipe(Effect.catch((refusal) => Effect.succeed(refusal)));
    if (found._tag !== "checkout") return chatOnly({ _tag: "NotACheckout", words: found.words });
    // Paths are the checkout's, from its top: the tool may have opened a folder inside it.
    const { top, gitDir } = found;
    const dir = stateDirOf(paths, gitDir);

    const busy = yield* holdLock(dir).pipe(
      Effect.as(null),
      Effect.catchTag("MirrorBusy", (error) => Effect.succeed(error.holder)),
    );
    if (busy !== null) return chatOnly({ _tag: "Busy", holder: busy });

    const fresh = (server: string, from: MirrorState["from"], neverCopied: ReadonlyArray<string>) =>
      emptyState({
        server,
        sessionId: attachment.sessionId,
        worktreeId,
        from,
        neverCopied,
      });

    const chosen = Effect.gen(function* () {
      const server = yield* source.server;
      yield* prepareStateDir(dir);
      const loaded = yield* loadState(dir, options.stamp);
      if (
        loaded._tag === "Loaded" &&
        loaded.state.sessionId === attachment.sessionId &&
        loaded.state.worktreeId === worktreeId &&
        loaded.state.server === server
      )
        return { _tag: "Copy", top, dir, worktreeId, state: loaded.state } satisfies FolderChoice;

      const start = (state: MirrorState) =>
        Effect.gen(function* () {
          if (loaded._tag === "Loaded") yield* retireState(dir, options.stamp);
          yield* saveState(dir, state);
          return { _tag: "Copy", top, dir, worktreeId, state } satisfies FolderChoice;
        });

      if (attachment.how === "started")
        return yield* start(fresh(server, "start", attachment.leftBehind));

      // A session this folder did not start: only a clean checkout of its base commit.
      const baseSha = yield* source.baseSha(worktreeId).pipe(
        Effect.map((sha) => ({ _tag: "Sha", sha }) as const),
        Effect.catchTags({
          WorktreeGone: () => Effect.succeed({ _tag: "Gone" } as const),
          SourceUnavailable: (error) =>
            Effect.succeed({ _tag: "Unavailable", message: error.message } as const),
        }),
      );
      if (baseSha._tag === "Gone") return chatOnly({ _tag: "WorktreeGone" });
      if (baseSha._tag === "Unavailable")
        return chatOnly({ _tag: "Unreadable", words: baseSha.message });
      const standing = yield* Effect.tryPromise({
        try: (signal) => checkoutStandingOf(top, signal),
        catch: (cause) =>
          ({ _tag: "refused", words: `git could not run · ${String(cause)}` }) as const,
      }).pipe(Effect.catch((refusal) => Effect.succeed(refusal)));
      if ("_tag" in standing) return chatOnly({ _tag: "NotACheckout", words: standing.words });
      if (!standing.clean || standing.head !== baseSha.sha)
        return chatOnly({
          _tag: "FolderMismatch",
          baseSha: baseSha.sha,
          head: standing.head,
          clean: standing.clean,
        });
      return yield* start(fresh(server, "base", []));
    });

    return yield* chosen.pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          Effect.succeed(chatOnly({ _tag: "Unreadable", words: error.message })),
        SourceUnavailable: (error) =>
          Effect.succeed(chatOnly({ _tag: "Unreadable", words: error.message })),
      }),
    );
  });
