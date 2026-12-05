import * as fs from "node:fs";
import * as path from "node:path";

import { redactRepositoryUrl } from "@mend/domain/workbench";
import { Clock, Effect, Layer } from "effect";
import * as Context from "effect/Context";

import { readOnceMoreOverHttp1 } from "./git-auth.ts";
import { git, GitError } from "./git.ts";
import {
  type AdmittedHandoff,
  type AdmitHandoffOptions,
  admitHandoff as admitHandoffIn,
  type HandoffFileOverBudgetError,
  type HandoffRefusedError,
  sweepHandoffQuarantines as sweepQuarantinesUnder,
} from "./handoff.ts";
import {
  type BundleEmptyError,
  type BundleInput,
  type BundleTooLargeError,
  type ChangeBundle,
  createChangeBundle,
  type InvalidBranchError,
  landedRefOf,
  type LandingCommit,
  type ProbeInput,
  probeRemoteBranch,
  pushBranch,
  type PushInput,
  type Pushed,
  type PushRefusedError,
  type RemoteBranchState,
  writeLandingCommit,
} from "./landing.ts";
import { refuseRemoteCredentials } from "./remote-credentials.ts";
import { gitRemoteEnvironment, type GitRemoteEnvironment } from "./remote-operation-env.ts";
import { StoreConfig } from "./store.ts";
import {
  type ReferenceClone,
  ReferenceCloneError,
  type StoreLandingCommitInput,
  knownBaseSha,
  sha,
} from "./store.ts";

/** What the store exchanges with remotes: reference clones, pushes, probes, bundles, landing commits and handed-off bundles. */
export interface StoreRemotesShape {
  /**
   * Clone `source` shallow into `directory` (relative to the store root) as read-only source
   * material (plan §17, decided 2026-08-01). References belong to an organization, so callers
   * pass `referenceDirectory(organizationId, referenceId)`. `ref` pins a branch or tag; null
   * follows the remote's default branch. A working clone, not bare — the point is an agent
   * reading files.
   */
  readonly cloneReference: (
    directory: string,
    source: string,
    ref: string | null,
    remoteEnv: GitRemoteEnvironment,
  ) => Effect.Effect<ReferenceClone, ReferenceCloneError>;
  /** Re-fetch the pinned ref (or the clone's branch) shallow and hard-reset to it. */
  readonly refreshReference: (
    clonePath: string,
    ref: string | null,
    remoteEnv: GitRemoteEnvironment,
  ) => Effect.Effect<ReferenceClone, GitError>;
  /** Delete the clone directory. Selection rows are the caller's concern. */
  readonly removeReference: (clonePath: string) => Effect.Effect<void>;
  /**
   * Landing step 2 (docs/adr/0007-landing.md) in the project store: Mend's commit of the
   * checkpoint's tree, parented by `planLanding` on the last landing and the agent's head, or
   * nothing when an existing commit already is what lands. The session's branch never moves:
   * the landed head is kept under `refs/mend/landed/<worktree>` when `keepFor` names one.
   * `commit-tree` and `update-ref` in the bare store only, so the worktree's files, index and
   * HEAD file are never touched.
   */
  readonly landingCommit: (
    storePath: string,
    input: StoreLandingCommitInput,
  ) => Effect.Effect<LandingCommit, GitError>;
  /** Landing step 3: fast-forward-only push; a refusal is typed and in the remote's words. */
  readonly push: (
    storePath: string,
    input: PushInput,
  ) => Effect.Effect<Pushed, GitError | InvalidBranchError | PushRefusedError>;
  /** Origin's branch against a local commit: "origin has moved", "the landed commit is on origin". */
  readonly probeRemote: (
    storePath: string,
    input: ProbeInput,
  ) => Effect.Effect<RemoteBranchState, GitError | InvalidBranchError>;
  /** A git bundle of `base..tip` naming the branch, for `mend pull`; refused over the limit. */
  readonly bundle: (
    storePath: string,
    input: BundleInput,
  ) => Effect.Effect<
    ChangeBundle,
    GitError | InvalidBranchError | BundleTooLargeError | BundleEmptyError
  >;
  readonly admitHandoff: (
    storePath: string,
    defaultBranch: string,
    bundle: Uint8Array,
    options: AdmitHandoffOptions,
  ) => Effect.Effect<AdmittedHandoff, HandoffRefusedError | HandoffFileOverBudgetError | GitError>;
  readonly sweepHandoffQuarantines: () => Effect.Effect<ReadonlyArray<string>>;
}

