import {
  accessKeyIdOf,
  type AuthenticatedSession,
  CurrentUser,
  NotFound,
  type RemovalInProgress,
} from "@mend/api-contracts";
import {
  InstanceRolesRepo,
  type OrganizationMembership,
  OrganizationMembersRepo,
  type SignIn,
  ProjectsRepo,
  ServicesRepo,
  SessionProcessesRepo,
  SessionsRepo,
  WorktreeChangesRepo,
  WorktreesRepo,
} from "@mend/db";
import type {
  ChangeId,
  OrganizationId,
  ProjectId,
  ServiceId,
  SessionId,
  SessionProcessId,
  WorktreeId,
} from "@mend/domain";
import {
  canChangeVisibility,
  canManageProject,
  canSeeProject,
  type Change,
  type Project,
  type Service,
  type Session,
  type SessionProcess,
  type Viewer,
  type Worktree,
} from "@mend/domain/workbench";
import { Effect, Layer, Option } from "effect";
import * as Context from "effect/Context";
import { HttpServerRequest } from "effect/http";

import { CurrentEmbed } from "./embed-scope.ts";
import { removedProjectWorkRefused } from "./removal-refusal.ts";

export type Actor = SignIn | { readonly userId: string; readonly organizationId: OrganizationId };

const accountProjects = (actor: Actor) =>
  !("organizationId" in actor) &&
  actor.projectScope === "account" &&
  actor.credential?.startsWith("device:") === true;

export const signInOf = (caller: AuthenticatedSession): SignIn => ({
  userId: caller.user.id,
  credential: caller.credential ?? null,
  ...(caller.projectScope === "account" ? { projectScope: caller.projectScope } : {}),
});

const viewerFrom = (userId: string, membership: OrganizationMembership | null): Viewer | null =>
  membership === null
    ? null
    : { userId, organizationId: membership.organization.id, role: membership.role };

/**
 * Who may see what (docs/adr/0003-organizations-and-tenancy.md). Every project-scoped route
 * resolves its row through here instead of a repository, so the visibility rule lives in one
 * place. A project the caller cannot see answers `NotFound` exactly like a missing one, and a
 * worktree, change, session, process or Service inherits its project's answer. The id in that
 * `NotFound` is always the id the caller supplied, never a parent's.
 *
 * Every check happens before any effect: resolve here first, then act.
 *
 * A request made with an embed grant (docs/adr/0031, `CurrentEmbed`) is narrowed here as well:
 * outside its one project, session and worktree, every row answers `NotFound` exactly as a missing
 * one, whichever account a lookup names, and project management and the owner's and operator's
 * checks refuse it outright.
 *
 * A removed project reads as missing, except to an HTTP request that would change something in
 * it (any method but GET and HEAD) from a person who can see it in Removed projects: that request
 * fails with `RemovalInProgress` (409) saying to restore it, as the database's removal fence
 * refuses a start. Every endpoint declares it (`RemovalFence`).
 */
/** Why a project-scoped lookup gave nothing: not visible (or missing), or a removed project's work. */
export type ProjectRefusal = NotFound | RemovalInProgress;

