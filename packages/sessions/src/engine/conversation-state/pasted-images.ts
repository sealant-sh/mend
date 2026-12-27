import * as path from "node:path";

import {
  type SessionNotFoundError,
  type ProjectNotFoundError,
  HarnessLayoutsRepo,
  SessionsRepo,
  ProjectRepositories,
} from "@mend/db";
import { type SessionId, SealantWorkspaceId, WorktreeId } from "@mend/domain";
import { type Session } from "@mend/domain/workbench";
import { type SealantPlatformError, type WorkspaceRef } from "@mend/sealant";
import { harnessHomePathOf, sessionStatePathOf } from "@mend/store";
import { Cause, Effect, Context, Layer, Option } from "effect";

import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import {
  storePastedImage as storePastedImageOnHost,
  checkPastedImage,
  claimKeptPastedImage,
  keepPastedImage,
  keptPastedImages,
  KEPT_PASTED_IMAGES_DIR,
  workspacePasteNonce,
  pastedImagePlacement,
  PastedImageError,
  type PastedImageMediaType,
} from "../../pasted-images.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { type SessionNotLiveError } from "../errors.ts";
import { type PersonExec } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { type LaunchRefusedError, type LaunchStepFailedError } from "../refusals.ts";

/** What a paste answers: the path the composer puts in the words, the format, the size. */
export interface StoredImage {
  readonly path: string;
  readonly mediaType: PastedImageMediaType;
  readonly bytes: number;
}

/** The images a person pastes into a session, and those Mend keeps for its next workspace. */
export interface PastedImagesShape {
  /**
   * Store a pasted image where the session's agent reads it. Co-located: the mounted harness home
   * on this machine. Capture mode: the live workspace's own, through exec, as the sender in a
   * person executor (docs/adr/0016). With no live workspace, while a resume of the conversation is
   * under way here (SLNT-1669), Mend keeps the image and answers the path it will have; the resumed
   * agent's launch places it before the agent takes any turn (`placeKept`). Otherwise
   * `SessionNotLiveError`.
   */
  readonly store: (
    sessionId: SessionId,
    bytes: Uint8Array,
    sender: string,
  ) => Effect.Effect<
    StoredImage,
    | SessionNotFoundError
    | ProjectNotFoundError
    | PastedImageError
    | SealantPlatformError
    | SessionNotLiveError
    | LaunchRefusedError
    | LaunchStepFailedError
  >;
  /**
   * Place every image kept for the session into its live workspace, each once, at the path its
   * paste answered. Run before a newly launched agent is sent any turn, so a message naming the
   * image never reaches the agent before the file. An image that could not be placed stays kept
   * for the next workspace; nothing live, nothing placed.
   */
  readonly placeKept: (sessionId: SessionId) => Effect.Effect<void>;
}

type PastedImagesDeps =
  | SessionsRepo
  | ProjectRepositories
  | HarnessLayoutsRepo
  | SessionPrincipals
  | SessionGates
  | ExecutorIdentity
  | ExecutorLayouts
  | WorkspaceFiles;

type PastedImagesLayerDeps =
  | Exclude<
      PastedImagesDeps,
      SessionPrincipals | SessionGates | ExecutorIdentity | ExecutorLayouts | WorkspaceFiles
    >
  | Layer.Services<typeof SessionPrincipals.layer>
  | Layer.Services<typeof SessionGates.layer>
  | Layer.Services<typeof ExecutorIdentity.layer>
  | Layer.Services<typeof ExecutorLayouts.layer>
  | Layer.Services<typeof WorkspaceFiles.layer>;