/** What the store exchanges with remotes: reference clones, pushes, probes, bundles, landing commits and handed-off bundles. */
export class StoreRemotes extends Context.Service<StoreRemotes, StoreRemotesShape>()(
  "@mend/store/StoreRemotes",
) {
  static readonly make: Effect.Effect<StoreRemotesShape, never, StoreConfig> = Effect.gen(
    function* () {
      const config = yield* StoreConfig;

      const quarantineRoot = path.join(config.root, "tmp");

      // `_organizations/` cannot collide with a project dir: project stores are ids or names
      // that went through the API's name check, which rejects a leading underscore.
      const cloneReference = Effect.fn("StoreRemotes.cloneReference")(function* (
        directory: string,
        source: string,
        ref: string | null,
        remoteEnv: GitRemoteEnvironment,
      ) {
        const clonePath = path.join(config.root, directory);
        const referencesRoot = path.dirname(clonePath);
        const name = path.basename(clonePath);
        const attempt = Effect.gen(function* () {
          yield* Effect.promise(() => fs.promises.mkdir(referencesRoot, { recursive: true }));
          const env = yield* gitRemoteEnvironment(remoteEnv, {
            direction: "clone",
            remote: source,
            env: {},
            cwd: referencesRoot,
            destinationPath: clonePath,
            cloneKind: "checkout",
          });
          yield* readOnceMoreOverHttp1(
            (http) =>
              git(
                [
                  ...http,
                  "clone",
                  "--depth",
                  "1",
                  ...(ref === null ? [] : ["--branch", ref]),
                  "--",
                  source,
                  clonePath,
                ],
                referencesRoot,
                env,
              ),
            (error) => error.stderr,
          );
          const head = yield* git(["rev-parse", "HEAD"], clonePath);
          return { path: clonePath, headSha: sha(head) };
        });
        return yield* attempt.pipe(
          Effect.catch((cause) =>
            Effect.fail(
              new ReferenceCloneError({ name, source: redactRepositoryUrl(source), cause }),
            ),
          ),
        );
      }, Effect.scoped);

      const refreshReference = Effect.fn("StoreRemotes.refreshReference")(function* (
        clonePath: string,
        ref: string | null,
        remoteEnv: GitRemoteEnvironment,
      ) {
        // No pin = follow whatever branch the clone is on. FETCH_HEAD + hard
        // reset handles branches and tags uniformly, force-pushes included —
        // a reference clone has no local work to protect.
        // A reference clone is mounted into co-located workspaces, its config included.
        yield* refuseRemoteCredentials(clonePath);
        const target = ref ?? (yield* git(["symbolic-ref", "--short", "HEAD"], clonePath));
        const env = yield* gitRemoteEnvironment(remoteEnv, {
          direction: "read",
          remote: "origin",
          repositoryPath: clonePath,
          env: {},
        });
        yield* readOnceMoreOverHttp1(
          (http) => git([...http, "fetch", "--depth", "1", "origin", target], clonePath, env),
          (error) => error.stderr,
        );
        yield* git(["reset", "--hard", "FETCH_HEAD"], clonePath);
        const head = yield* git(["rev-parse", "HEAD"], clonePath);
        return { path: clonePath, headSha: sha(head) };
      }, Effect.scoped);

      const removeReference = Effect.fn("StoreRemotes.removeReference")(function* (
        clonePath: string,
      ) {
        yield* Effect.promise(() => fs.promises.rm(clonePath, { recursive: true, force: true }));
      });

      const landingCommit = Effect.fn("StoreRemotes.landingCommit")(function* (
        storePath: string,
        input: StoreLandingCommitInput,
      ) {
        const landed = yield* writeLandingCommit(storePath, input);
        if (input.keepFor !== null) {
          // Mend's own namespace, never `refs/heads`: the agent's branch stays where it was.
          yield* git(
            ["update-ref", "-m", "mend: landing", landedRefOf(input.keepFor), landed.head],
            storePath,
          );
        }
        return landed;
      });

      const push = Effect.fn("StoreRemotes.push")(function* (storePath: string, input: PushInput) {
        yield* refuseRemoteCredentials(storePath);
        return yield* pushBranch(storePath, input);
      });

      const probeRemote = Effect.fn("StoreRemotes.probeRemote")(function* (
        storePath: string,
        input: ProbeInput,
      ) {
        yield* refuseRemoteCredentials(storePath);
        return yield* probeRemoteBranch(storePath, input);
      });

      const bundle = Effect.fn("StoreRemotes.bundle")(function* (
        storePath: string,
        input: BundleInput,
      ) {
        return yield* createChangeBundle(storePath, input);
      });

      const admitHandoff: StoreRemotesShape["admitHandoff"] = (
        storePath,
        defaultBranch,
        upload,
        options,
      ) =>
        admitHandoffIn({
          storePath,
          defaultBranch,
          bundle: upload,
          quarantineRoot,
          fileBytes: options.fileBytes,
          defaultTip: knownBaseSha(storePath, defaultBranch).pipe(
            Effect.map((tip): string | null => tip),
            Effect.catch(() => Effect.succeed<string | null>(null)),
          ),
          freshenDefault: options.freshen,
        });

      const sweepHandoffQuarantines: StoreRemotesShape["sweepHandoffQuarantines"] = () =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => sweepQuarantinesUnder(quarantineRoot, now)),
        );

      return StoreRemotes.of({
        cloneReference,
        refreshReference,
        removeReference,
        landingCommit,
        push,
        probeRemote,
        bundle,
        admitHandoff,
        sweepHandoffQuarantines,
      });
    },
  );

  static readonly layer: Layer.Layer<StoreRemotes, never, StoreConfig> = Layer.effect(
    this,
    this.make,
  );
}
