/**
 * The person layout's platform surface (docs/adr/0016), passed through to sealant's SDK (0.39): the
 * image's per-person capability before create (`workspaces.inspectImage`), processes as a user
 * (`withProcessUser`, in the client), one person's logins per home of a running executor
 * (`workspace.credentials`), and a person's dotfiles applied as them (`workspace.dotfiles`). Mend
 * names people by their Mend account; sealant by their Sealant user, which the identity mapping
 * answers from Mend's own table.
 */
import { workspaceImagePackages, type WorkspaceImage } from "@mend/domain";
import { loginChoiceOf } from "@mend/domain/default-login";
import type {
  CreateOptions,
  Harness,
  WorkspaceCredentialHome,
  WorkspaceCredentialPlacementReceipt,
  WorkspaceImageInspection,
  WorkspaceImagePersonLayout,
  SealantFeatures,
  WorkspaceProcessUserCapability,
} from "@sealant/sdk";
import { Cache, Clock, Duration, Effect, Equal, Exit, Hash, Option } from "effect";

import { SealantClients, type SealantPlatformServices } from "./client.ts";
import { SealantPlatformError } from "./errors.ts";
import {
  type HeldHome,
  type ImageLayoutReport,
  LOGIN_PROVIDERS,
  type LoginProvider,
  type PersonLayoutPlatformShape,
  type PersonLogin,
  type PersonLoginTokenState,
  type PlacedLogin,
  type PlacedLogins,
  UNKNOWN_IMAGE_REPORT,
} from "./person-layout-model.ts";
import { SealantRuns } from "./platform-runs.ts";
import { SealantWorkspaceAccess } from "./platform-workspace-access.ts";
import { SealantWorkspaces } from "./platform-workspaces.ts";

/**
 * How long a write or release of a home's logins may take: Mend holds that person's lock across
 * it, so a call sealant never answers must not hold their next start for the transport's own minutes.
 */
const CREDENTIALS_CALL_TIMEOUT = Duration.seconds(30);

/** `call`, bounded by `CREDENTIALS_CALL_TIMEOUT`, failing with words when sealant does not answer. */
/** How long one `sshAsRoot` may take before it counts as not done (and is tried again). */
export const SSH_USER_CALL_TIMEOUT = Duration.seconds(5);

const boundedCall = <A>(what: string, home: string, run: Effect.Effect<A, SealantPlatformError>) =>
  run.pipe(
    Effect.timeoutOrElse({
      duration: CREDENTIALS_CALL_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new SealantPlatformError({
            code: "credentials_timeout",
            status: null,
            message: `Sealant did not answer the ${what} of ${home}'s logins within 30 s; nothing is taken as done`,
            cause: null,
          }),
        ),
    }),
  );

/** The words a refusal line names for each of sealant's stable codes; an unknown code as it is. */
const MISSING_WORDS: Readonly<Record<string, string>> = {
  sudo: "no sudo",
  "setuid-sudo": "no sudo",
  useradd: "no useradd",
  setfacl: "no setfacl",
  setpriv: "no setpriv",
  acl: "no ACLs on /workspace",
  sealantd: "its sealantd cannot run processes as a user",
  "exec.user": "its sealantd cannot run processes as a user",
  "dotfiles.user": "its sealantd cannot run processes as a user",
  "restore.owner_map": "its sealantd cannot run processes as a user",
  "reserved-ids": "a uid or gid in 40000–49999 is taken in this image",
};

/** sealant's per-person capability, as the layout decision reads it (decision 1). */
export const imageLayoutReportOf = (inspection: WorkspaceImageInspection): ImageLayoutReport => {
  const layout: WorkspaceImagePersonLayout = inspection.personLayout;
  return {
    digest: inspection.image?.digest ?? null,
    runtime: layout.runtime,
    person: layout.status === "supported" ? true : layout.status === "unsupported" ? false : null,
    missing: [...new Set(layout.missing.map((code) => MISSING_WORDS[code] ?? code))],
  };
};

/**
 * The source an image question names. `workspaces.imageKey` and `workspaces.inspectImage` build
 * the whole create request, which refuses options without exactly one source, though neither
 * reads it: the key leaves the sources out, and sealant's plan reads only whether the source is a
 * mount (its `safe.directory` step). The layout is decided only for a capture-mode launch, whose
 * create is capture-sourced, so the question names a capture source too. Its endpoint reaches
 * sealant in the inspected spec and is never dialled; its token never leaves this process
 * (`inspectImage` sends the spec alone, never `captureToken`).
 */
