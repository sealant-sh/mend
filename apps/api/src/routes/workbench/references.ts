import { CurrentUser, NotFound, MendApi, StoreFailure } from "@mend/api-contracts";
import { UserGitAccessRepo, ReferencesRepo, AuditEventsRepo } from "@mend/db";
import { ReferenceId } from "@mend/domain";
import { StoreRemotes, referenceDirectory } from "@mend/store";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import {
  reachableSource,
  readableGitFailure,
  remoteEnvFor,
  rewarmHotSessions,
  STORE_NAME,
  withSignerContext,
} from "./shared.ts";

/** The caller's own git access: how references they add or refresh are fetched. */
const callerGitMode = Effect.gen(function* () {
  const caller = yield* CurrentUser;
  const gitAccess = yield* UserGitAccessRepo;
  const mode = (yield* gitAccess.mode(caller.user.id)) ?? "mend-key";
  return { userId: caller.user.id, mode };
});

/** A reference of the caller's organization that the caller owns; `NotFound` otherwise. */
const ownedReference = (id: ReferenceId) =>
  Effect.gen(function* () {
    const viewer = yield* (yield* ProjectAccess).requireOwner(id);
    const references = yield* ReferencesRepo;
    const reference = yield* references.byId(id).pipe(Effect.mapError(() => new NotFound({ id })));
    if (reference.organizationId !== viewer.organizationId) return yield* new NotFound({ id });
    return reference;
  });

/**
 * Reference repositories belong to an organization (docs/adr/0003-organizations-and-tenancy.md):
 * members list them and projects select from them; owners add, refresh and remove them, fetching
 * with their own git access, never the host's.
 */
export const ReferencesHandlers = HttpApiBuilder.group(MendApi, "references", (handlers) =>
  handlers
    .handle("list", () =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).viewer();
        if (viewer === null) return [];
        const references = yield* ReferencesRepo;
        return yield* references.listForOrganization(viewer.organizationId);
      }),
    )
    .handle("add", ({ payload }) =>
      Effect.gen(function* () {
        const viewer = yield* (yield* ProjectAccess).requireOwner("references");
        const references = yield* ReferencesRepo;
        const storeRemotes = yield* StoreRemotes;
        if (!STORE_NAME.test(payload.name)) {
          return yield* new StoreFailure({
            message: `"${payload.name}" is not a usable reference name (lowercase letters, digits, ".", "_", "-").`,
          });
        }
        yield* reachableSource(payload.source, (message) => new StoreFailure({ message }));
        if ((yield* references.byName(viewer.organizationId, payload.name)) !== null) {
          return yield* new StoreFailure({
            message: `A reference named "${payload.name}" already exists.`,
          });
        }
        const { userId, mode } = yield* callerGitMode;
        const remoteEnv = yield* remoteEnvFor(mode, userId, payload.source);
        const id = ReferenceId.make(crypto.randomUUID());
        const cloned = yield* withSignerContext(
          mode,
          userId,
          `reference ${payload.name} → ${payload.source}`,
          storeRemotes
            .cloneReference(
              referenceDirectory(viewer.organizationId, id),
              payload.source,
              payload.ref,
              remoteEnv,
            )
            .pipe(
              Effect.mapError((error) => readableGitFailure(error.cause, mode, payload.source)),
            ),
        );
        const created = yield* references.create({
          id,
          organizationId: viewer.organizationId,
          createdByUserId: userId,
          name: payload.name,
          originUrl: payload.source,
          path: cloned.path,
          pinnedRef: payload.ref,
          headSha: cloned.headSha,
        });
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: userId,
          action: "reference.added",
          subjectType: "reference",
          subjectId: created.id,
          data: { name: created.name },
        });
        return created;
      }),
    )
    .handle("remove", ({ params }) =>
      Effect.gen(function* () {
        const reference = yield* ownedReference(params.id);
        const references = yield* ReferencesRepo;
        const storeRemotes = yield* StoreRemotes;
        yield* storeRemotes.removeReference(reference.path);
        yield* references.remove(params.id);
        yield* (yield* AuditEventsRepo).record({
          organizationId: reference.organizationId,
          actorUserId: (yield* CurrentUser).user.id,
          action: "reference.removed",
          subjectType: "reference",
          subjectId: reference.id,
          data: { name: reference.name },
        });
      }),
    )
    .handle("refresh", ({ params }) =>
      Effect.gen(function* () {
        const reference = yield* ownedReference(params.id);
        const references = yield* ReferencesRepo;
        const storeRemotes = yield* StoreRemotes;
        const { userId, mode } = yield* callerGitMode;
        const remoteEnv = yield* remoteEnvFor(mode, userId, reference.originUrl);
        const refreshed = yield* withSignerContext(
          mode,
          userId,
          `reference ${reference.name} → origin`,
          storeRemotes
            .refreshReference(reference.path, reference.pinnedRef, remoteEnv)
            .pipe(Effect.mapError((error) => readableGitFailure(error, mode, reference.originUrl))),
        );
        yield* references.setHead(params.id, refreshed.headSha);
        return yield* references
          .byId(params.id)
          .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      }),
    )
    .handle("forProject", ({ params }) =>
      Effect.gen(function* () {
        yield* (yield* ProjectAccess).project(params.id);
        const references = yield* ReferencesRepo;
        return yield* references.listForProject(params.id);
      }),
    )
    .handle("selectForProject", ({ params, payload }) =>
      Effect.gen(function* () {
        const project = yield* (yield* ProjectAccess).manageProject(params.id);
        const references = yield* ReferencesRepo;
        // Only the project's own organization's references; any other id is not found.
        const found = new Set<string>(
          (yield* references.byIdsInOrganization(project.organizationId, payload.referenceIds)).map(
            (reference) => reference.id,
          ),
        );
        const missing = payload.referenceIds.find((id) => !found.has(id));
        if (missing !== undefined) return yield* new NotFound({ id: missing });
        yield* references.setForProject(params.id, payload.referenceIds);
        yield* rewarmHotSessions(params.id);
        return yield* references.listForProject(params.id);
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "references">>(),
  Layer.satisfiesErrorType<never>(),
);
