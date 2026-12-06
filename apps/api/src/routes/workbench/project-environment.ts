import {
  EnvironmentRejected,
  MendApi,
  NotFound,
  ProjectEnvironmentMutationResult,
  EnvironmentStaleWrite,
  EnvironmentLoadedEntry,
  EnvironmentRejectedEntry,
  EnvironmentLoadReport,
} from "@mend/api-contracts";
import {
  ProjectEnvironmentInvalidInputError,
  ProjectEnvironmentDuplicateNameError,
  ProjectEnvironmentLimitError,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectsRepo,
  ProjectNotFoundError,
} from "@mend/db";
import type { ProjectId } from "@mend/domain";
import {
  parseDotenv,
  routeDotenvName,
  formatProjectEnvironmentIssue,
  validateProjectSecretValue,
} from "@mend/domain/workbench";
import { Effect, Result, Layer, Option } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { ProjectAccess } from "../../access.ts";
import { rewarmHotSessions, sealSecret } from "./shared.ts";

/** Repo write rejections → one 422 shape whose wording the settings UI shows verbatim. */
export const rejectEnvironment = (
  error:
    | ProjectEnvironmentInvalidInputError
    | ProjectEnvironmentDuplicateNameError
    | ProjectEnvironmentLimitError,
): EnvironmentRejected => {
  if (error instanceof ProjectEnvironmentInvalidInputError) {
    return new EnvironmentRejected({ issues: error.issues });
  }
  if (error instanceof ProjectEnvironmentDuplicateNameError) {
    return new EnvironmentRejected({
      issues: [
        {
          field: "name",
          rule: "duplicate-name",
          message: `A variable named ${error.name} already exists on this project.`,
        },
      ],
    });
  }
  return new EnvironmentRejected({
    issues: [
      {
        field: null,
        rule: error.kind === "entries" ? "entry-count" : "total-size",
        message:
          error.kind === "entries"
            ? `A project can have at most ${error.limit} environment variables.`
            : `A project's environment variables can total at most ${error.limit} bytes.`,
      },
    ],
  });
};

