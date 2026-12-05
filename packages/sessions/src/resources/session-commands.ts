import { OrganizationMembersRepo, ProjectsRepo, SessionsRepo } from "@mend/db";
import type { SessionId } from "@mend/domain";
import {
  type ResourcesPage,
  type Viewer,
  resourceAddedLines,
  resourceAdditionOf,
  resourceChoiceOf,
  resourceLevelFlag,
  resourceLevelHint,
  resourceListEntries,
  resourcePositionals,
  resourceTableNotices,
} from "@mend/domain/workbench";
import { Effect, Layer } from "effect";

import { SessionChannelRegistry } from "../session-channel.ts";
import { ResourceDefinitions } from "./definitions.ts";
import { type ReaderClock, refused, Resources } from "./resources.ts";

/**
 * `mend resource` inside a session (ADR 0019): the helper's argv, read as the session's owner's
 * act on the session's worktree, and answered in the lines the helper prints.
 */

const pageLines = (page: ResourcesPage): ReadonlyArray<string> => [
  ...resourceListEntries(page).flatMap((entry) => [
    entry.statusLine,
    ...entry.instances.map((instance) => `  ${instance.statusLine}`),
  ]),
  ...(page.file.kind === "read"
    ? resourceTableNotices(page.file)
    : page.file.kind === "unavailable" || page.file.kind === "unparsed"
      ? [page.file.message]
      : []),
];
const flagOf = (args: ReadonlyArray<string>, flag: string): string | null => {
  const at = args.indexOf(flag);
  const value = at === -1 ? undefined : args[at + 1];
  return value === undefined || value.startsWith("--") ? null : value;
};
const SESSION_USAGE =
  "mend resource list · add <name> --preset <p> --version <v> or --image <ref> --port name=port[/udp] · start <name> --project|--worktree [--restart] · stop <name> [--project|--worktree] · use <name> project|worktree|off · remove <name> --project|--worktree · reset <name> [--target shared|own] · load <name> · env";

/** Serve the helper through its authenticated session channel. */
export const ResourcesChannelLayer: Layer.Layer<
  never,
  never,
  | Resources
  | ResourceDefinitions
  | SessionChannelRegistry
  | SessionsRepo
  | ProjectsRepo
  | OrganizationMembersRepo
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const resources = yield* Resources;
    const definitions = yield* ResourceDefinitions;
    const registry = yield* SessionChannelRegistry;
    const sessions = yield* SessionsRepo;
    const projects = yield* ProjectsRepo;
    const organizations = yield* OrganizationMembersRepo;
    const forSession = Effect.fnUntraced(function* (
      sessionId: SessionId,
      argv: ReadonlyArray<string>,
      clock: ReaderClock,
    ) {
      const session = yield* sessions.byId(sessionId).pipe(Effect.orDie);
      const project = yield* projects.byId(session.projectId).pipe(Effect.orDie);
      const owner = session.ownerUserId;
      const membership =
        owner === null ? null : yield* organizations.membershipIn(project.organizationId, owner);
      if (owner === null || membership === null)
        return yield* refused("this session's owner is no longer a member of its organization");
      const viewer: Viewer = {
        userId: owner,
        organizationId: membership.organization.id,
        role: membership.role,
      };
      const [verb = "list", ...rest] = argv;
      const [name, second = ""] = resourcePositionals(rest);
      const level = resourceLevelFlag(rest);
      const worktreeId = session.worktreeId;
      const answer = Effect.gen(function* () {
        if (rest.includes("--project") && rest.includes("--worktree"))
          return yield* refused("choose one level: --project or --worktree");
        if (verb === "add") {
          const input = resourceAdditionOf(rest);
          if (!input.ok) return yield* refused(input.message);
          return {
            lines: resourceAddedLines(
              yield* definitions.add(project, viewer, { worktreeId, definition: input.definition }),
            ),
          };
        }
        if (verb === "list")
          return { lines: pageLines(yield* definitions.list(project, viewer, worktreeId, clock)) };
        if (verb === "env") {
          const current = yield* definitions.env(project, viewer, worktreeId, clock);
          return { lines: [...current.exports, ...current.statusLines.map((line) => `# ${line}`)] };
        }
        if (name === undefined)
          return yield* refused(`name the resource: mend resource ${verb} db`);
        switch (verb) {
          case "start": {
            if (level === null) return yield* refused(resourceLevelHint(name));
            const done = yield* resources.start(
              project,
              viewer,
              name,
              { level, worktreeId, restart: rest.includes("--restart") },
              clock,
              sessionId,
            );
            return {
              lines:
                done.kind === "needs-restart"
                  ? [done.statusLine, ...done.worktrees.map((row) => row.name), done.hint]
                  : [done.statusLine, ...(done.message === null ? [] : done.message.split("\n"))],
            };
          }
          case "stop": {
            const done = yield* resources.stop(
              project,
              viewer,
              name,
              { worktreeId, ...(level === null ? {} : { level }) },
              clock,
            );
            return {
              lines: [done.statusLine, ...(done.message === null ? [] : done.message.split("\n"))],
            };
          }
          case "remove": {
            if (level === null)
              return yield* refused(
                `choose a level: mend resource remove ${name} --project or --worktree`,
              );
            return {
              lines: [
                (yield* resources.remove(project, viewer, name, { level, worktreeId })).statusLine,
              ],
            };
          }
          case "use": {
            const mode = resourceChoiceOf(second);
            if (mode === null)
              return yield* refused(
                `name a choice: mend resource use ${name} project|worktree|off`,
              );
            return {
              lines: (yield* resources.use(
                project,
                viewer,
                worktreeId,
                name,
                mode,
                clock,
                sessionId,
              )).statusLine.split("\n"),
            };
          }
          case "reset": {
            const target = flagOf(rest, "--target");
            if (target !== null && target !== "shared" && target !== "own")
              return yield* refused("--target is shared or own");
            return {
              lines: [
                (yield* resources.reset(project, viewer, name, worktreeId, target, clock))
                  .statusLine,
              ],
            };
          }
          default:
            return yield* refused(`unknown resource command "${verb}" · ${SESSION_USAGE}`);
        }
      });
      return yield* answer.pipe(
        Effect.mapError((error): { readonly message: string } =>
          error._tag === "ResourceDefinitionRefusedError"
            ? {
                message: error.refusals
                  .map((refusal) => `@${error.name} · ${refusal.key} ${refusal.message}`)
                  .join("\n"),
              }
            : error._tag === "ResourceNameNotFoundError"
              ? { message: `no @${error.name} in this project · mend resource list shows them` }
              : { message: error.message },
        ),
      );
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => registry.serveResources(forSession)),
      () => Effect.sync(() => registry.serveResources(undefined)),
    );
  }),
);