export class ProjectAccess extends Context.Service<
  ProjectAccess,
  {
    readonly viewer: (projectId?: ProjectId) => Effect.Effect<Viewer | null, never, CurrentUser>;
    readonly viewerOf: (actor: Actor, projectId?: ProjectId) => Effect.Effect<Viewer | null>;
    readonly project: (id: ProjectId) => Effect.Effect<Project, ProjectRefusal, CurrentUser>;
    readonly projectAs: (actor: Actor, id: ProjectId) => Effect.Effect<Project, ProjectRefusal>;
    /** Settings, removal and launch inputs: an owner, or the member who created the project. */
    readonly manageProject: (id: ProjectId) => Effect.Effect<Project, ProjectRefusal, CurrentUser>;
    /** Private or shared: owners only. */
    readonly changeVisibility: (
      id: ProjectId,
    ) => Effect.Effect<Project, ProjectRefusal, CurrentUser>;
    readonly worktree: (id: WorktreeId) => Effect.Effect<Worktree, ProjectRefusal, CurrentUser>;
    readonly change: (id: ChangeId) => Effect.Effect<Change, ProjectRefusal, CurrentUser>;
    readonly session: (id: SessionId) => Effect.Effect<Session, ProjectRefusal, CurrentUser>;
    /**
     * `session` as the session view reads it: the row with the people live in its executor
     * (docs/adr/0016, decision 13), in the same query.
     */
    readonly sessionView: (id: SessionId) => Effect.Effect<Session, ProjectRefusal, CurrentUser>;
    readonly sessionAs: (actor: Actor, id: SessionId) => Effect.Effect<Session, ProjectRefusal>;
    readonly sessionAsMember: (
      userId: string,
      id: SessionId,
    ) => Effect.Effect<Session, ProjectRefusal>;
    readonly process: (
      id: SessionProcessId,
    ) => Effect.Effect<
      { readonly process: SessionProcess; readonly session: Session },
      ProjectRefusal,
      CurrentUser
    >;
    readonly service: (
      id: ServiceId,
    ) => Effect.Effect<
      { readonly service: Service; readonly session: Session },
      ProjectRefusal,
      CurrentUser
    >;
    /** Every project the caller can see, by name. */
    readonly visibleProjects: () => Effect.Effect<ReadonlyArray<Project>, never, CurrentUser>;
    readonly visibleProjectsOf: (actor: Actor) => Effect.Effect<ReadonlyArray<Project>>;
    readonly isOperator: (userId: string) => Effect.Effect<boolean>;
    /** Keep the rows whose project the caller can see. */
    readonly filterByProject: <A extends { readonly projectId: ProjectId }>(
      rows: ReadonlyArray<A>,
    ) => Effect.Effect<ReadonlyArray<A>, never, CurrentUser>;
    /** The caller's viewer when they own their organization; otherwise `NotFound` for `id`. */
    readonly requireOwner: (id: string) => Effect.Effect<Viewer, NotFound, CurrentUser>;
    /**
     * Pass when the caller holds the operator role and did not present an access key, which never
     * acts as the operator (docs/adr/0023, decision 10); otherwise `NotFound` for `id`.
     */
    readonly requireOperator: (id: string) => Effect.Effect<void, NotFound, CurrentUser>;
  }