export const ProjectEnvironmentHandlers = HttpApiBuilder.group(
  MendApi,
  "projectEnvironment",
  (handlers) =>
    handlers
      .handle("get", ({ params }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).project(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          return yield* environment.snapshot(params.id).pipe(
            Effect.catchTags({
              ProjectNotFoundError: () => new NotFound({ id: params.id }),
              // A row that no longer parses is data corruption, not a client condition.
              ProjectEnvironmentCorruptRecordError: (error) => Effect.die(error),
            }),
          );
        }),
      )
      .handle("create", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          yield* refusePlaintextOfSecret(params.id, payload.name);
          const result = yield* environment
            .create(params.id, { name: payload.name, value: payload.value })
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentInvalidInputError: (error) => rejectEnvironment(error),
                ProjectEnvironmentDuplicateNameError: (error) => rejectEnvironment(error),
                ProjectEnvironmentLimitError: (error) => rejectEnvironment(error),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ProjectEnvironmentMutationResult({
            variable: result.variable,
            revision: result.revision,
          });
        }),
      )
      .handle("update", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          yield* refusePlaintextOfSecret(params.id, payload.name);
          const result = yield* environment
            .update(params.id, params.variableId, {
              name: payload.name,
              value: payload.value,
              expectedRevision: payload.expectedRevision,
            })
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentVariableNotFoundError: () =>
                  new NotFound({ id: params.variableId }),
                ProjectEnvironmentStaleWriteError: (error) =>
                  new EnvironmentStaleWrite({
                    variableId: error.variableId,
                    currentRevision: error.currentRevision,
                  }),
                ProjectEnvironmentInvalidInputError: (error) => rejectEnvironment(error),
                ProjectEnvironmentDuplicateNameError: (error) => rejectEnvironment(error),
                ProjectEnvironmentLimitError: (error) => rejectEnvironment(error),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ProjectEnvironmentMutationResult({
            variable: result.variable,
            revision: result.revision,
          });
        }),
      )
      .handle("remove", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          const result = yield* environment
            .remove(params.id, params.variableId, payload.expectedRevision)
            .pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentVariableNotFoundError: () =>
                  new NotFound({ id: params.variableId }),
                ProjectEnvironmentStaleWriteError: (error) =>
                  new EnvironmentStaleWrite({
                    variableId: error.variableId,
                    currentRevision: error.currentRevision,
                  }),
              }),
            );
          yield* rewarmHotSessions(params.id);
          return new ProjectEnvironmentMutationResult({
            variable: null,
            revision: result.revision,
          });
        }),
      )
      .handle("load", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* (yield* ProjectAccess).manageProject(params.id);
          const environment = yield* ProjectEnvironmentRepo;
          const secrets = yield* ProjectSecretsRepo;
          const projects = yield* ProjectsRepo;
          yield* projects
            .byId(params.id)
            .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
          const loaded: Array<EnvironmentLoadedEntry> = [];
          const rejected: Array<EnvironmentRejectedEntry> = [];
          // A name lives in exactly one lane. Loading into Secrets evicts a plaintext copy;
          // loading a plaintext name that is already a secret is refused — never a silent
          // downgrade from encrypted to plaintext.
          const [existingEnvironment, existingSecrets] = yield* Effect.all([
            environment.snapshot(params.id).pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentCorruptRecordError: (error) => Effect.die(error),
              }),
            ),
            secrets
              .snapshot(params.id)
              .pipe(Effect.catchTag("ProjectNotFoundError", () => new NotFound({ id: params.id }))),
          ]);
          const secretNamesStored = new Set(existingSecrets.secrets.map((secret) => secret.name));
          const plaintextByName = new Map(
            existingEnvironment.variables.map((variable) => [variable.name, variable] as const),
          );
          const forcedSecret = new Set(payload.secretNames);
          // A repo-level rejection (limits, a name the lane refuses) becomes a per-name report
          // line, never a failed request: the rest of the file still lands.
          const reasonOf = (error: unknown): string => rejectEnvironmentAny(error);
          const parsed = parseDotenv(payload.contents);
          for (const entry of parsed.entries) {
            const route = routeDotenvName(entry.name);
            if (route.lane === "rejected") {
              rejected.push(
                new EnvironmentRejectedEntry({
                  name: entry.name,
                  reason: formatProjectEnvironmentIssue(route.issue),
                }),
              );
              continue;
            }
            const lane =
              payload.allSecret || forcedSecret.has(entry.name) || route.lane === "secret"
                ? "secret"
                : "configuration";
            if (lane === "configuration") {
              if (secretNamesStored.has(entry.name)) {
                rejected.push(
                  new EnvironmentRejectedEntry({
                    name: entry.name,
                    reason:
                      "Already stored as a secret. Load it with --secret to replace the secret, or remove the secret first to store it as plaintext configuration.",
                  }),
                );
                continue;
              }
              const outcome = yield* environment
                .upsertByName(params.id, { name: entry.name, value: entry.value })
                .pipe(Effect.result);
              if (Result.isSuccess(outcome)) {
                loaded.push(
                  new EnvironmentLoadedEntry({
                    name: entry.name,
                    lane,
                    action: outcome.success.action,
                  }),
                );
              } else if (outcome.failure instanceof ProjectNotFoundError) {
                return yield* new NotFound({ id: params.id });
              } else {
                rejected.push(
                  new EnvironmentRejectedEntry({
                    name: entry.name,
                    reason: reasonOf(outcome.failure),
                  }),
                );
              }
              continue;
            }
            const valueIssue = validateProjectSecretValue(entry.value);
            if (valueIssue !== null) {
              rejected.push(
                new EnvironmentRejectedEntry({
                  name: entry.name,
                  reason: formatProjectEnvironmentIssue(valueIssue),
                }),
              );
              continue;
            }
            const sealedValue = yield* sealSecret(entry.value);
            const outcome = yield* secrets
              .upsertByName(params.id, { name: entry.name, sealedValue })
              .pipe(Effect.result);
            if (Result.isSuccess(outcome)) {
              // Evict a plaintext copy of the same name: the secret now owns it.
              const plaintext = plaintextByName.get(entry.name);
              let action: "created" | "updated" | "moved" = outcome.success.action;
              if (plaintext !== undefined) {
                yield* environment
                  .remove(params.id, plaintext.id, plaintext.revision)
                  .pipe(
                    Effect.ignore({ log: "Warn", message: "workbench: remove failed; skipped" }),
                  );
                plaintextByName.delete(entry.name);
                action = "moved";
              }
              loaded.push(new EnvironmentLoadedEntry({ name: entry.name, lane, action }));
            } else if (outcome.failure instanceof ProjectNotFoundError) {
              return yield* new NotFound({ id: params.id });
            } else {
              rejected.push(
                new EnvironmentRejectedEntry({
                  name: entry.name,
                  reason: reasonOf(outcome.failure),
                }),
              );
            }
          }
          const [environmentSnapshot, secretSnapshot] = yield* Effect.all([
            environment.snapshot(params.id).pipe(
              Effect.catchTags({
                ProjectNotFoundError: () => new NotFound({ id: params.id }),
                ProjectEnvironmentCorruptRecordError: (error) => Effect.die(error),
              }),
            ),
            secrets
              .snapshot(params.id)
              .pipe(Effect.catchTag("ProjectNotFoundError", () => new NotFound({ id: params.id }))),
          ]);
          yield* rewarmHotSessions(params.id);
          return new EnvironmentLoadReport({
            loaded,
            rejected,
            malformedLines: parsed.malformed,
            environmentRevision: environmentSnapshot.revision,
            secretRevision: secretSnapshot.revision,
          });
        }),
      ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"mend", "projectEnvironment">>(),
  Layer.satisfiesErrorType<never>(),
);

/** Wording for a lane-level rejection, whichever typed shape the repo raised. */
const rejectEnvironmentAny = (error: unknown): string => {
  if (
    error instanceof ProjectEnvironmentDuplicateNameError ||
    error instanceof ProjectEnvironmentLimitError ||
    error instanceof ProjectEnvironmentInvalidInputError
  ) {
    return rejectEnvironment(error)
      .issues.map((issue) => issue.message)
      .join(" ");
  }
  return "The entry could not be stored.";
};

/** …and a plaintext write may not take a name that is currently a secret (never a silent downgrade). */
const refusePlaintextOfSecret = (projectId: ProjectId, name: string) =>
  Effect.gen(function* () {
    const secrets = yield* ProjectSecretsRepo;
    const snapshot = yield* secrets.snapshot(projectId).pipe(Effect.option);
    if (Option.isSome(snapshot) && snapshot.value.secrets.some((secret) => secret.name === name)) {
      return yield* new EnvironmentRejected({
        issues: [
          {
            field: "name",
            rule: "name-is-secret",
            message:
              "This name is stored as a secret. Replace the secret, or remove it first to store the value as plaintext configuration.",
          },
        ],
      });
    }
  });
