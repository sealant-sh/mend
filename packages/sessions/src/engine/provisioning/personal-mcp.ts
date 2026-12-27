import * as path from "node:path";

import {
  type McpSignInObserved,
  type McpSignInKept,
  type SealedMcpServer,
  PiProfilesRepo,
  McpServersRepo,
  LinuxIdentitiesRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type OrganizationSettingsRepo,
  type SessionsRepo,
  type SessionChannelTokensRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionListsRepo,
  type StorageUnavailable,
} from "@mend/db";
import type { ProjectId } from "@mend/domain";
import {
  type Session,
  type McpTransport,
  mcpServerNameIssue,
  McpServerName,
  mcpServerUrlIssue,
  McpServerUrl,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import { type ProcessUser, type WorkspaceRef, type SealantPlatformServices } from "@mend/sealant";
import { type SecretCipherError, SecretCipher, type DeploymentConfig } from "@mend/store";
import { Effect, Cause, Clock, Config, Schema, Context, Layer } from "effect";

import { type CaptureRuntime } from "../../capture-runtime.ts";
import { parseNpmMirrorUrl } from "../../dependency-cache.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import {
  JIRA_MCP_SERVER_NAME,
  JIRA_MCP_URL,
  LINEAR_MCP_SERVER_NAME,
  LINEAR_MCP_URL,
  sentryMcpServer,
} from "../../mend-mcp/organization-servers.ts";
import {
  type McpPerson,
  PersonalMcp,
  withheldMcpWords,
  personalMcpWithheldWords,
  personalMcpWords,
  personalMcpDir,
  planPersonalMcp,
  piMcpJsonWith,
  type UnsealedMcpServer,
} from "../../mend-mcp/personal.ts";
import { signInEntryOf, type ServerSignIns, claudeSignInsFileOf } from "../../mend-mcp/sign-ins.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import {
  PI_PROFILE_HOME_DIR,
  PI_PROFILE_SECRET_FILE,
  type PiProfilePlan,
} from "../../pi-profile.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type PersonExec } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/** A launch that carries none of a person's MCP servers, and what its session line says. */
const noPersonalMcp = (why: string, words: string | null = null) =>
  Effect.succeed({ mcp: PersonalMcp.none(why), words });

/** A server as a launch reads it: its secrets unsealed, its kept sign-in still sealed. */
type LaunchMcpServer = UnsealedMcpServer & Pick<SealedMcpServer, "signIn" | "signInResetAt">;

/** A person's MCP server secrets as sealed: a JSON object of name to value. */
const decodeMcpSecrets = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);

/** A sealed server URL, checked; a refusal never quotes it, since it may carry a key. */
const mcpUrlOfSealed = (url: string) =>
  mcpServerUrlIssue(url) === null
    ? Effect.succeed(McpServerUrl.make(url))
    : Effect.die(new Error("an MCP server's sealed URL is not a server URL"));

/** A person's MCP servers in a launch: unsealed, their sign-ins kept, and written where the harness reads them. */
export interface PersonalMcpDeliveryShape {
  /**
   * The person's own MCP servers for one agent process (docs/adr/0024): read, unsealed, planned
   * for the harness (`planPersonalMcp`) and written 0600 as the process's user through the
   * pickup writer, never on argv. `person` is `mcpPersonOf`'s answer at the call site; `as`
   * the person-layout user the process runs as, root when null. What the session line says
   * comes back with it, for after the launch's stale words go. Never fails the launch: a
   * server list that cannot be read or written is said, and the agent starts without it.
   */
  readonly personalMcpFor: (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    /** What the process runs: the session's harness. */
    readonly harness: string;
    readonly person: McpPerson;
    readonly as: { readonly accountId: string; readonly user: ProcessUser } | null;
  }) => Effect.Effect<{ readonly mcp: PersonalMcp; readonly words: string | null }>;
  /**
   * Keep a harvested sign-in for the server it names (`keepSignIn`). Claude reports the full URL
   * it called, and a row keeps a sealed URL's shown form, so the URL is matched here, unsealed,
   * and the repository is handed the URL as the row keeps it.
   */
  readonly keepMcpSignIn: (
    accountId: string,
    observed: McpSignInObserved,
  ) => Effect.Effect<McpSignInKept, StorageUnavailable | SecretCipherError>;
  /**
   * pi's profile with the person's own MCP servers merged into its `mcp.json` (docs/adr/0024),
   * written with the rest of the profile: pi reads MCP servers only through an MCP extension
   * there. A list that cannot be read leaves the profile as the person sent it.
   */
  readonly withPersonalPiMcp: (
    plan: PiProfilePlan,
    accountId: string | null,
    projectId?: ProjectId,
  ) => Effect.Effect<PiProfilePlan>;
}

