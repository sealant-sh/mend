import {
  type ProjectNotFoundError,
  type SessionNotFoundError,
  ProjectServiceRecipesRepo,
  SessionsRepo,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import {
  type Session,
  type Service,
  resourceTablesSection,
  recipeRefusalLine,
  type ServiceDeclarations,
  type ServiceRecipe,
} from "@mend/domain/workbench";
import { type WorkspaceRef, SealantPlatformError } from "@mend/sealant";
import { Effect, Context, Layer } from "effect";

import { planRecipeStart, type PlannedRecipe, type PlanSetup } from "../../recipe-plan.ts";
import {
  readMendToml,
  EMPTY_MEND_TOML,
  resolveDeclarations,
  type MendTomlFile,
  mendTomlName,
  MEND_TOML,
  type RecipeFileError,
} from "../../recipes.ts";
import { PreviewUrls } from "../../service-launch.ts";
import { SessionRepository } from "../../session-repository.ts";
import { ServiceStartError, SessionNotLiveError } from "../errors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { WorkspaceProvisioning } from "../provisioning.ts";

/** A session's declared Services: its worktree's `mend.toml` and the project's recipes, and the plans and preview addresses they give. */
export interface ServiceRecipesShape {
  readonly previewUrlFor: (
    session: Session,
    service: Service,
    filePreview: string | null,
  ) => Effect.Effect<string | null>;
  readonly recipePlanFrom: (
    session: Session,
    file: MendTomlFile,
    name: string,
  ) => Effect.Effect<
    {
      declared: ServiceDeclarations;
      recipePlan: {
        readonly _tag: "Planned";
        readonly steps: ReadonlyArray<PlannedRecipe>;
        readonly setup: PlanSetup;
      };
      fileName: string;
    },
    ServiceStartError
  >;
  readonly recipePlanOf: (
    session: Session,
    name: string,
  ) => Effect.Effect<
    {
      declared: ServiceDeclarations;
      recipePlan: {
        readonly _tag: "Planned";
        readonly steps: ReadonlyArray<PlannedRecipe>;
        readonly setup: PlanSetup;
      };
      fileName: string;
    },
    ServiceStartError | SealantPlatformError
  >;
  /** The file's `[preview]` Service, as checked against the recipes it may name. */
  readonly filePreviewOf: (session: Session) => Effect.Effect<string | null>;
  readonly listServiceRecipes: (
    sessionId: SessionId,
  ) => Effect.Effect<
    readonly ServiceRecipe[],
    ProjectNotFoundError | SealantPlatformError | RecipeFileError | SessionNotFoundError
  >;
  readonly declarationsOf: (
    session: Session,
  ) => Effect.Effect<
    ServiceDeclarations,
    ProjectNotFoundError | SealantPlatformError | RecipeFileError
  >;
  readonly mendTomlOf: (
    session: Session,
  ) => Effect.Effect<
    MendTomlFile,
    ProjectNotFoundError | SealantPlatformError | SessionNotLiveError | RecipeFileError
  >;
  /**
   * The copy of a session's worktree Mend reads: beside this process when the deployment
   * co-locates it, else the session's live workspace, the only copy capture mode has that
   * includes the agent's latest edit. No live workspace there is a `SessionNotLiveError`.
   */
  readonly worktreeCopyOf: (
    session: Session,
  ) => Effect.Effect<
    | { readonly _tag: "Host"; readonly path: string; readonly workspace?: never }
    | { readonly _tag: "Workspace"; readonly workspace: WorkspaceRef; readonly path?: never },
    ProjectNotFoundError | SealantPlatformError | SessionNotLiveError
  >;
}

/** A session's declared Services: its worktree's `mend.toml` and the project's recipes, and the plans and preview addresses they give. */
export class ServiceRecipes extends Context.Service<ServiceRecipes, ServiceRecipesShape>()(
  "@mend/sessions/engine/workspace-services/ServiceRecipes",
) {
  static readonly make: Effect.Effect<
    ServiceRecipesShape,
    never,
    | PreviewUrls
    | SessionsRepo
    | ProjectServiceRecipesRepo
    | SessionRepository
    | WorkspaceProvisioning
  > = Effect.gen(function* () {
    const previewUrls = yield* PreviewUrls;
    const sessions = yield* SessionsRepo;
    const projectRecipes = yield* ProjectServiceRecipesRepo;
    const sessionRepo = yield* SessionRepository;
    const { workspaceForSupportingProcess, readWorkspaceMendToml } = yield* WorkspaceProvisioning;

    /**
     * The copy of a session's worktree Mend reads: beside this process when the deployment
     * co-locates it, else the session's live workspace, the only copy capture mode has that
     * includes the agent's latest edit. No live workspace there is a `SessionNotLiveError`.
     */
    const worktreeCopyOf = Effect.fnUntraced(function* (session: Session) {
      const mount = yield* sessionRepo.worktreeMount(session.projectId, session.worktree);
      if (mount !== undefined) return { _tag: "Host", path: mount } as const;
      return {
        _tag: "Workspace",
        workspace: yield* workspaceForSupportingProcess(session),
      } as const;
    });

    const mendTomlOf = Effect.fnUntraced(function* (session: Session) {
      const copy = yield* worktreeCopyOf(session);
      return copy._tag === "Host"
        ? yield* readMendToml(copy.path)
        : yield* readWorkspaceMendToml(copy.workspace);
    });

    const declarationsOf = Effect.fnUntraced(function* (session: Session) {
      const file = yield* mendTomlOf(session).pipe(
        Effect.catchTag("SessionNotLiveError", () => Effect.succeed(EMPTY_MEND_TOML)),
      );
      return resolveDeclarations(file, yield* projectRecipes.listForProject(session.projectId));
    });

    const listServiceRecipes = (sessionId: SessionId) =>
      Effect.map(
        Effect.flatMap(sessions.byId(sessionId), declarationsOf),
        (declared) => declared.recipes,
      );

    const previewUrlFor = Effect.fnUntraced(function* (
      session: Session,
      service: Service,
      filePreview: string | null,
    ) {
      const name = service.browserScheme === "http" ? service.name : filePreview;
      if (name === null) return null;
      return yield* previewUrls.of(session.worktreeId, name);
    });

    /** The file's `[preview]` Service, as checked against the recipes it may name. */
    const filePreviewOf = (session: Session) =>
      declarationsOf(session).pipe(
        Effect.map((declared) => declared.preview?.service ?? null),
        Effect.orElseSucceed(() => null),
      );

    const recipePlanOf = Effect.fnUntraced(function* (session: Session, name: string) {
      const file = yield* mendTomlOf(session).pipe(
        Effect.catchTags({
          ProjectNotFoundError: () =>
            Effect.fail(
              new ServiceStartError({ message: "The recipe's project no longer exists." }),
            ),
          SessionNotLiveError: () =>
            Effect.fail(
              new ServiceStartError({
                message:
                  "This session has no live workspace, so its .mend/mend.toml cannot be read. Resume it, then run the recipe.",
              }),
            ),
          RecipeFileError: (error) =>
            Effect.fail(new ServiceStartError({ message: error.message })),
        }),
      );
      return yield* recipePlanFrom(session, file, name);
    });

    const recipePlanFrom = Effect.fnUntraced(function* (
      session: Session,
      file: MendTomlFile,
      name: string,
    ) {
      const declared = resolveDeclarations(
        file,
        yield* projectRecipes.listForProject(session.projectId),
      );
      const refusals = declared.refused.filter((refusal) => refusal.name === name);
      // The in-workspace helper prints this message as is, so it carries the file's notices.
      const fileName = mendTomlName(file.path ?? MEND_TOML);
      const notRun = (line: string) =>
        new ServiceStartError({
          message: [line, ...resourceTablesSection(declared, fileName)].join("\n"),
        });
      if (refusals.length > 0) {
        return yield* notRun(
          `${fileName} refuses ${name}: ${refusals.map(recipeRefusalLine).join("; ")}`,
        );
      }
      const recipePlan = planRecipeStart(declared, name, fileName);
      if (recipePlan._tag === "Refused") {
        return yield* notRun(recipePlan.message);
      }
      return { declared, recipePlan, fileName };
    });

    return ServiceRecipes.of({
      previewUrlFor,
      recipePlanFrom,
      recipePlanOf,
      filePreviewOf,
      listServiceRecipes,
      declarationsOf,
      mendTomlOf,
      worktreeCopyOf,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ServiceRecipes,
    never,
    | PreviewUrls
    | SessionsRepo
    | ProjectServiceRecipesRepo
    | SessionRepository
    | WorkspaceProvisioning
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ServiceRecipes,
    never,
    | (
        | import("@mend/sealant").SealantClient
        | SessionsRepo
        | import("@mend/db").SessionProcessesRepo
        | import("@mend/db").HarnessLayoutsRepo
        | import("../session-scope-registry.ts").SessionScopeRegistry
        | import("@mend/store").DeploymentConfig
        | import("@mend/db").OrganizationSettingsRepo
        | import("../../capture-runtime.ts").CaptureRuntime
        | import("@mend/network").NetworkConfig
        | import("@mend/db").SessionChannelTokensRepo
        | import("@mend/db").UserAgentLoginsRepo
        | import("@mend/db").OrganizationsRepo
        | import("@mend/db").SessionHistoryRepo
        | import("@mend/db").UserGitAuthorRepo
        | import("@mend/sealant").PersonLayoutPlatform
        | import("../../harness-layout-steps.ts").HarnessLayoutConfig
        | import("../../resources/status-reads.ts").ResourceStatusReads
        | import("@mend/db").AgentConversationRepo
        | import("../../capture-runtime.ts").CaptureDrainPolicy
        | import("@mend/db").BoatKeysRepo
        | import("@mend/db").UserDotfilesRepo
        | import("@mend/store").DotfilesStore
        | import("../../dotfiles.ts").DotfilesCloner
        | import("@mend/db").SkillsRepo
        | import("@mend/db").PiProfilesRepo
        | import("@mend/db").AgentMemoryRepo
        | import("@mend/db").SecretFilesRepo
        | import("@mend/db").McpServersRepo
        | import("@mend/db").DopplerRepo
        | import("@mend/db").ScreensRepo
        | import("@mend/db").ServicesRepo
        | import("@mend/db").ProjectsRepo
        | import("@mend/db").WorktreesRepo
        | import("@mend/db").RemovalFencesRepo
        | import("@mend/db").ImportedConversationsRepo
        | import("@mend/db").ReferencesRepo
        | import("@mend/db").ProjectMountsRepo
        | import("@mend/db").ProjectLinksRepo
        | import("@mend/db").SessionRepositoriesRepo
        | import("@mend/db").FoldersRepo
        | import("@mend/store").SourcePolicy
        | import("@mend/db").InstanceRolesRepo
        | import("../../access-policy.ts").AccessPolicyStore
        | import("@mend/db").ProjectEnvironmentRepo
        | import("@mend/db").ProjectSecretsRepo
        | import("@mend/db").ProjectClusterBindingsRepo
        | import("@mend/store").SecretCipher
        | ProjectServiceRecipesRepo
        | import("../../resources/runtime.ts").ResourceRuntime
        | import("@mend/db").HotWorkspacesRepo
        | import("@mend/db").SetupRunsRepo
        | import("@mend/db").ServiceForwardsRepo
        | SessionRepository
        | import("@mend/db").SessionRunsRepo
        | import("@mend/db").SessionPagesRepo
        | import("@mend/db").ServiceObservationsRepo
        | import("@mend/db").PreviewsRepo
        | import("../../service-host.ts").ServiceHost
        | import("@mend/db").WorktreeChangesRepo
        | import("../../worktree-reads.ts").WorktreeReads
        | import("@mend/db").CheckpointsRepo
        | import("@mend/store").MendKeys
        | import("@mend/store").AgentBridge
      )
    | PreviewUrls
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(WorkspaceProvisioning.layer))),
  );
}