/** The images a person pastes into a session, and those Mend keeps for its next workspace (SLNT-1669). */
export class PastedImages extends Context.Service<PastedImages, PastedImagesShape>()(
  "@mend/sessions/engine/conversation-state/PastedImages",
) {
  static readonly make: Effect.Effect<PastedImagesShape, never, PastedImagesDeps> = Effect.gen(
    function* () {
      const sessions = yield* SessionsRepo;
      const projectRepositories = yield* ProjectRepositories;
      const harnessLayouts = yield* HarnessLayoutsRepo;
      const { capture } = yield* SessionPrincipals;
      const { conversationStarting, stoppedDuringLaunch, stopUnderWay } = yield* SessionGates;
      const { executorLaunchIdOf } = yield* ExecutorIdentity;
      const { layoutSteps } = yield* ExecutorLayouts;
      const { workspaceForSupportingProcess, writeWorkspaceFiles } = yield* WorkspaceFiles;

      const keptRootOf = Effect.fnUntraced(function* (session: Session) {
        const repository = yield* projectRepositories.firstOf(session.projectId);
        return path.join(
          sessionStatePathOf(repository.storePath, session.id),
          KEPT_PASTED_IMAGES_DIR,
        );
      });

      /**
       * Write one image into the live workspace. `sender` set: in a person executor the write runs
       * as them, their user and home ensured first, with a Mend token of this write's own that
       * redeems its pickup and nothing else, revoked when the write ends on any path and lapsing
       * on its own soon after (mend#615 reviews 2 and 3); in a shared one, as root. Its place: a
       * kept image's is the one its paste answered (`kept`); a live paste's follows the executor,
       * the sender's saved directory where it runs per person, else the harness home's `paste/`.
       * `sender` null: the harness home's `paste/`, as root.
       */
      const placeInWorkspace = (
        session: Session,
        workspace: WorkspaceRef,
        image: { readonly name: string; readonly bytes: Uint8Array },
        sender: string | null,
        kept: boolean,
      ) =>
        Effect.scoped(
          Effect.gen(function* () {
            const home =
              sender === null
                ? null
                : yield* layoutSteps.homeForWrite({
                    workspace,
                    launchId: yield* executorLaunchIdOf(
                      session,
                      SealantWorkspaceId.make(workspace.id),
                    ),
                    accountId: sender,
                    sessionId: session.id,
                    worktreeId: session.worktreeId,
                  });
            const as: PersonExec | undefined =
              home === null
                ? undefined
                : {
                    person: home.identity,
                    user: home.user,
                    sessionId: session.id,
                    places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, home.identity),
                    tokenFile: home.tokenFile,
                  };
            const placed = pastedImagePlacement(
              image.name,
              kept || as !== undefined ? sender : null,
            );
            yield* writeWorkspaceFiles(
              session,
              workspace,
              [{ path: placed.path, bytes: image.bytes, within: placed.within }],
              "workspace-files",
              as,
            ).pipe(
              Effect.mapError(
                (error) =>
                  new PastedImageError({
                    reason: "write-failed",
                    message: `Could not place the image in the workspace: ${error.message}`,
                  }),
              ),
            );
            return placed.path;
          }),
        );

      /**
       * A resume of the session's conversation is under way here, and no Stop has cancelled it: the
       * same test that keeps a message for the resumed agent (`ConversationMessages`, SLNT-1666).
       */
      const resumeUnderWay = (session: Session) =>
        session.settledAt !== null &&
        conversationStarting(session.id) &&
        !stoppedDuringLaunch(session.id) &&
        !stopUnderWay(session.id);

      /**
       * Whose saved directory a kept image goes into, decided before the workspace exists: the
       * sender's when the worktree runs per person, which it never stops doing (decision 14);
       * otherwise the harness home's `paste/`.
       */
      const keptPersonOf = Effect.fnUntraced(function* (session: Session, sender: string) {
        if (!layoutSteps.personPossible()) return null;
        const worktree = yield* harnessLayouts.worktreeLayout(WorktreeId.make(session.worktreeId));
        return worktree.layout === "person" ? sender : null;
      });

      const placeKept: PastedImagesShape["placeKept"] = (sessionId) =>
        Effect.gen(function* () {
          if (capture === null) return;
          const session = yield* sessions.byId(sessionId);
          const root = yield* keptRootOf(session);
          const kept = yield* keptPastedImages(root);
          if (kept.length === 0) return;
          const live = yield* workspaceForSupportingProcess(session).pipe(
            Effect.map(Option.some),
            Effect.catchTag("SessionNotLiveError", () => Effect.succeedNone),
          );
          if (Option.isNone(live)) return;
          for (const image of kept) {
            const claimed = yield* claimKeptPastedImage(root, image);
            if (claimed === null) continue;
            const placed = yield* placeInWorkspace(
              session,
              live.value,
              { name: image.name, bytes: claimed.bytes },
              image.person,
              true,
            ).pipe(Effect.exit);
            yield* claimed.release(placed._tag === "Success");
            if (placed._tag === "Failure")
              yield* Effect.logWarning(
                "session engine: a kept pasted image was not placed in the workspace; kept for the next one",
              ).pipe(
                Effect.annotateLogs({
                  sessionId,
                  image: image.name,
                  cause: Cause.pretty(placed.cause),
                }),
              );
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("session engine: kept pasted images were not placed; skipped").pipe(
              Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
            ),
          ),
          Effect.withSpan("SessionEngine.placeKeptPastedImages", { attributes: { sessionId } }),
        );

      const store: PastedImagesShape["store"] = Effect.fnUntraced(
        function* (sessionId, bytes, sender) {
          const session = yield* sessions.byId(sessionId);
          if (capture === null) {
            const repository = yield* projectRepositories.firstOf(session.projectId);
            const stored = yield* storePastedImageOnHost(
              harnessHomePathOf(repository.storePath, session.id),
              bytes,
            );
            return { path: stored.path, mediaType: stored.mediaType, bytes: stored.bytes };
          }
          const checked = yield* checkPastedImage(bytes, { nonce: workspacePasteNonce() });
          const live = yield* workspaceForSupportingProcess(session).pipe(
            Effect.map(Option.some),
            Effect.catchTag("SessionNotLiveError", (notLive) =>
              resumeUnderWay(session) ? Effect.succeedNone : Effect.fail(notLive),
            ),
          );
          if (Option.isSome(live)) {
            const placed = yield* placeInWorkspace(
              session,
              live.value,
              { name: checked.name, bytes },
              sender,
              false,
            );
            return { path: placed, mediaType: checked.mediaType, bytes: bytes.byteLength };
          }
          // The resume's workspace isn't up: Mend keeps the image, and its launch places it before
          // the agent takes the message naming it (SLNT-1669).
          const person = yield* keptPersonOf(session, sender);
          yield* keepPastedImage(yield* keptRootOf(session), { name: checked.name, person }, bytes);
          // A workspace that came up meanwhile may have had its kept images placed already: this one
          // goes in now. Each image is claimed once, so one the launch placed is not placed again.
          yield* placeKept(session.id);
          return {
            path: pastedImagePlacement(checked.name, person).path,
            mediaType: checked.mediaType,
            bytes: bytes.byteLength,
          };
        },
      );

      return PastedImages.of({ store, placeKept });
    },
  );

  static readonly layerNoDeps: Layer.Layer<PastedImages, never, PastedImagesDeps> = Layer.effect(
    this,
    this.make,
  );

  static readonly layer: Layer.Layer<PastedImages, never, PastedImagesLayerDeps> = memoizedLayer(
    () =>
      this.layerNoDeps.pipe(
        Layer.provide(
          Layer.mergeAll(
            SessionPrincipals.layer,
            SessionGates.layer,
            ExecutorIdentity.layer,
            ExecutorLayouts.layer,
            WorkspaceFiles.layer,
          ),
        ),
      ),
  );
}
