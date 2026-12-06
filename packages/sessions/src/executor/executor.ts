import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  ExecutorConfigurationsRepo,
  ExecutorLinksRepo,
  OrganizationMembersRepo,
  type ExecutorConfigurationRow,
  type ExecutorLinkRow,
} from "@mend/db";
import type { OrganizationId } from "@mend/domain";
import {
  EXECUTOR_APPROVAL_MS,
  executorOrigin,
  type ExecutorConfiguration,
  type ExecutorManagedAction,
  type ExecutorLinkStatus,
  type ExecutorLinkTarget,
  type ExecutorPersonalStatus,
  type ExecutorServices,
  type ExecutorToolObservation,
} from "@mend/domain/workbench";
import { NetworkConfig } from "@mend/network";
import { SecretCipher } from "@mend/store";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { McpSchema } from "effect/ai";

import type { ExecutorTarget } from "./http.ts";
import { ExecutorLinkAccess, failure } from "./link-access.ts";
import { MendRunExecutor } from "./mend-run.ts";
import { executorServiceManagement, type ExecutorServiceManagement } from "./services.ts";
import {
  ExecutorCredentials,
  ExecutorFailure,
  ExecutorGrant,
  ExecutorRegistration,
  ExecutorTransport,
  executorResource,
} from "./transport.ts";

const FlowCommon = {
  registration: ExecutorRegistration,
  verifier: Schema.RedactedFromValue(Schema.String),
};
const Flow = Schema.Union([
  Schema.Struct({ stage: Schema.Literal("tool"), ...FlowCommon }),
  Schema.Struct({ stage: Schema.Literal("service"), ...FlowCommon, tool: ExecutorGrant }),
]);
type Flow = typeof Flow.Type;
export const RecordJson = Schema.Record(Schema.String, Schema.Unknown);
const Held = Schema.Struct({
  status: Schema.Literals(["approval-required", "input-required"]),
  requestId: Schema.String,
  expiresAt: Schema.Number,
  elicitation: Schema.Struct({ message: Schema.String, requestedSchema: Schema.Json }),
});
export const Invocation = Schema.Struct({ app: Schema.String, tool: Schema.String });
const ToolCalls = Schema.Array(Schema.Struct({ name: Schema.String, outcome: Schema.String }));
export const hash = (input: string) => createHash("sha256").update(input).digest("hex");
export const personSubject = (userId: string) => `person:${userId}`;
const unlinked: ExecutorLinkStatus = { state: "unlinked", observedAt: null };
export const textResult = (value: unknown, isError = false): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text: JSON.stringify(value) }],
    isError,
  });
const parseJson = (input: string): unknown => {
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
};
export const dataOf = (result: McpSchema.CallToolResult): unknown =>
  result.structuredContent ??
  parseJson(
    result.content
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("\n"),
  );
export const heldOf = (result: McpSchema.CallToolResult) => {
  const data = dataOf(result);
  return Schema.is(Held)(data) ? data : null;
};
const statusOf = (row: ExecutorLinkRow | null): ExecutorLinkStatus =>
  row === null ? unlinked : { state: row.state, observedAt: row.observedAt };