>()("@mend/api-server/ProjectAccess") {
  static readonly layer: Layer.Layer<
    ProjectAccess,
    never,
    | InstanceRolesRepo
    | ServicesRepo
    | WorktreeChangesRepo
    | WorktreesRepo
    | OrganizationMembersRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Layer.effect(
    ProjectAccess,
    Effect.gen(function* () {
      const organizations = yield* OrganizationMembersRepo;
      const roles = yield* InstanceRolesRepo;
      const projects = yield* ProjectsRepo;
      const sessions = yield* SessionsRepo;
      const worktrees = yield* WorktreesRepo;
      const changes = yield* WorktreeChangesRepo;
      const processes = yield* SessionProcessesRepo;
      const services = yield* ServicesRepo;

      const viewerOf = Effect.fnUntraced(function* (actor: Actor, projectId?: ProjectId) {
        if (projectId !== undefined && accountProjects(actor)) {
          const [row] = yield* projects.forMember(actor.userId, projectId);
          return row?.viewer ?? null;
        }
        return viewerFrom(
          actor.userId,
          "organizationId" in actor
            ? yield* organizations.membershipIn(actor.organizationId, actor.userId)
            : yield* organizations.activeMembership(actor),
        );
      });

      const viewer = Effect.fnUntraced(function* (projectId?: ProjectId) {
        return yield* viewerOf(signInOf(yield* CurrentUser), projectId);
      });

      /** `RemovalInProgress` when the request would change a removed project `caller` sees. */
      const refuseRemovedWork = Effect.fnUntraced(function* (projectId: ProjectId, caller: Viewer) {
        const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
        if (Option.isNone(request) || READS.has(request.value.method)) return;
        const kept = yield* projects.removedById(projectId);
        if (kept !== null && canSeeProject(kept.project, caller))
          return yield* removedProjectWorkRefused(kept.state);
      });

      /** `NotFound` for `requested` when an embed grant's scope does not hold `inScope`. */
      const embedded = Effect.fnUntraced(function* (
        requested: string,
        inScope: (scope: NonNullable<Context.Service.Shape<typeof CurrentEmbed>>) => boolean,
      ) {
        const scope = yield* CurrentEmbed;
        if (scope !== null && !inScope(scope)) return yield* new NotFound({ id: requested });
      });

      /** The project row when `allowed` holds for the viewer; `NotFound` for `requested` otherwise. */
      const guarded = (
        actor: Actor,
        projectId: ProjectId,
        requested: string,
        allowed: (project: Project, viewer: Viewer) => boolean,
      ) =>
        Effect.gen(function* () {
          yield* embedded(requested, (scope) => scope.projectId === projectId);
          if (accountProjects(actor)) {
            const [member] = yield* projects.forMember(actor.userId, projectId);
            if (member === undefined) return yield* new NotFound({ id: requested });
            if (member.removed !== null) {
              const request = yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
              if (
                Option.isSome(request) &&
                !READS.has(request.value.method) &&
                canSeeProject(member.project, member.viewer)
              )
                return yield* removedProjectWorkRefused(member.removed);
              return yield* new NotFound({ id: requested });
            }
            if (!allowed(member.project, member.viewer))
              return yield* new NotFound({ id: requested });
            return member.project;
          }
          const found = yield* viewerOf(actor);
          if (found === null) return yield* new NotFound({ id: requested });
          const row = yield* projects
            .byId(projectId)
            .pipe(
              Effect.catchTag("ProjectNotFoundError", () =>
                Effect.flatMap(refuseRemovedWork(projectId, found), () =>
                  Effect.fail(new NotFound({ id: requested })),
                ),
              ),
            );
          if (!allowed(row, found)) return yield* new NotFound({ id: requested });
          return row;
        });

      const caller = Effect.gen(function* () {
        return signInOf(yield* CurrentUser);
      });

      const projectAs = Effect.fn("ProjectAccess.projectAs")(function* (
        actor: Actor,
        id: ProjectId,
      ) {
        return yield* guarded(actor, id, id, canSeeProject);
      });

      const project = Effect.fnUntraced(function* (id: ProjectId) {
        return yield* projectAs(yield* caller, id);
      });

      const manageProject = Effect.fn("ProjectAccess.manageProject")(function* (id: ProjectId) {
        yield* embedded(id, () => false);
        return yield* guarded(yield* caller, id, id, canManageProject);
      });

      const changeVisibility = Effect.fnUntraced(function* (id: ProjectId) {
        yield* embedded(id, () => false);
        return yield* guarded(yield* caller, id, id, canChangeVisibility);
      });

      const worktree = Effect.fn("ProjectAccess.worktree")(function* (id: WorktreeId) {
        yield* embedded(id, (scope) => scope.worktreeId === id);
        const row = yield* worktrees.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
        yield* guarded(yield* caller, row.projectId, id, canSeeProject);
        return row;
      });

      const change = Effect.fn("ProjectAccess.change")(function* (id: ChangeId) {
        const row = yield* changes.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
        // A grant's worktree is its session's first checkout; its other repositories' changes are
        // the same review.
        const scope = yield* CurrentEmbed;
        if (scope !== null && scope.worktreeId !== row.worktreeId) {
          const { checkouts } = yield* worktrees
            .checkoutsOf(scope.worktreeId)
            .pipe(Effect.mapError(() => new NotFound({ id })));
          if (!checkouts.some(({ worktree: each }) => each.id === row.worktreeId))
            return yield* new NotFound({ id });
        }
        yield* guarded(yield* caller, row.projectId, id, canSeeProject);
        return row;
      });

      const sessionAs = Effect.fn("ProjectAccess.sessionAs")(function* (
        actor: Actor,
        id: SessionId,
      ) {
        yield* embedded(id, (scope) => scope.sessionId === id);
        const row = yield* sessions.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
        yield* guarded(actor, row.projectId, id, canSeeProject);
        return row;
      });

      const sessionAsMember = Effect.fn("ProjectAccess.sessionAsMember")(function* (
        userId: string,
        id: SessionId,
      ) {
        yield* embedded(id, (scope) => scope.sessionId === id);
        const row = yield* sessions.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
        const parent = yield* projects
          .byId(row.projectId)
          .pipe(Effect.mapError(() => new NotFound({ id })));
        yield* guarded(
          { userId, organizationId: parent.organizationId },
          row.projectId,
          id,
          canSeeProject,
        );
        return row;
      });

      const session = Effect.fnUntraced(function* (id: SessionId) {
        return yield* sessionAs(yield* caller, id);
      });

      const sessionView = Effect.fn("ProjectAccess.sessionView")(function* (id: SessionId) {
        const actor = yield* caller;
        yield* embedded(id, (scope) => scope.sessionId === id);
        const row = yield* sessions.viewById(id).pipe(Effect.mapError(() => new NotFound({ id })));
        yield* guarded(actor, row.projectId, id, canSeeProject);
        return row;
      });

      const process = Effect.fnUntraced(function* (id: SessionProcessId) {
        const row = yield* processes.byId(id);
        if (row === null) return yield* new NotFound({ id });
        const parent = yield* session(row.sessionId).pipe(
          Effect.catchTag("NotFound", () => Effect.fail(new NotFound({ id }))),
        );
        return { process: row, session: parent };
      });

      const service = Effect.fnUntraced(function* (id: ServiceId) {
        const row = yield* services.byId(id);
        if (row === null) return yield* new NotFound({ id });
        const parent = yield* session(row.sessionId).pipe(
          Effect.catchTag("NotFound", () => Effect.fail(new NotFound({ id }))),
        );
        return { service: row, session: parent };
      });

      const visibleProjectsOf = Effect.fn("ProjectAccess.visibleProjectsOf")(function* (
        actor: Actor,
      ) {
        const scope = yield* CurrentEmbed;
        if (accountProjects(actor)) {
          const rows = yield* projects.forMember(actor.userId);
          return rows
            .filter(
              (row) =>
                canSeeProject(row.project, row.viewer) &&
                (scope === null || scope.projectId === row.project.id),
            )
            .map((row) => row.project);
        }
        const found = yield* viewerOf(actor);
        if (found === null) return [];
        const rows = yield* projects.listForOrganization(found.organizationId);
        return rows.filter(
          (row) => canSeeProject(row, found) && (scope === null || scope.projectId === row.id),
        );
      });

      const visibleProjects = Effect.fnUntraced(function* () {
        return yield* visibleProjectsOf(yield* caller);
      });

      const filterByProject = Effect.fnUntraced(function* <
        A extends { readonly projectId: ProjectId },
      >(rows: ReadonlyArray<A>) {
        if (rows.length === 0) return rows;
        const visible = new Set<string>((yield* visibleProjects()).map((row) => row.id));
        return rows.filter((row) => visible.has(row.projectId));
      });

      const requireOwner = Effect.fn("ProjectAccess.requireOwner")(function* (id: string) {
        yield* embedded(id, () => false);
        const found = yield* viewer();
        if (found === null || found.role !== "owner") return yield* new NotFound({ id });
        return found;
      });

      const requireOperator = Effect.fn("ProjectAccess.requireOperator")(function* (id: string) {
        yield* embedded(id, () => false);
        const current = yield* CurrentUser;
        if (
          accessKeyIdOf(current.credential) !== undefined ||
          !(yield* roles.isOperator(current.user.id))
        ) {
          return yield* new NotFound({ id });
        }
      });

      return {
        viewer,
        viewerOf,
        project,
        projectAs,
        manageProject,
        changeVisibility,
        worktree,
        change,
        session,
        sessionView,
        sessionAs,
        sessionAsMember,
        process,
        service,
        visibleProjects,
        visibleProjectsOf,
        isOperator: roles.isOperator,
        filterByProject,
        requireOwner,
        requireOperator,
      };
    }),
  );
}

const READS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