export const IMAGE_QUESTION_SOURCE = {
  kind: "capture",
  endpoint: "https://image-question.mend.invalid",
  token: "never-sent",
} as const satisfies CreateOptions["source"];

/**
 * The image-shaping part of a create, as the engine's create asks for the same image, with the
 * source an image question names (`IMAGE_QUESTION_SOURCE`).
 */
export const imageCreateOptionsOf = (image: WorkspaceImage, harness: Harness): CreateOptions => ({
  source: IMAGE_QUESTION_SOURCE,
  harness,
  ...(image.mode === "custom" ? { baseImage: image.baseImage } : { os: image.os }),
  ...(image.mode === "family" && image.shell !== "bash" ? { shell: image.shell } : {}),
  packages: workspaceImagePackages(image),
  services: image.services,
});

const metadataNumber = (
  metadata: Readonly<Record<string, unknown>>,
  key: string,
): number | null => {
  const value = metadata[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
};

/** The connected account whose login a provider's file in a home is made from. */
const ACCOUNT_PROVIDER_OF: Readonly<Record<LoginProvider, string>> = {
  claude: "claude",
  codex: "codex",
  github: "github",
  antigravity: "antigravity",
  pi: "codex",
  opencode: "codex",
};

/**
 * The login each provider's process reads in a home, from sealant's receipts. A provider holds one
 * placement, except Claude, whose keys sit beside its subscription's file: there the receipt of
 * the person's chosen account (`chosen`, the one a put of `true` writes) decides, and without it
 * the provider is left out.
 */
export const placedLoginsOf = (
  receipts: ReadonlyArray<WorkspaceCredentialPlacementReceipt>,
  chosen: (accountProvider: string) => string | null = () => null,
): PlacedLogins => {
  const placed: Partial<Record<LoginProvider, PlacedLogin>> = {};
  for (const provider of LOGIN_PROVIDERS) {
    const held = receipts.filter((receipt) => receipt.provider === provider);
    const receipt =
      held.length === 1
        ? held[0]
        : held.find((one) => one.accountId === chosen(ACCOUNT_PROVIDER_OF[provider]));
    if (receipt !== undefined) {
      // Only a subscription's own native model list is authoritative. A key can point elsewhere.
      placed[provider] =
        receipt.login.kind === "subscription" &&
        (provider === "codex" || provider === "antigravity")
          ? { ...receipt.login, connectedAccountId: receipt.accountId }
          : receipt.login;
    }
  }
  return placed;
};

/** Whether some provider holds more than one placement in a home, so the receipts alone cannot tell. */
const receiptsAmbiguous = (receipts: ReadonlyArray<WorkspaceCredentialPlacementReceipt>) =>
  new Set(receipts.map((receipt) => receipt.provider)).size < receipts.length;

/** A home as `GET` lists it, with the providers whose logins sealant keeps there. */
export const heldHomeOf = (
  home: WorkspaceCredentialHome,
  /** The control plane reports `credentialPlacements`: its receipts say what each login spends. */
  receipts: boolean,
): HeldHome => ({
  home: home.home,
  onBehalfOf: home.onBehalfOf,
  providers: LOGIN_PROVIDERS.filter(
    (provider: LoginProvider) =>
      home.accounts[provider] !== undefined ||
      home.placements?.some((receipt) => receipt.provider === provider) === true,
  ),
  placed: receipts ? placedLoginsOf(home.placements ?? []) : {},
});

/**
 * How long an answer about an image is kept before sealant is asked again: a capability changes only
 * with a new build (a new digest), so a yes or a no lasts a day; an unknown (nothing built yet)
 * ten minutes, so a build that lands is seen soon.
 */
const IMAGE_ANSWER_MS = 24 * 60 * 60_000;
const UNKNOWN_IMAGE_ANSWER_MS = 10 * 60_000;
const IMAGE_ANSWERS = 512;
/** How many accounts' person bindings are kept; one evicted is asked again, which sealant answers the same. */
const PERSON_BINDINGS = 4096;

/** An image question, the same question for one owner and one image key whatever its options. */
class ImageQuestion implements Equal.Equal {
  readonly ownerUserId: string;
  readonly imageKey: string;
  readonly options: CreateOptions;
  constructor(ownerUserId: string, imageKey: string, options: CreateOptions) {
    this.ownerUserId = ownerUserId;
    this.imageKey = imageKey;
    this.options = options;
  }
  [Equal.symbol](that: Equal.Equal): boolean {
    return (
      that instanceof ImageQuestion &&
      that.ownerUserId === this.ownerUserId &&
      that.imageKey === this.imageKey
    );
  }
  [Hash.symbol](): number {
    return Hash.string(`${this.ownerUserId}\u0000${this.imageKey}`);
  }
}

/** An account's person binding, the same question for one account whatever its uid and home. */
class PersonBindingQuestion implements Equal.Equal {
  readonly accountId: string;
  readonly uid: number;
  readonly home: string;
  constructor(accountId: string, uid: number, home: string) {
    this.accountId = accountId;
    this.uid = uid;
    this.home = home;
  }
  [Equal.symbol](that: Equal.Equal): boolean {
    return that instanceof PersonBindingQuestion && that.accountId === this.accountId;
  }
  [Hash.symbol](): number {
    return Hash.string(this.accountId);
  }
}

/** How long the control plane's answer about itself is kept: an upgrade is seen within it. */
const CONTROL_PLANE_ANSWER_MS = 5 * 60_000;
/** How long an unreadable answer is kept before the control plane is asked again. */
const CONTROL_PLANE_FAILURE_MS = 15_000;

const PERSON_LAYOUT_FEATURES = [
  "processUserRoutes",
  "dotfilesApply",
  "credentialsPartialPut",
  "credentialsPiOpencode",
  "captureOwnerMap",
  "kubernetesPersonLayout",
] as const satisfies ReadonlyArray<keyof SealantFeatures>;

/** The first sealant that reports every feature in `PERSON_LAYOUT_FEATURES`. */
const PERSON_LAYOUT_CORE_VERSION = "0.40.0";

/**
 * Why a control plane cannot run the person layout, in the words a refusal names, or null when it
 * reports every feature the layout uses.
 */
export const controlPlaneObstacleOf = (features: SealantFeatures): string | null =>
  PERSON_LAYOUT_FEATURES.every((feature) => features[feature])
    ? null
    : `the Sealant control plane does not report what per-person users need, which Sealant ${PERSON_LAYOUT_CORE_VERSION} or later does`;

/**
 * sealant runs a workspace's SSH sessions as its owner's user (`features.workspaceSshUser`,
 * sealant#348); a control plane from before it reports false.
 */
export const runsSshAsUser = (features: SealantFeatures): boolean => features.workspaceSshUser;

/** sealant binds a user's person (`features.personBinding`, sealant#348). */
export const bindsPersons = (features: SealantFeatures): boolean => features.personBinding;

/** How long a refused person binding is kept before sealant is asked again. */
const BINDING_REFUSED_MS = 5 * 60_000;

/** The workspace's own answer (`workspace.processUser()`), as a prepare's missing words. */
export const workspaceProcessUserObstacleOf = (
  capability: WorkspaceProcessUserCapability,
): string | null =>
  capability === "supported"
    ? null
    : capability === "unsupported"
      ? "its sealantd cannot run processes as a user"
      : "Sealant could not say whether this workspace runs processes as a user";
/** The control plane could not be asked: unknown is no, for a layout every process depends on. */
export const CONTROL_PLANE_UNREADABLE =
  "the Sealant control plane could not be asked whether it runs processes as a user";

/** `PersonLayoutPlatform`'s pieces, each passed through to sealant's SDK (`PersonLayoutPlatform.layer`). */
export const makePersonLayoutPlatform: Effect.Effect<
  PersonLayoutPlatformShape,
  never,
  SealantClients | SealantPlatformServices
> = Effect.gen(function* () {
  const clients = yield* SealantClients;
  // Every verb about a workspace goes through the client the server reaches the platform
  // through, by the workspace's id: as its principal, under the server's caller rule.
  const sealantWorkspaces = yield* SealantWorkspaces;
  const sealantWorkspaceAccess = yield* SealantWorkspaceAccess;
  const sealantRuns = yield* SealantRuns;
  /**
   * sealant's answer per image key, kept (sealant: "call `inspectImage` only for a key you have not
   * seen"): at most one call per image while the answer lasts, concurrent asks for one image
   * share that call, and Mend's own record of what a prepare found wins over it from the first
   * launch on (decision 1). An unknown answer is asked again sooner than a known one.
   */
  const answers = yield* Cache.makeWith(
    (question: ImageQuestion) =>
      clients.inspectImage(question.ownerUserId, question.options).pipe(
        Effect.map(imageLayoutReportOf),
        // Unknown, never a refusal: the launch runs shared and its prepare records the answer.
        Effect.catch((error) =>
          Effect.logWarning("person layout: the image's capability was not read").pipe(
            Effect.annotateLogs({ message: error.message }),
            Effect.as(UNKNOWN_IMAGE_REPORT),
          ),
        ),
      ),
    {
      capacity: IMAGE_ANSWERS,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value.person !== null
          ? IMAGE_ANSWER_MS
          : UNKNOWN_IMAGE_ANSWER_MS,
    },
  );

  const imageReport = Effect.fnUntraced(function* (input: {
    readonly ownerUserId: string;
    readonly image: WorkspaceImage;
    readonly harness: Harness;
  }) {
    const options = imageCreateOptionsOf(input.image, input.harness);
    // Options the SDK refuses are a fault of Mend's: said in the log, and the capability is
    // unknown (as a question sealant cannot answer is), never a launch that fails before create.
    const imageKey = yield* clients.imageKey(options).pipe(
      Effect.tapError((error) =>
        Effect.logError("person layout: the image's key was not computed").pipe(
          Effect.annotateLogs({ message: error.message }),
        ),
      ),
      Effect.option,
    );
    if (Option.isNone(imageKey)) return UNKNOWN_IMAGE_REPORT;
    return yield* Cache.get(answers, new ImageQuestion(input.ownerUserId, imageKey.value, options));
  });

  /**
   * Each account's person binding as sealant answered it: kept once made, a refusal a while, an
   * unanswered ask not at all. Concurrent asks for one account share one call.
   */
  const bindings = yield* Cache.makeWith(
    (person: PersonBindingQuestion) =>
      clients
        .bindPerson(person.accountId, {
          id: person.accountId,
          uid: person.uid,
          home: person.home,
        })
        .pipe(
          Effect.timeoutOrElse({
            duration: SSH_USER_CALL_TIMEOUT,
            orElse: () => Effect.succeed("unanswered" as const),
          }),
          Effect.catch((error) =>
            Effect.logWarning("person layout: the person binding was not made").pipe(
              Effect.annotateLogs({ accountId: person.accountId, message: error.message }),
              Effect.as("unanswered" as const),
            ),
          ),
          Effect.tap((bound) =>
            bound === "refused"
              ? // sealant holds another binding for them, or their uid is another user's: an
                // operator must look (docs/adr/0016). Asked again in a while, never overwritten.
                Effect.logWarning(
                  "person layout: sealant refused the person binding: Remote-SSH stays root",
                ).pipe(Effect.annotateLogs({ accountId: person.accountId }))
              : Effect.void,
          ),
        ),
    {
      capacity: PERSON_BINDINGS,
      timeToLive: (exit) =>
        Exit.isFailure(exit)
          ? Duration.zero
          : exit.value === "bound"
            ? Duration.infinity
            : exit.value === "refused"
              ? BINDING_REFUSED_MS
              : Duration.zero,
    },
  );

  let controlPlane: {
    readonly obstacle: string | null;
    /** sealant runs SSH sessions as the owner's user; null when it could not be asked. */
    readonly sshUser: boolean | null;
    /** sealant binds a user's person (`users.bindPerson`); null when it could not be asked. */
    readonly personBinding: boolean | null;
    /** sealant's homes answer placement receipts (`credentialPlacements`). */
    readonly placements: boolean;
    readonly until: number;
  } | null = null;
  const controlPlaneAnswer = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (controlPlane !== null && now < controlPlane.until) return controlPlane;
    const answer = yield* clients.controlPlaneFeatures().pipe(
      Effect.map((features) => ({
        obstacle: controlPlaneObstacleOf(features),
        sshUser: runsSshAsUser(features),
        personBinding: bindsPersons(features),
        placements: features.credentialPlacements,
        until: now + CONTROL_PLANE_ANSWER_MS,
      })),
      Effect.catch((error) =>
        Effect.logWarning("person layout: the control plane's features were not read").pipe(
          Effect.annotateLogs({ message: error.message }),
          Effect.as({
            obstacle: CONTROL_PLANE_UNREADABLE,
            sshUser: null,
            personBinding: null,
            placements: false,
            until: now + CONTROL_PLANE_FAILURE_MS,
          }),
        ),
      ),
    );
    controlPlane = answer;
    return answer;
  });
  const controlPlaneObstacle = controlPlaneAnswer.pipe(Effect.map((answer) => answer.obstacle));

  return {
    controlPlaneObstacle,
    sshUser: controlPlaneAnswer.pipe(Effect.map((answer) => answer.sshUser === true)),
    sshAsOwnerFor: (person) =>
      Effect.gen(function* () {
        const answer = yield* controlPlaneAnswer;
        if (answer.sshUser !== true) return "not-taken" as const;
        if (answer.personBinding !== true) return "unbound" as const;
        const bound = yield* Cache.get(
          bindings,
          new PersonBindingQuestion(person.accountId, person.uid, person.home),
        );
        return bound === "bound" ? ("yes" as const) : ("unbound" as const);
      }).pipe(Effect.withSpan("PersonLayoutPlatform.sshAsOwnerFor")),
    // `workspace.sshAsRoot` (sealant#348), only where sealant said it takes a user.
    sshAsRoot: (workspace) =>
      Effect.gen(function* () {
        // Nothing to set: a sealant that says it takes no SSH user never ran this workspace's
        // sessions as anyone but root.
        if ((yield* controlPlaneAnswer).sshUser === false) return true;
        // sealant takes one, or could not be asked: tried, and only sealant's yes is done. An
        // unreadable answer never clears the obligation.
        return yield* sealantWorkspaces.sshAsRoot(workspace.id).pipe(
          Effect.timeoutOrElse({
            duration: SSH_USER_CALL_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new SealantPlatformError({
                  code: "ssh_user_timeout",
                  status: null,
                  message: "Sealant did not answer within 5 s",
                  cause: null,
                }),
              ),
          }),
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logWarning(
              "person layout: the workspace's SSH sessions were not set back to root",
            ).pipe(
              Effect.annotateLogs({ workspaceId: workspace.id, message: error.message }),
              Effect.as(false),
            ),
          ),
        );
      }).pipe(Effect.withSpan("PersonLayoutPlatform.sshAsRoot")),
    // Asked of sealant by the workspace's id. Unreadable is unknown, which is not a yes.
    workspaceProcessUser: (workspace) =>
      sealantWorkspaces
        .workspaceProcessUser(workspace.id)
        .pipe(Effect.orElseSucceed((): WorkspaceProcessUserCapability => "unknown")),
    // sealant 0.39.0-next.703 (sealant#334, sealantd 0.20.0-next.152): `workspace.dotfiles.apply`.
    dotfilesUser: true,
    // sealant 0.39.0-next.696 (sealant#333): the map rides the capture source, and sealant passes
    // it to sealantd as `SEALANT_CAPTURE_OWNER_MAP` at boot.
    withOwnerMap: (options, map) =>
      options.source?.kind === "capture"
        ? { ...options, source: { ...options.source, ownerMap: map } }
        : options,
    imageReport,
    postCredentials: Effect.fn("PersonLayoutPlatform.postCredentials")(
      function* (workspace, input) {
        const onBehalfOf = yield* clients.sealantUserId(input.onBehalfOf);
        const written = yield* boundedCall(
          "write",
          input.home,
          sealantWorkspaceAccess.putCredentials(workspace.id, {
            home: input.home,
            onBehalfOf,
            ...(input.owner === undefined ? {} : { uid: input.owner.uid, gid: input.owner.gid }),
            ...input.logins,
            ...(input.partial === true ? { partial: true } : {}),
          }),
        );
        const receipts = written.placements ?? [];
        if (receipts.length === 0 || !(yield* controlPlaneAnswer).placements) {
          return { skipped: written.skipped, placed: {} };
        }
        if (!receiptsAmbiguous(receipts)) {
          return { skipped: written.skipped, placed: placedLoginsOf(receipts) };
        }
        // A Claude key beside a subscription, or beside another key: the person's chosen
        // account is the one the put wrote. Unreadable, that provider is left out.
        const accounts = yield* clients
          .connectedAccounts(input.onBehalfOf)
          .list()
          .pipe(Effect.orElseSucceed(() => []));
        const chosen = (accountProvider: string) => {
          const choice = loginChoiceOf(accounts, accountProvider);
          return choice._tag === "chosen" ? choice.account.id : null;
        };
        return { skipped: written.skipped, placed: placedLoginsOf(receipts, chosen) };
      },
    ),
    deleteCredentials: Effect.fnUntraced(function* (workspace, input) {
      yield* boundedCall(
        "release",
        input.home,
        sealantWorkspaceAccess.releaseCredentials(workspace.id, input.home),
      );
    }),
    loginOf: (accountId, provider) =>
      clients
        .connectedAccounts(accountId)
        .list()
        .pipe(
          Effect.map((accounts): PersonLogin => {
            const choice = loginChoiceOf(accounts, provider);
            switch (choice._tag) {
              case "none":
                return { _tag: "missing" };
              case "unchosen":
                return { _tag: "unchosen", count: choice.accounts.length };
              case "chosen":
                return { _tag: choice.account.status === "active" ? "active" : "invalid" };
            }
          }),
          Effect.orElseSucceed((): PersonLogin => ({ _tag: "unreachable" })),
        ),
    loginIsKey: (accountId, provider) =>
      clients
        .connectedAccounts(accountId)
        .list()
        .pipe(
          Effect.map((accounts) => {
            const choice = loginChoiceOf(accounts, provider);
            return choice._tag === "chosen" && choice.account.login?.kind === "api-key";
          }),
          Effect.orElseSucceed(() => false),
        ),
    loginTokenState: (accountId, provider) =>
      clients
        .connectedAccounts(accountId)
        .list()
        .pipe(
          Effect.map((accounts): PersonLoginTokenState | null => {
            const choice = loginChoiceOf(accounts, provider);
            if (choice._tag !== "chosen" || choice.account.status !== "active") return null;
            if (choice.account.login?.kind === "api-key") return null;
            const account = choice.account;
            return {
              revision: account.credentialRevision ?? null,
              refreshedAt: account.lastSyncedAt?.getTime() ?? null,
              accessExpiresAt: metadataNumber(account.metadata, "expiresAt"),
            };
          }),
          Effect.orElseSucceed(() => null),
        ),
    sealantUserOf: (accountId) => clients.sealantUserId(accountId),
    listCredentials: Effect.fnUntraced(function* (workspace) {
      const homes = yield* sealantWorkspaceAccess.listCredentials(workspace.id);
      const receipts =
        homes.some((home) => (home.placements ?? []).length > 0) &&
        (yield* controlPlaneAnswer).placements;
      return homes.map((home) => heldHomeOf(home, receipts));
    }),
    // One pass-through: the archives as Mend resolved them (a repository Mend cloned with
    // the person's own git access, then their synced snapshot), applied as their user.
    applyDotfiles: Effect.fnUntraced(function* (workspace, input) {
      const onBehalfOf = yield* clients.sealantUserId(input.onBehalfOf);
      const applied = yield* sealantWorkspaceAccess.applyDotfiles(workspace.id, {
        onBehalfOf,
        user: input.user.name,
        home: input.home,
        archives: input.archives.map((archive) => ({
          data: archive.data,
          manager: archive.manager,
          bootstrap: archive.bootstrap,
        })),
      });
      if (applied.bootstrap === null) return { bootstrap: null };
      // The bootstrap ends with the apply's run: one wait, however many callers ask how it
      // ended (the start, then the session line). A run that did not complete is the
      // bootstrap's end unobserved, as the SDK's `bootstrap.wait()` reads it.
      const ended = yield* Effect.cached(
        sealantRuns.waitRun(applied.runId).pipe(
          Effect.flatMap((run) =>
            run.status === "completed"
              ? Effect.succeed({ exitCode: run.exitCode ?? -1 })
              : Effect.fail(
                  new SealantPlatformError({
                    code: "dotfiles_failed",
                    status: null,
                    message: `The dotfiles bootstrap did not complete: ${run.errorMessage ?? `its run is ${run.status}`}`,
                    cause: null,
                  }),
                ),
          ),
        ),
      );
      return { bootstrap: { ended } };
    }),
  };
});