const serviceOf = (path: string): string => {
  const member = /^tools(?:\.([A-Za-z_$][\w$]*)|\[("(?:[^"\\]|\\.)*")\])/.exec(path);
  const service = member?.[1] ?? (member?.[2] === undefined ? null : parseJson(member[2]));
  return typeof service === "string" && !service.startsWith("app_")
    ? service
    : "Service name unavailable";
};

// Match Executor's catalog expressions, including routers and reserved/empty tool segments.
const toolPath = (slug: string, tool: string) =>
  "tools" +
  [
    slug,
    ...tool
      .split(".")
      .map((segment) =>
        segment === ""
          ? "%00"
          : ["__proto__", "prototype", "constructor"].includes(segment)
            ? `%${segment}`
            : segment.replaceAll("%", "%25"),
      ),
  ]
    .map((segment) =>
      /^[A-Za-z_$][\w$]*$/.test(segment) ? `.${segment}` : `[${JSON.stringify(segment)}]`,
    )
    .join("");

/** Held calls need service metadata; completed calls carry their exact paths in the SDK trace. */
export const executorObservations = (
  result: McpSchema.CallToolResult,
  service: { readonly name: string; readonly slug: string } | null = null,
): ReadonlyArray<ExecutorToolObservation> => {
  const data = dataOf(result);
  if (!Schema.is(RecordJson)(data)) return [];
  const invocation = data.invocation ?? data.tool;
  if (Schema.is(Invocation)(invocation))
    return [
      {
        service: service?.name ?? "Service name unavailable",
        tool:
          service === null
            ? `${invocation.tool} (exact path unavailable)`
            : toolPath(service.slug, invocation.tool),
        outcome: typeof data.status === "string" ? data.status : "observed",
      },
    ];
  const execution = data.execution;
  if (!Schema.is(RecordJson)(execution) || !Schema.is(ToolCalls)(execution.toolCalls)) return [];
  return execution.toolCalls.map((call) => ({
    service: serviceOf(call.name),
    tool: call.name,
    outcome: call.outcome,
  }));
};
/** An organization's Executor (ADR 0026): its configuration, and a person's or Mend's member's link. */
export interface OrganizationExecutorShape {
  readonly configuration: (
    organizationId: OrganizationId,
  ) => Effect.Effect<typeof ExecutorConfiguration.Type>;
  readonly configure: (
    organizationId: OrganizationId,
    input: { readonly mode: "own" | "mend-run"; readonly url: string } | null,
  ) => Effect.Effect<typeof ExecutorConfiguration.Type, ExecutorFailure>;
  readonly manage: (
    organizationId: OrganizationId,
    action: typeof ExecutorManagedAction.Type,
  ) => Effect.Effect<typeof ExecutorConfiguration.Type, ExecutorFailure>;
  readonly personalStatus: (
    organizationId: OrganizationId,
    userId: string,
  ) => Effect.Effect<typeof ExecutorPersonalStatus.Type>;
  readonly services: (
    organizationId: OrganizationId,
    userId: string,
    offset: number,
  ) => Effect.Effect<typeof ExecutorServices.Type, ExecutorFailure>;
  readonly begin: (
    organizationId: OrganizationId,
    userId: string,
    target: ExecutorLinkTarget,
  ) => Effect.Effect<string, ExecutorFailure>;
  readonly finish: (
    organizationId: OrganizationId,
    userId: string,
    owner: boolean,
    state: string,
    code: string,
  ) => Effect.Effect<
    { readonly url: string | null; readonly target: ExecutorLinkTarget },
    ExecutorFailure
  >;
  readonly unlink: (
    organizationId: OrganizationId,
    userId: string,
    target: ExecutorLinkTarget,
  ) => Effect.Effect<void, ExecutorFailure>;
}

const makeOrganizationExecutor: Effect.Effect<
  OrganizationExecutorShape,
  never,
  OrganizationExecutorNeeds
> = Effect.gen(function* () {
  const executorConfigurations = yield* ExecutorConfigurationsRepo;
  const executorLinks = yield* ExecutorLinksRepo;
  const managed = yield* MendRunExecutor;
  const transport = yield* ExecutorTransport;
  const network = yield* NetworkConfig;
  const callback = `${network.appUrl}/executor/callback`;
  const { requireConfiguration, addressOf, seal, unseal, fresh } = yield* ExecutorLinkAccess;
  const configuration = (organizationId: OrganizationId) =>
    Effect.gen(function* () {
      const row = yield* executorConfigurations.configuration(organizationId);
      const status = yield* managed.status(organizationId);
      return {
        managed: status,
        mode: row?.mode ?? null,
        url: row?.mode === "mend-run" ? null : (row?.url ?? null),
        mendRunAvailable: status.available,
        member: row === null ? unlinked : statusOf(yield* executorLinks.link(row.id, "member")),
      };
    });
  const revokeCredentials = (url: ExecutorTarget, credentials: ExecutorCredentials) =>
    Effect.gen(function* () {
      // Try both grants even if one is already refused. A retained row lets the person retry.
      const results = yield* Effect.forEach([credentials.tool, credentials.service], (grant) =>
        Effect.result(transport.revoke(url, credentials.registration, grant)),
      );
      const refused = results.find((result) => result._tag === "Failure");
      if (refused?._tag === "Failure") return yield* refused.failure;
    });
  const clearFlows = (config: ExecutorConfigurationRow, subject?: string, expiredOnly = false) =>
    Effect.gen(function* () {
      for (const row of yield* executorLinks.flows(config.id)) {
        if (
          (subject !== undefined && row.subject !== subject) ||
          (expiredOnly && row.expiresAt.getTime() > Date.now())
        )
          continue;
        const flow = yield* unseal(Flow, row.sealedFlow);
        if (flow.stage === "service")
          yield* transport.revoke(yield* addressOf(config), flow.registration, flow.tool);
        yield* executorLinks.deleteFlow(row.stateHash);
      }
    });
  const unlinkRow = (config: ExecutorConfigurationRow, id: string) =>
    executorConfigurations.withLock(
      `link:${id}`,
      Effect.gen(function* () {
        const row = yield* executorLinks.linkById(id);
        if (row === null) return;
        const credentials = yield* unseal(ExecutorCredentials, row.sealedCredentials);
        yield* revokeCredentials(yield* addressOf(config), credentials);
        yield* executorLinks.deleteLink(id);
      }),
    );
  const configure = (
    organizationId: OrganizationId,
    input: { readonly mode: "own" | "mend-run"; readonly url: string } | null,
  ) =>
    input?.mode === "mend-run"
      ? managed
          .act(organizationId, "start")
          .pipe(Effect.flatMap(() => configuration(organizationId)))
      : executorConfigurations.withLock(
          `organization:${organizationId}`,
          Effect.gen(function* () {
            const retained = yield* executorConfigurations.configuration(organizationId);
            if (retained?.mode === "mend-run")
              return yield* failure(
                "Remove the Mend-run Executor before changing this organization's Executor. Stop keeps its service logins.",
              );
            const url = input === null ? null : executorOrigin(input.url);
            if (input !== null && url === null)
              return yield* failure(
                "Enter an Executor origin with HTTPS, or HTTP on loopback, without a path or credentials.",
              );
            const current = yield* executorConfigurations.configuration(organizationId);
            if (current !== null && current.url === url)
              return yield* configuration(organizationId);
            if (current !== null) {
              yield* clearFlows(current);
              for (const link of yield* executorLinks.links(current.id))
                yield* unlinkRow(current, link.id);
              yield* executorConfigurations.deleteConfiguration(organizationId);
            }
            if (url !== null)
              yield* executorConfigurations.saveConfiguration({
                organizationId,
                id: randomUUID(),
                mode: "own",
                url,
              });
            return yield* configuration(organizationId);
          }),
        );
  const services = (organizationId: OrganizationId, userId: string, offset: number) =>
    Effect.gen(function* () {
      const config = yield* requireConfiguration(organizationId);
      const link = yield* executorLinks.link(config.id, personSubject(userId));
      if (link === null) return yield* failure("Link your Executor account to read its services.");
      const selected = yield* fresh(config, link.id);
      const result = yield* transport.mcp(
        yield* addressOf(config),
        selected.credentials.tool,
        "tools/call",
        {
          name: "search",
          arguments: { limit: 100, offset },
        },
      );
      const decoded = yield* Schema.decodeUnknownEffect(McpSchema.CallToolResult)(result).pipe(
        Effect.mapError(() => failure("Executor returned an unreadable service list.")),
      );
      const page = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          namespaces: Schema.Array(Schema.Struct({ path: Schema.String, app: Schema.String })),
          next: Schema.NullOr(Schema.Struct({ offset: Schema.Number })),
        }),
      )(dataOf(decoded)).pipe(
        Effect.mapError(() => failure("Executor returned an unreadable service list.")),
      );
      return {
        services: [
          ...new Map(
            page.namespaces.map((item) => [item.app, { id: item.path, name: item.app }]),
          ).values(),
        ],
        observedAt: new Date(),
        nextOffset: page.next?.offset ?? null,
      };
    });
  const authorize = (
    config: ExecutorConfigurationRow,
    actorId: string,
    subject: string,
    flow: Flow,
  ) =>
    Effect.gen(function* () {
      const state = randomBytes(32).toString("base64url");
      yield* executorLinks.saveFlow({
        stateHash: hash(state),
        configurationId: config.id,
        actorId,
        subject,
        sealedFlow: yield* seal(Flow, flow),
        expiresAt: new Date(Date.now() + EXECUTOR_APPROVAL_MS),
      });
      const url = new URL(config.url + "/api/auth/oauth2/authorize");
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: flow.registration.client_id,
        redirect_uri: callback,
        scope: flow.stage === "tool" ? "mcp offline_access" : "executor offline_access",
        resource: executorResource(config.url, flow.stage),
        state,
        code_challenge: createHash("sha256")
          .update(Redacted.value(flow.verifier))
          .digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return url.href;
    });
  const begin = (organizationId: OrganizationId, userId: string, target: ExecutorLinkTarget) =>
    Effect.gen(function* () {
      const savedConfiguration = yield* requireConfiguration(organizationId);
      if (savedConfiguration.mode === "mend-run") {
        if (target !== "person") return yield* failure("Mend manages its member automatically.");
        yield* managed.link(organizationId, userId);
        return `${network.appUrl}/settings/workspace`;
      }
      return yield* executorConfigurations.withLock(
        `organization:${organizationId}`,
        Effect.gen(function* () {
          const config = yield* requireConfiguration(organizationId);

          yield* clearFlows(config, undefined, true);
          const registration = yield* transport.register(yield* addressOf(config), callback);
          return yield* authorize(
            config,
            userId,
            target === "member" ? "member" : personSubject(userId),
            {
              stage: "tool",
              registration,
              verifier: Redacted.make(randomBytes(32).toString("base64url")),
            },
          );
        }),
      );
    });
  const finish = (
    organizationId: OrganizationId,
    userId: string,
    owner: boolean,
    state: string,
    code: string,
  ) =>
    executorConfigurations.withLock(
      `organization:${organizationId}`,
      Effect.gen(function* () {
        const config = yield* requireConfiguration(organizationId);
        const row = yield* executorLinks.consumeFlow(hash(state), userId);
        if (row === null || row.configurationId !== config.id)
          return yield* failure(
            "This Executor link expired or was already used. Start linking again.",
          );
        if (row.subject === "member" && !owner)
          return yield* failure("Only an owner can link Mend's member.");
        if (row.subject !== "member" && row.subject !== personSubject(userId))
          return yield* failure("This Executor link belongs to another person.");
        const flow = yield* unseal(Flow, row.sealedFlow);
        const exchanged = yield* Effect.result(
          transport.grant(yield* addressOf(config), flow.registration, flow.stage, {
            grant_type: "authorization_code",
            redirect_uri: callback,
            code,
            code_verifier: Redacted.value(flow.verifier),
          }),
        );
        if (exchanged._tag === "Failure") {
          if (flow.stage === "service")
            yield* transport
              .revoke(yield* addressOf(config), flow.registration, flow.tool)
              .pipe(Effect.ignore({ log: "Warn", message: "executor: revoke failed; skipped" }));
          return yield* exchanged.failure;
        }
        const target: ExecutorLinkTarget = row.subject === "member" ? "member" : "person";
        if (flow.stage === "tool")
          return {
            url: yield* authorize(config, userId, row.subject, {
              stage: "service",
              registration: flow.registration,
              verifier: Redacted.make(randomBytes(32).toString("base64url")),
              tool: exchanged.success,
            }),
            target,
          };
        const credentials = {
          registration: flow.registration,
          tool: flow.tool,
          service: exchanged.success,
        };
        if (flow.tool.subject !== exchanged.success.subject) {
          yield* revokeCredentials(yield* addressOf(config), credentials).pipe(
            Effect.ignore({
              log: "Warn",
              message: "executor: revoke credentials failed; skipped",
            }),
          );
          return yield* failure(
            "Both Executor consents must name the same member. Start linking again.",
          );
        }
        yield* executorConfigurations.withLock(
          `subject:${config.id}:${row.subject}`,
          Effect.gen(function* () {
            const old = yield* executorLinks.link(config.id, row.subject);
            if (old !== null) yield* unlinkRow(config, old.id);
            yield* executorLinks.saveLink({
              id: randomUUID(),
              configurationId: config.id,
              subject: row.subject,
              userId: target === "member" ? null : userId,
              state: "active",
              sealedCredentials: yield* seal(ExecutorCredentials, credentials),
              observedAt: new Date(),
            });
          }),
        );
        return { url: null, target };
      }),
    );
  const personalStatus = (organizationId: OrganizationId, userId: string) =>
    Effect.gen(function* () {
      const config = yield* executorConfigurations.configuration(organizationId);
      return {
        configured: config !== null,
        url: config?.mode === "mend-run" ? null : (config?.url ?? null),
        link:
          config === null
            ? unlinked
            : statusOf(yield* executorLinks.link(config.id, personSubject(userId))),
      };
    });
  const unlink = (organizationId: OrganizationId, userId: string, target: ExecutorLinkTarget) =>
    executorConfigurations.withLock(
      `organization:${organizationId}`,
      Effect.gen(function* () {
        const config = yield* executorConfigurations.configuration(organizationId);
        if (config === null) return;
        if (config.mode === "mend-run" && target === "member")
          return yield* failure(
            "Mend's member belongs to this organization's retained Executor. Stop or remove that Executor in Settings.",
          );
        yield* clearFlows(config, target === "member" ? "member" : personSubject(userId));
        const row = yield* executorLinks.link(
          config.id,
          target === "member" ? "member" : personSubject(userId),
        );
        if (row !== null) yield* unlinkRow(config, row.id);
      }),
    );
  return {
    manage: (organizationId, action) =>
      managed.act(organizationId, action).pipe(Effect.flatMap(() => configuration(organizationId))),
    configuration,
    configure,
    personalStatus,
    services,
    begin,
    finish,
    unlink,
  };
});