/**
 * Merge the organization's automatic integration MCP servers (`linear`, `jira`, `sentry`) beside a
 * person's own servers. A person's own server with the same name takes precedence.
 */
const mergeOrganizationServers = (
  personal: ReadonlyArray<LaunchMcpServer>,
  orgServers: ReadonlyArray<LaunchMcpServer>,
): ReadonlyArray<LaunchMcpServer> => {
  if (orgServers.length === 0) return personal;
  const personalNames = new Set(personal.map((server) => server.name.toLowerCase()));
  const additions = orgServers.filter((server) => !personalNames.has(server.name.toLowerCase()));
  return additions.length === 0 ? personal : [...personal, ...additions];
};

/** A person's MCP servers in a launch: unsealed, their sign-ins kept, and written where the harness reads them. */
export class PersonalMcpDelivery extends Context.Service<
  PersonalMcpDelivery,
  PersonalMcpDeliveryShape
>()("@mend/sessions/engine/provisioning/PersonalMcpDelivery") {
  static readonly make: Effect.Effect<
    PersonalMcpDeliveryShape,
    never,
    WorkspaceFiles | PiProfilesRepo | McpServersRepo | SecretCipher | LinuxIdentitiesRepo
  > = Effect.gen(function* () {
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;
    const piProfiles = yield* PiProfilesRepo;
    const mcpServers = yield* McpServersRepo;
    const secretCipher = yield* SecretCipher;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* LinuxIdentitiesRepo;

    /** A server's transport with its full URL: unsealed, or as a row from before sealing holds it. */
    const fullMcpTransportOf = (
      transport: McpTransport,
      sealedUrl: string | null,
    ): Effect.Effect<McpTransport, SecretCipherError> => {
      if (transport._tag === "stdio" || sealedUrl === null) return Effect.succeed(transport);
      const tag = transport._tag;
      return secretCipher.decrypt(sealedUrl).pipe(
        Effect.flatMap(mcpUrlOfSealed),
        Effect.map((url) => ({ _tag: tag, url })),
      );
    };

    /**
     * A person's MCP servers that are on, their secrets unsealed (docs/adr/0024), each with its
     * kept sign-in still sealed.
     */
    const unsealedMcpServersOf = Effect.fnUntraced(function* (accountId: string) {
      const sealed = yield* mcpServers.forLaunch(accountId);
      return yield* Effect.forEach(
        sealed,
        (server) =>
          Effect.all({
            transport: fullMcpTransportOf(server.transport, server.sealedUrl),
            secrets:
              server.sealedSecrets === null
                ? Effect.succeed({})
                : secretCipher.decrypt(server.sealedSecrets).pipe(Effect.flatMap(decodeMcpSecrets)),
          }).pipe(
            Effect.map(
              ({ transport, secrets }): LaunchMcpServer => ({
                name: server.name,
                transport,
                secrets,
                signIn: server.signIn,
                signInResetAt: server.signInResetAt,
              }),
            ),
          ),
        { concurrency: 1 },
      );
    });

    /**
     * Keep a harvested sign-in for the server it names (`keepSignIn`). Claude reports the full URL
     * it called, and a row keeps a sealed URL's shown form, so the URL is matched here, unsealed,
     * and the repository is handed the URL as the row keeps it.
     */
    const keepMcpSignIn = (accountId: string, observed: McpSignInObserved) =>
      Effect.gen(function* () {
        const name = observed.serverName.toLowerCase();
        const saved =
          mcpServerNameIssue(name) === null
            ? yield* mcpServers.savedOf(accountId, McpServerName.make(name))
            : null;
        if (saved === null || saved.transport._tag === "stdio") {
          return "no-server" satisfies McpSignInKept;
        }
        const full = yield* fullMcpTransportOf(saved.transport, saved.sealedUrl);
        if (full._tag === "stdio" || full.url !== observed.serverUrl) {
          return "no-server" satisfies McpSignInKept;
        }
        return yield* mcpServers.keepSignIn(accountId, {
          ...observed,
          serverUrl: saved.transport.url,
        });
      });

    /**
     * Claude's put-back for the delivered servers (`claudeSignInsFileOf`): their kept sign-ins,
     * unsealed, and the servers forgotten since. A sign-in that cannot be unsealed is left out,
     * and the home's own copy, if any, stays.
     */
    const claudeSignInsFor = (
      readAt: number,
      dir: string,
      servers: ReadonlyArray<LaunchMcpServer>,
    ) =>
      Effect.forEach(
        servers,
        (server) =>
          (server.signIn === null
            ? Effect.succeed(null)
            : secretCipher.decrypt(server.signIn.sealed).pipe(
                Effect.map(signInEntryOf),
                Effect.orElseSucceed(() => null),
              )
          ).pipe(
            Effect.map(
              (entry): ServerSignIns => ({
                name: server.name,
                transport: server.transport,
                signIn:
                  entry === null || server.signIn === null
                    ? null
                    : { key: server.signIn.key, entry },
                forgotten: server.signIn === null && server.signInResetAt !== null,
              }),
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.map((signIns) => claudeSignInsFileOf({ dir, servers: signIns, readAt })));

    /**
     * The person's own MCP servers for one agent process (docs/adr/0024): read, unsealed, planned
     * for the harness (`planPersonalMcp`) and written 0600 as the process's user through the
     * pickup writer, never on argv. `person` is `mcpPersonOf`'s answer at the call site; `as`
     * the person-layout user the process runs as, root when null. What the session line says
     * comes back with it, for after the launch's stale words go. Never fails the launch: a
     * server list that cannot be read or written is said, and the agent starts without it.
     */
    /**
     * The organization's automatic `linear` MCP server for a project, unsealed from the
     * organization's connected Linear personal API key. Returns null when Linear is not connected.
     */
    const organizationLinearServerOf = Effect.fnUntraced(function* (projectId: ProjectId) {
      const sealedToken = yield* mcpServers.organizationLinearForProject(projectId);
      if (sealedToken === null) return null;
      const token = (yield* secretCipher.decrypt(sealedToken)).trim();
      if (token === "") return null;
      const server: LaunchMcpServer = {
        name: LINEAR_MCP_SERVER_NAME,
        transport: { _tag: "http", url: LINEAR_MCP_URL },
        secrets: { Authorization: `Bearer ${token}` },
        signIn: null,
        signInResetAt: null,
      };
      return server;
    });

    /**
     * The organization's automatic `jira` MCP server for a project, unsealed from the
     * organization's connected Jira Cloud email and API token. Returns null when Jira is not connected.
     */
    const organizationJiraServerOf = Effect.fnUntraced(function* (projectId: ProjectId) {
      const saved = yield* mcpServers.organizationJiraForProject(projectId);
      if (saved === null) return null;
      const email = saved.email.trim();
      const token = (yield* secretCipher.decrypt(saved.sealedToken)).trim();
      if (email === "" || token === "") return null;
      const basic = Buffer.from(`${email}:${token}`).toString("base64");
      const server: LaunchMcpServer = {
        name: JIRA_MCP_SERVER_NAME,
        transport: { _tag: "http", url: JIRA_MCP_URL },
        secrets: { Authorization: `Basic ${basic}` },
        signIn: null,
        signInResetAt: null,
      };
      return server;
    });

    /**
     * The organization's automatic `sentry` MCP server for a project, with the organization's
     * auth token unsealed. Returns null when Sentry is not connected.
     */
    const organizationSentryServerOf = Effect.fnUntraced(function* (projectId: ProjectId) {
      const saved = yield* mcpServers.organizationSentryForProject(projectId);
      if (saved === null) return null;
      const token = (yield* secretCipher.decrypt(saved.sealedToken)).trim();
      if (token === "") return null;
      const npmMirror = parseNpmMirrorUrl(
        yield* Config.String("MEND_NPM_MIRROR_URL").pipe(
          Config.withDefault(""),
          Effect.orElseSucceed(() => ""),
        ),
      );
      const server: LaunchMcpServer = {
        ...sentryMcpServer(saved, token, npmMirror),
        signIn: null,
        signInResetAt: null,
      };
      return server;
    });

    const organizationServersOf = Effect.fnUntraced(function* (projectId: ProjectId) {
      const [orgLinear, orgJira, orgSentry] = yield* Effect.all([
        organizationLinearServerOf(projectId),
        organizationJiraServerOf(projectId),
        organizationSentryServerOf(projectId),
      ]);
      return [orgLinear, orgJira, orgSentry].filter(
        (server): server is LaunchMcpServer => server !== null,
      );
    });

    const personalMcpFor = (input: {
      readonly session: Session;
      readonly workspace: WorkspaceRef;
      /** What the process runs: the session's harness. */
      readonly harness: string;
      readonly person: McpPerson;
      readonly as: { readonly accountId: string; readonly user: ProcessUser } | null;
    }): Effect.Effect<{ readonly mcp: PersonalMcp; readonly words: string | null }> => {
      const { session, workspace, harness, person, as } = input;
      return Effect.gen(function* () {
        const orgServers = yield* organizationServersOf(session.projectId);
        let withheldNote: string | null = null;
        let servers: ReadonlyArray<LaunchMcpServer>;
        let allowSignIns = true;
        if (person._tag === "Withhold") {
          const kept =
            person.accountId === null ? [] : yield* mcpServers.forLaunch(person.accountId);
          withheldNote =
            person.accountId === null
              ? null
              : withheldMcpWords({ harness, why: person.why, hasServers: kept.length > 0 });
          if (orgServers.length === 0) return yield* noPersonalMcp(person.why, withheldNote);
          servers = orgServers;
          allowSignIns = false;
        } else {
          servers = mergeOrganizationServers(
            yield* unsealedMcpServersOf(person.accountId),
            orgServers,
          );
        }
        if (servers.length === 0) return yield* noPersonalMcp("no servers");
        const readAt = yield* Clock.currentTimeMillis;
        const names = servers.map((server) => server.name);
        if (harness === "pi") {
          const profile =
            person._tag === "Deliver" ? yield* piProfiles.forUser(person.accountId) : null;
          const piWords =
            profile === null
              ? personalMcpWithheldWords("pi needs an MCP extension in your pi profile")
              : personalMcpWords({ harness, delivered: names, skipped: [] });
          return yield* noPersonalMcp("pi reads them from its profile", withheldNote ?? piWords);
        }
        if (harness !== "claude" && harness !== "codex" && harness !== "antigravity") {
          return yield* noPersonalMcp(
            "harness",
            withheldNote ??
              (harness === "opencode"
                ? personalMcpWithheldWords("Mend does not deliver them to opencode yet")
                : null),
          );
        }
        const dir = personalMcpDir(as?.user.home ?? null);
        const plan = planPersonalMcp({ harness, dir, servers });
        const deliveredWords = personalMcpWords({
          harness,
          delivered: names.filter((name) => !plan.skipped.some((skip) => skip.name === name)),
          skipped: plan.skipped,
        });
        const words =
          [deliveredWords, withheldNote]
            .filter((part): part is string => part !== null)
            .join(" · ") || null;
        if (plan.flags.length === 0) return yield* noPersonalMcp("none for the harness", words);
        // Sign-ins are put back only in the person's own home: a home that shares one set of
        // logins would hand them to everyone working there (docs/adr/0024).
        const signIns =
          allowSignIns && harness === "claude" && as !== null
            ? yield* claudeSignInsFor(
                readAt,
                dir,
                servers.filter((server) => !plan.skipped.some((skip) => skip.name === server.name)),
              )
            : null;
        const writer =
          as === null
            ? undefined
            : yield* harnessLayouts.ensureIdentity(as.accountId).pipe(
                Effect.map(
                  (identity): PersonExec => ({
                    person: identity,
                    user: as.user,
                    sessionId: session.id,
                    places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, identity),
                  }),
                ),
              );
        const encoder = new TextEncoder();
        yield* writeWorkspaceFiles(
          session,
          workspace,
          [...plan.files, ...(signIns === null ? [] : [signIns])].map((file) => ({
            path: file.path,
            bytes: encoder.encode(file.content),
            secret: true,
          })),
          "workspace-files",
          writer,
        );
        const delivered: PersonalMcp = {
          _tag: "Delivered",
          harness,
          flags: plan.flags,
          signIns: signIns?.path ?? null,
        };
        return { mcp: delivered, words };
      }).pipe(
        // Named by what failed, never by a value: a decrypt or a write names paths at most.
        Effect.catch((error) =>
          Effect.logWarning("session engine: MCP servers not delivered").pipe(
            Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(Cause.fail(error)) }),
            Effect.andThen(
              noPersonalMcp(
                "not delivered",
                personalMcpWithheldWords("they could not be read or written"),
              ),
            ),
          ),
        ),
      );
    };

    /**
     * pi's profile with the person's own MCP servers merged into its `mcp.json` (docs/adr/0024),
     * written with the rest of the profile: pi reads MCP servers only through an MCP extension
     * there. A list that cannot be read leaves the profile as the person sent it.
     */
    const withPersonalPiMcp = (
      plan: PiProfilePlan,
      accountId: string | null,
      projectId?: ProjectId,
    ) =>
      Effect.gen(function* () {
        const personal = accountId === null ? [] : yield* unsealedMcpServersOf(accountId);
        const orgServers = projectId === undefined ? [] : yield* organizationServersOf(projectId);
        const servers = mergeOrganizationServers(personal, orgServers);
        if (servers.length === 0) return plan;
        const at = path.posix.join(PI_PROFILE_HOME_DIR, PI_PROFILE_SECRET_FILE);
        const own = plan.files.find((file) => file.path === at);
        const merged = piMcpJsonWith(
          own === undefined ? null : new TextDecoder().decode(own.bytes),
          servers,
        );
        if (merged === null) {
          yield* Effect.logWarning(
            "session engine: MCP servers not merged into pi's profile · its mcp.json is not an object",
          );
          return plan;
        }
        const bytes = new TextEncoder().encode(merged);
        return {
          ...plan,
          files: [...plan.files.filter((file) => file.path !== at), { path: at, bytes }],
        };
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: MCP servers not merged into pi's profile").pipe(
            Effect.annotateLogs({ cause: Cause.pretty(Cause.fail(error)) }),
            Effect.as(plan),
          ),
        ),
      );

    return PersonalMcpDelivery.of({ personalMcpFor, keepMcpSignIn, withPersonalPiMcp });
  });
  static readonly layerNoDeps: Layer.Layer<
    PersonalMcpDelivery,
    never,
    WorkspaceFiles | PiProfilesRepo | McpServersRepo | SecretCipher | LinuxIdentitiesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PersonalMcpDelivery,
    never,
    | SealantPlatformServices
    | PiProfilesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | SecretCipher
    | McpServersRepo
    | LinuxIdentitiesRepo
    | SessionsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionListsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(WorkspaceFiles.layer))),
  );
}