export class OrganizationExecutor extends Context.Service<
  OrganizationExecutor,
  OrganizationExecutorShape
>()("@mend/sessions/executor/OrganizationExecutor") {
  static readonly layerNoDeps: Layer.Layer<
    OrganizationExecutor,
    never,
    OrganizationExecutorNeeds | SecretCipher
  > = Layer.effect(OrganizationExecutor, makeOrganizationExecutor);

  static readonly layer: Layer.Layer<
    OrganizationExecutor,
    never,
    Exclude<OrganizationExecutorNeeds, ExecutorLinkAccess> | SecretCipher
  > = OrganizationExecutor.layerNoDeps.pipe(Layer.provide(ExecutorLinkAccess.layer));
}

type OrganizationExecutorNeeds =
  | ExecutorLinkAccess
  | MendRunExecutor
  | ExecutorTransport
  | NetworkConfig
  | ExecutorConfigurationsRepo
  | ExecutorLinksRepo;

const makeOrganizationExecutorServices: Effect.Effect<
  ExecutorServiceManagement,
  never,
  ServicesNeeds
> = Effect.gen(function* () {
  const executorConfigurations = yield* ExecutorConfigurationsRepo;
  const executorLinks = yield* ExecutorLinksRepo;
  const network = yield* NetworkConfig;
  const organizations = yield* OrganizationMembersRepo;
  const { requireConfiguration, addressOf, fresh } = yield* ExecutorLinkAccess;
  const serviceManagement = executorServiceManagement({
    repo: executorConfigurations,
    appUrl: network.appUrl,
    access: (organizationId, actorId, target) =>
      Effect.gen(function* () {
        const role = yield* organizations.roleOf(organizationId, actorId);
        if (role === null || (target === "member" && role !== "owner"))
          return yield* failure("Only an organization owner manages shared services and accounts.");
        const config = yield* requireConfiguration(organizationId);
        if (config.mode !== "mend-run")
          return yield* failure("Manage services at your organization's own Executor.");
        const executorOrganizationId =
          yield* executorConfigurations.managedOrganizationId(organizationId);
        if (executorOrganizationId === null)
          return yield* failure("Start this organization's Executor first.");
        const link = yield* executorLinks.link(
          config.id,
          target === "member" ? "member" : personSubject(actorId),
        );
        if (link === null)
          return yield* failure("Link your Executor account before managing your services.");
        const selected = yield* fresh(config, link.id);
        return {
          configurationId: config.id,
          linkId: link.id,
          executorOrganizationId,
          target: yield* addressOf(config),
          grant: selected.credentials.service,
        };
      }),
  });
  return serviceManagement;
});

/** The services and accounts of a Mend-run Executor, managed through Mend (`services.ts`). */
export class OrganizationExecutorServices extends Context.Service<
  OrganizationExecutorServices,
  ExecutorServiceManagement
>()("@mend/sessions/executor/OrganizationExecutorServices") {
  static readonly layerNoDeps: Layer.Layer<
    OrganizationExecutorServices,
    never,
    ServicesNeeds | MendRunExecutor | ExecutorTransport | SecretCipher
  > = Layer.effect(OrganizationExecutorServices, makeOrganizationExecutorServices);

  static readonly layer: Layer.Layer<
    OrganizationExecutorServices,
    never,
    Exclude<ServicesNeeds, ExecutorLinkAccess> | MendRunExecutor | ExecutorTransport | SecretCipher
  > = OrganizationExecutorServices.layerNoDeps.pipe(Layer.provide(ExecutorLinkAccess.layer));
}

type ServicesNeeds =
  | ExecutorLinkAccess
  | NetworkConfig
  | OrganizationMembersRepo
  | ExecutorConfigurationsRepo
  | ExecutorLinksRepo;
