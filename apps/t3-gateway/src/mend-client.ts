import { LoginClass } from "@mend/domain/workbench";
import { Person, ProofMimeType, RemovalBlocker } from "@mend/domain/workbench";
import { SourceControlRepositoryInfo } from "@mend/t3-contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { GatewayConfig } from "./config.ts";
import { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  MendActiveSession,
  MendChangeDiff,
  MendConversationWait,
  MendItem,
  MendProject,
  MendChangeLandings,
  MendChangeStats,
  MendLanding,
  MendLandingReport,
  MendRangeDiff,
  MendWorktreeContents,
  MendWorktreeDetail,
  MendFileListing,
  MendSkill,
  MendPastedImage,
  MendProjectDetail,
  MendRemovalReport,
  MendShell,
  MendUpgradeTicket,
  MendRequest,
  MendSession,
  MendSessionDetail,
  MendTurn,
  MendTurnSteer,
  MendWorkspaceRetirement,
  MendLocalWorktree,
  MendWorktreeCheckout,
  MendWorktreeListing,
} from "./mend-workbench.ts";

/** The decoded answer of a command that has one. */
export const answered = <A>(effect: MendCommand<A | undefined>, operation: string): MendCommand<A> =>
  Effect.flatMap(effect, (value) =>
    value === undefined
      ? Effect.fail(new MendUnavailable({ operation, status: null, cause: null }))
      : Effect.succeed(value),
  );

/**
 * The gateway's view of Mend: an ordinary HTTP client of `/api`, calling as the person who paired
 * (ADR 0012, "A gateway, not a provider"). It does not import `@mend/api-contracts` (Effect
 * beta.93); it decodes only the fields it reads, so Mend can add fields freely.
 */

/**
 * A second more than Mend's ten-second wait to prepare a captured or checkpoint file
 * (`RawPreparationWait` in @mend/store), so a cold file usually gets Mend's `RawFilePreparing`
 * rather than this deadline. Either one shows the preview as unavailable.
 */
export const RAW_HEADERS_DEADLINE = Duration.seconds(11);

export const PAGE_DEADLINE = Duration.seconds(11);
export const PAGE_VIEW_PATH = "/api/page-view";

/** A scoped response from Mend's raw endpoint; no upstream request or cause escapes. */
export interface MendRawFile {
  readonly captureId: string | null;
  readonly status: 200 | 206 | 416;
  readonly canonicalPath: Redacted.Redacted;
  readonly revision: string;
  /** The file's device and inode, hashed: kept through an in-place edit, new for a replacement. */
  readonly identity: string;
  readonly length: number;
  readonly contentRange: string | undefined;
  readonly body: Stream.Stream<Uint8Array, MendRawFileUnavailable>;
}

export interface MendRawFileRequest {
  /** The capture a grant is pinned to (null: none); absent when minting accepts any. */
  readonly captureId?: string | null;
  readonly path: Redacted.Redacted;
  readonly within: Redacted.Redacted;
  readonly method: "GET" | "HEAD";
  readonly range?: string | undefined;
}

export class MendRawFileUnavailable extends Schema.TaggedError<MendRawFileUnavailable>()(
  "MendRawFileUnavailable",
  { status: Schema.NullOr(Schema.Number) },
) {}

/** A durable proof blob, checked against the caller's current change visibility by Mend. */
export interface MendProofMedia {
  readonly status: 200 | 206 | 416;
  readonly mimeType: ProofMimeType;
  readonly length: number;
  readonly contentRange: string | undefined;
  readonly body: Stream.Stream<Uint8Array, MendProofMediaUnavailable>;
}

export class MendProofMediaUnavailable extends Schema.TaggedError<MendProofMediaUnavailable>()(
  "MendProofMediaUnavailable",
  { status: Schema.NullOr(Schema.Number) },
) {}

export class MendPageUnavailable extends Schema.TaggedError<MendPageUnavailable>()(
  "MendPageUnavailable",
  { status: Schema.NullOr(Schema.Number) },
) {}

/** The platforms Mend's `POST /api/pair` accepts (`DEVICE_PLATFORMS` in @mend/api-contracts). */
export type MendDevicePlatform = "ios" | "android" | "web" | "desktop" | "other";

/** What the gateway reads from Mend's `PairClaimResult`. */
export const PairClaim = Schema.Struct({
  token: Schema.String,
  user: Schema.Struct({ id: Schema.String, name: Schema.String, email: Schema.String }),
  device: Schema.Struct({ id: Schema.String, name: Schema.String }),
});
export type PairClaim = typeof PairClaim.Type;

/**
 * What the gateway reads from one entry of Mend's `GET /api/harnesses/models`
 * (`HarnessModelCatalog` in @mend/domain): a harness's models in picker order, the efforts its CLI
 * accepts, and whether a launch may ask for priority processing.
 */
export const MendHarnessModel = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  isDefault: Schema.Boolean,
  /** The efforts this model takes when fewer than its harness's; null means the harness's. */
  efforts: Schema.NullOr(Schema.Array(Schema.String)),
});
export const MendHarnessCatalog = Schema.Struct({
  harness: Schema.String,
  models: Schema.Array(MendHarnessModel),
  defaultModel: Schema.NullOr(Schema.String),
  efforts: Schema.Array(Schema.String),
});
export type MendHarnessCatalog = typeof MendHarnessCatalog.Type;
export const decodeHarnessCatalogs = Schema.decodeUnknownEffect(Schema.Array(MendHarnessCatalog));

/** `ProjectBranch` in @mend/api-contracts: a branch of the project's store. */
export const MendBranch = Schema.Struct({ name: Schema.String, isDefault: Schema.Boolean });
export type MendBranch = typeof MendBranch.Type;
export const decodeBranches = Schema.decodeUnknownEffect(Schema.Array(MendBranch));

export const MendGithubRepository = Schema.Struct({
  ...SourceControlRepositoryInfo.fields,
  cloneUrl: Schema.String,
});
/** Repository identity and Mend's picker transport choice, from the caller's GitHub login. */
export type MendGithubRepository = typeof MendGithubRepository.Type;

/**
 * The person's connected accounts, from `GET /api/me/sealant` (`SealantIdentity` in
 * @mend/api-contracts). Mend never returns secret material here.
 */
export const MendConnectedAccountWire = Schema.Struct({
  id: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
  provider: Schema.String,
  name: Schema.String,
  isDefault: Schema.optional(Schema.Boolean),
  status: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  login: Schema.optional(LoginClass),
});
export type MendConnectedAccount = Omit<typeof MendConnectedAccountWire.Type, "isDefault"> & {
  readonly isDefault: boolean;
};
/** `GET /api/me/settle-settings`: what settling a thread does beside settling it. */
export const decodeSettleSettings = Schema.decodeUnknownEffect(
  Schema.Struct({ stopSessionOnSettle: Schema.Boolean }),
);

export const decodeConnectedAccounts = Schema.decodeUnknownEffect(
  Schema.Struct({ accounts: Schema.Array(MendConnectedAccountWire) }),
);

/** Mend refused the pairing code: unknown, or already claimed or expired. */
export class MendPairingRefused extends Schema.TaggedError<MendPairingRefused>()(
  "MendPairingRefused",
  {
    reason: Schema.Literals(["unknown-code", "spent-code"]),
  },
) {
  override get message(): string {
    return `Mend refused the pairing code (${this.reason}).`;
  }
}

/**
 * Mend refused the claim without looking at the code: too many failed codes from the client's
 * address. `retryAfterSeconds` is Mend's own answer, or null when its body did not carry one.
 */
export class MendPairingRateLimited extends Schema.TaggedError<MendPairingRateLimited>()(
  "MendPairingRateLimited",
  {
    retryAfterSeconds: Schema.NullOr(Schema.Int),
  },
) {
  override get message(): string {
    return "Mend refused the pairing claim: too many failed codes from this address.";
  }
}

/** Mend's `PairingRateLimited` body (`@mend/api-contracts`, not imported here). */
export const PairingRateLimitedBody = Schema.Struct({ retryAfterSeconds: Schema.Int });

/**
 * Mend refused a command with one of its typed errors: the session is not the caller's to steer
 * (403 `SessionNotSteerable`), its agent is not live (409 `ProtocolSessionNotLive`), the request
 * was already answered (409 `AgentRequestResolved`), and so on. `tag` and `message` are Mend's.
 */
export class MendCommandRefused extends Schema.TaggedError<MendCommandRefused>()(
  "MendCommandRefused",
  {
    operation: Schema.String,
    status: Schema.Number,
    tag: Schema.NullOr(Schema.String),
    detail: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ?? `Mend refused ${this.operation} (${this.tag ?? this.status}).`;
  }
}

/**
 * Mend refused a launch for a reason the session itself answers: the launch races another, or
 * finds the agent up. A 422 carries only words (`session_starting`, `session_active`); a 409 is
 * `SessionMovedOn` or `SessionAgentLive` (SLNT-167). Either way the caller reads the session.
 */
export const launchRacedOrLive = (error: MendCommandRefused): boolean =>
  error.status === 422 || error.status === 409;

/** A command as the person: Mend's answer, or why it did not take it. */
export type MendCommand<A> = Effect.Effect<
  A,
  MendDeviceRefused | MendNotFound | MendCommandRefused | MendUnavailable
>;

/** The answer a request takes (`RespondAgentRequest` in @mend/api-contracts). */
export type MendRequestResponse =
  | { readonly decision: "accept" | "accept-for-session" | "decline" | "cancel" }
  | { readonly answers: Readonly<Record<string, ReadonlyArray<string>>> };

/**
 * What a protocol launch may name (`LaunchRequest` in @mend/api-contracts). Anything left out is
 * Mend's to choose: the request's, else what the session's last protocol agent recorded (mend#493),
 * else the catalog's default.
 */
export interface MendLaunchOptions {
  readonly speed?: "standard" | "fast";
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly permissionMode?: "bypass" | "ask" | undefined;
}

/** A new session in a new worktree of a project (`NewWorkbenchSession` in @mend/api-contracts). */
export interface MendNewSession {
  readonly harness: string;
  readonly label: string | null;
  /** The new worktree's name; null lets Mend name it. */
  readonly name: string | null;
  /** The branch or sha the worktree starts from; null is the project's default branch. */
  readonly base: string | null;
}

/** Explicit named-branch provisioning, with no conversation or agent turn. */
export interface MendNewWorktree {
  readonly name: null;
  readonly base: null;
  readonly targetBranch: {
    readonly refName: string;
    readonly newRefName?: string;
  };
}

/** A read of the person's workbench: Mend's answer, or why there is none. */
export type MendRead<A> = Effect.Effect<A, MendDeviceRefused | MendNotFound | MendUnavailable>;

/**
 * What Mend answered a worktree or project removal (docs/adr/0007-landing.md, "Worktree
 * removal"). `Refused` carries Mend's blockers, never its words, which may offer a force no client
 * outside Mend has. `Unreadable` is any other refusal, or one whose body did not decode.
 */
export type MendRemoval =
  | { readonly _tag: "Removed" }
  | {
      readonly _tag: "Refused";
      readonly blockers: readonly [RemovalBlocker, ...Array<RemovalBlocker>];
      readonly forceWouldLift: boolean;
    }
  | { readonly _tag: "NotChangeOwner"; readonly owner: Person }
  | { readonly _tag: "NotFound" }
  | { readonly _tag: "Unreadable"; readonly status: number; readonly tag: string | null };

export type MendContentsQuestion =
  | { readonly path: string; readonly at: string | null }
  | {
      readonly query: string;
      readonly caseSensitive: boolean;
      readonly wholeWord: boolean;
      readonly regex: boolean;
      readonly limit: number;
    };


export const decodeProjects = Schema.decodeUnknownEffect(Schema.Array(MendProject));
export const decodeProjectDetail = Schema.decodeUnknownEffect(MendProjectDetail);
export const decodeTurns = Schema.decodeUnknownEffect(Schema.Array(MendTurn));
export const decodeRequests = Schema.decodeUnknownEffect(Schema.Array(MendRequest));
export const decodeItems = Schema.decodeUnknownEffect(Schema.Array(MendItem));
export const decodeSessionDetail = Schema.decodeUnknownEffect(MendSessionDetail);
export const decodeChangeDiff = Schema.decodeUnknownEffect(MendChangeDiff);
export const decodeActiveSessions = Schema.decodeUnknownEffect(Schema.Array(MendActiveSession));
export const decodeConversationWait = Schema.decodeUnknownEffect(Schema.NullOr(MendConversationWait));
export const decodeWorkspaceRetirement = Schema.decodeUnknownEffect(
  Schema.NullOr(MendWorkspaceRetirement),
);
export const decodeTurnSteer = Schema.decodeUnknownEffect(MendTurnSteer);
export const decodeTurn = Schema.decodeUnknownEffect(MendTurn);
export const decodeWorktreeListing = Schema.decodeUnknownEffect(MendWorktreeListing);
export const decodeLocalWorktree = Schema.decodeUnknownEffect(MendLocalWorktree);
export const decodeLocalWorktreeOrNull = Schema.decodeUnknownEffect(Schema.NullOr(MendLocalWorktree));
export const decodeWorktreeCheckout = Schema.decodeUnknownEffect(MendWorktreeCheckout);
export const decodeSession = Schema.decodeUnknownEffect(MendSession);
export const decodeRequest = Schema.decodeUnknownEffect(MendRequest);
export const decodeRemovalReport = Schema.decodeUnknownEffect(MendRemovalReport);
export const decodePastedImage = Schema.decodeUnknownEffect(MendPastedImage);
export const decodeShell = Schema.decodeUnknownEffect(MendShell);
export const decodeUpgradeTicket = Schema.decodeUnknownEffect(MendUpgradeTicket);
export const decodeFileListing = Schema.decodeUnknownEffect(MendFileListing);
export const decodeSkills = Schema.decodeUnknownEffect(Schema.Array(MendSkill));
export const decodeChangeStats = Schema.decodeUnknownEffect(MendChangeStats);
export const decodeChangeLandings = Schema.decodeUnknownEffect(MendChangeLandings);
export const decodeLandingReport = Schema.decodeUnknownEffect(MendLandingReport);
export const decodeLanding = Schema.decodeUnknownEffect(MendLanding);
export const decodeWorktreeDetail = Schema.decodeUnknownEffect(MendWorktreeDetail);
export const decodeRangeDiff = Schema.decodeUnknownEffect(MendRangeDiff);
export const decodeWorktreeContents = Schema.decodeUnknownEffect(MendWorktreeContents);
export const MendErrorBody = Schema.Struct({
  _tag: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});
export const decodeErrorBody = Schema.decodeUnknownOption(MendErrorBody);
export const MendNotFoundBody = Schema.Struct({
  _tag: Schema.Literals(["NotFound", "WorktreeNotFound"]),
  id: Schema.String,
});
export const decodeNotFoundBody = Schema.decodeUnknownOption(MendNotFoundBody);
/** `RemovalRefused` (409) and `RemovalForbidden` (403) in @mend/api-contracts. */
export const decodeRemovalRefusal = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({
      _tag: Schema.Literal("RemovalRefused"),
      blockers: Schema.NonEmptyArray(RemovalBlocker),
      forceWouldLift: Schema.Boolean,
    }),
    Schema.Struct({ _tag: Schema.Literal("RemovalForbidden"), owner: Person }),
  ]),
);
export const readJson = (
  operation: string,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<unknown, MendUnavailable> =>
  response.json.pipe(
    Effect.mapError((cause) => new MendUnavailable({ operation, status: response.status, cause })),
  );

/** The body of a command that is a `DELETE`: it has none. */
export const DELETE: unique symbol = Symbol("DELETE");

/**
 * How long a call waits for Mend's response to begin. Generous: starting a session's workspace can
 * take tens of seconds. The event stream's response begins at once and is then read for as long as
 * it lasts.
 */
export const MEND_RESPONSE_DEADLINE = "2 minutes";

/** An event stream silent past two of Mend's 25-second heartbeats is dead, and opened again. */
export const EVENTS_IDLE = "60 seconds";

/**
 * How every Mend client reaches the configured Mend: its URL, one `HttpClient`, and the read,
 * command, removal, contents and raw-file requests they share, each with Mend's answers read the
 * same way.
 */
export interface MendHttpShape {
  readonly mendUrl: URL;
  readonly http: HttpClient.HttpClient;
  readonly url: (path: string) => URL;
  readonly send: (
    operation: string,
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, MendUnavailable>;
  /** A JSON read as the person: 401 is a refused device, 404 is nothing there. */
  readonly read: <A>(
    operation: string,
    path: string,
    deviceToken: string,
    decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
  ) => MendRead<A>;
  /** A JSON command as the person; any other 4xx is Mend's typed refusal, read from its body. */
  readonly command: <A>(
    operation: string,
    path: string,
    deviceToken: string,
    body: unknown,
    decode: ((value: unknown) => Effect.Effect<A, Schema.SchemaError>) | null,
    method?: "POST" | "PUT",
  ) => MendCommand<A | undefined>;
  readonly removal: (
    operation: string,
    path: string,
    deviceToken: string,
  ) => Effect.Effect<MendRemoval, MendDeviceRefused | MendUnavailable>;
  readonly openRawAt: (
    deviceToken: Redacted.Redacted,
    collection: "projects" | "worktrees",
    id: string,
    input: MendRawFileRequest,
  ) => Effect.Effect<MendRawFile, MendRawFileUnavailable | MendDeviceRefused, Scope.Scope>;
  readonly contentsAt: (
    deviceToken: string,
    collection: "projects" | "worktrees",
    id: string,
    question: MendContentsQuestion,
  ) => MendCommand<MendWorktreeContents>;
}

export class MendHttp extends Context.Service<MendHttp, MendHttpShape>()(
  "@mend/t3-gateway/MendHttp",
) {}

export const makeMendHttp: Effect.Effect<MendHttpShape, never, GatewayConfig | HttpClient.HttpClient> =
  Effect.gen(function* () {
    const config = yield* GatewayConfig;
    const http = yield* HttpClient.HttpClient;
    const url = (path: string) => new URL(path, config.mendUrl);
    const send = (operation: string, request: HttpClientRequest.HttpClientRequest) =>
      http.execute(request).pipe(
        Effect.mapError((cause) => new MendUnavailable({ operation, status: null, cause })),
        // A Mend that takes the connection and never answers is Mend not answering.
        Effect.timeoutOrElse({
          duration: MEND_RESPONSE_DEADLINE,
          orElse: () =>
            Effect.fail(
              new MendUnavailable({
                operation,
                status: null,
                cause: `no response within ${MEND_RESPONSE_DEADLINE}`,
              }),
            ),
        }),
      );
    /** A JSON read as the person: 401 is a refused device, 404 is nothing there. */
    const read = <A>(
      operation: string,
      path: string,
      deviceToken: string,
      decode: (body: unknown) => Effect.Effect<A, Schema.SchemaError>,
    ): MendRead<A> =>
      Effect.gen(function* () {
        const response = yield* send(
          operation,
          HttpClientRequest.get(url(path)).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bearerToken(deviceToken),
          ),
        );
        if (response.status === 401) return yield* new MendDeviceRefused({ operation });
        if (response.status === 404) return yield* new MendNotFound({ operation });
        if (response.status !== 200) {
          return yield* new MendUnavailable({ operation, status: response.status, cause: null });
        }
        const body = yield* readJson(operation, response);
        return yield* decode(body).pipe(
          Effect.mapError(
            (cause) => new MendUnavailable({ operation, status: response.status, cause }),
          ),
        );
      });
    /**
     * A JSON command as the person. 401 is a refused device and 404 is nothing there; any other
     * 4xx is Mend's typed refusal, read from its body.
     */
    const command = <A>(
      operation: string,
      path: string,
      deviceToken: string,
      body: unknown,
      decode: ((value: unknown) => Effect.Effect<A, Schema.SchemaError>) | null,
      method: "POST" | "PUT" = "POST",
    ): MendCommand<A | undefined> =>
      Effect.gen(function* () {
        const request =
          body === DELETE
            ? HttpClientRequest.delete(url(path))
            : (method === "PUT"
                ? HttpClientRequest.put(url(path))
                : HttpClientRequest.post(url(path))
              ).pipe(HttpClientRequest.bodyJsonUnsafe(body));
        const response = yield* send(
          operation,
          request.pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(deviceToken)),
        );
        if (response.status === 401) return yield* new MendDeviceRefused({ operation });
        if (response.status === 404) return yield* new MendNotFound({ operation });
        if (response.status >= 400 && response.status < 500) {
          const refusal = decodeErrorBody(
            yield* response.json.pipe(Effect.orElseSucceed((): unknown => null)),
          );
          return yield* new MendCommandRefused({
            operation,
            status: response.status,
            tag: refusal._tag === "Some" ? (refusal.value._tag ?? null) : null,
            detail: refusal._tag === "Some" ? (refusal.value.message ?? null) : null,
          });
        }
        if (response.status < 200 || response.status >= 300) {
          return yield* new MendUnavailable({ operation, status: response.status, cause: null });
        }
        if (decode === null) return undefined;
        const value = yield* readJson(operation, response);
        return yield* decode(value).pipe(
          Effect.mapError(
            (cause) => new MendUnavailable({ operation, status: response.status, cause }),
          ),
        );
      });
    const removal = (operation: string, path: string, deviceToken: string) =>
      Effect.gen(function* () {
        const response = yield* send(
          operation,
          HttpClientRequest.delete(url(path)).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bearerToken(deviceToken),
          ),
        );
        if (response.status === 401) return yield* new MendDeviceRefused({ operation });
        if (response.status === 200) {
          yield* decodeRemovalReport(yield* readJson(operation, response)).pipe(
            Effect.mapError(
              (cause) => new MendUnavailable({ operation, status: response.status, cause }),
            ),
          );
          return { _tag: "Removed" } as const;
        }
        if (response.status === 404) return { _tag: "NotFound" } as const;
        if (response.status < 400 || response.status >= 500) {
          return yield* new MendUnavailable({ operation, status: response.status, cause: null });
        }
        const body = yield* response.json.pipe(Effect.orElseSucceed((): unknown => null));
        const refusal = Option.getOrNull(decodeRemovalRefusal(body));
        if (refusal?._tag === "RemovalRefused" && response.status === 409) {
          return {
            _tag: "Refused",
            blockers: refusal.blockers,
            forceWouldLift: refusal.forceWouldLift,
          } as const;
        }
        if (refusal?._tag === "RemovalForbidden" && response.status === 403) {
          return { _tag: "NotChangeOwner", owner: refusal.owner } as const;
        }
        const words = decodeErrorBody(body);
        return {
          _tag: "Unreadable",
          status: response.status,
          tag: words._tag === "Some" ? (words.value._tag ?? null) : null,
        } as const;
      });
    const openRawAt = (
      deviceToken: Redacted.Redacted,
      collection: "projects" | "worktrees",
      id: string,
      input: MendRawFileRequest,
    ): Effect.Effect<MendRawFile, MendRawFileUnavailable | MendDeviceRefused, Scope.Scope> =>
      Effect.gen(function* () {
        const query = new URLSearchParams({
          path: Redacted.value(input.path),
          within: Redacted.value(input.within),
        });
        if (input.captureId !== undefined && input.captureId !== null)
          query.set("capture", input.captureId);
        const request = HttpClientRequest.make(input.method)(
          url(`/api/${collection}/${encodeURIComponent(id)}/raw?${query}`),
        ).pipe(
          HttpClientRequest.bearerToken(deviceToken),
          HttpClientRequest.setHeaders(input.range === undefined ? {} : { range: input.range }),
        );
        const response = yield* HttpClient.withScope(http)
          .execute(request)
          .pipe(
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.mapError(() => new MendRawFileUnavailable({ status: null })),
            Effect.timeoutOrElse({
              duration: RAW_HEADERS_DEADLINE,
              orElse: () => Effect.fail(new MendRawFileUnavailable({ status: null })),
            }),
          );
        const status = response.status;
        if (status === 401) return yield* new MendDeviceRefused({ operation: "worktree raw" });
        if (status !== 200 && status !== 206 && status !== 416)
          return yield* new MendRawFileUnavailable({ status });
        const canonicalPath = yield* Effect.try({
          try: () => decodeURIComponent(response.headers["x-mend-file-path"] ?? ""),
          catch: () => new MendRawFileUnavailable({ status }),
        });
        const lengthText = response.headers["content-length"] ?? "";
        const length = Number(lengthText);
        const revision = response.headers["x-mend-file-revision"] ?? "";
        const identity = response.headers["x-mend-file-identity"] ?? "";
        const contentRange = response.headers["content-range"];
        const captureId = response.headers["x-mend-capture-id"] ?? null;
        if (
          (captureId !== null && !/^[a-f0-9]{64}$/.test(captureId)) ||
          (input.captureId !== undefined && captureId !== input.captureId) ||
          !/^\d+$/.test(lengthText) ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          !/^[a-f0-9]{64}$/.test(revision) ||
          !/^[a-f0-9]{64}$/.test(identity) ||
          canonicalPath === "" ||
          (status === 206 && !/^bytes \d+-\d+\/\d+$/.test(contentRange ?? "")) ||
          (status === 416 && !/^bytes \*\/\d+$/.test(contentRange ?? ""))
        )
          return yield* new MendRawFileUnavailable({ status });
        return {
          status,
          canonicalPath: Redacted.make(canonicalPath),
          captureId,
          revision,
          identity,
          length,
          contentRange,
          body: response.stream.pipe(
            Stream.mapError(() => new MendRawFileUnavailable({ status })),
          ),
        };
      });
    const contentsAt = (
      deviceToken: string,
      collection: "projects" | "worktrees",
      id: string,
      question:
        | { readonly path: string; readonly at: string | null }
        | {
            readonly query: string;
            readonly caseSensitive: boolean;
            readonly wholeWord: boolean;
            readonly regex: boolean;
            readonly limit: number;
          },
    ): MendCommand<MendWorktreeContents> => {
      const operation = `GET /api/${collection}/:id/contents`;
      const query = new URLSearchParams();
      if ("path" in question) {
        query.set("path", question.path);
        if (question.at !== null) query.set("at", question.at);
      } else {
        query.set("query", question.query);
        query.set("caseSensitive", String(question.caseSensitive));
        query.set("wholeWord", String(question.wholeWord));
        query.set("regex", String(question.regex));
        query.set("limit", String(question.limit));
      }
      return Effect.gen(function* () {
        const response = yield* send(
          operation,
          HttpClientRequest.get(
            url(`/api/${collection}/${encodeURIComponent(id)}/contents?${query.toString()}`),
          ).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(deviceToken)),
        );
        if (response.status === 401) return yield* new MendDeviceRefused({ operation });
        if (response.status === 404) {
          const missing = decodeNotFoundBody(
            yield* response.json.pipe(Effect.orElseSucceed((): unknown => null)),
          );
          const noFile =
            "path" in question &&
            missing._tag === "Some" &&
            missing.value._tag === "NotFound" &&
            missing.value.id === question.path;
          if (noFile) return { file: null, search: null };
          return yield* new MendNotFound({ operation });
        }
        if (response.status >= 400 && response.status < 500) {
          const refusal = decodeErrorBody(
            yield* response.json.pipe(Effect.orElseSucceed((): unknown => null)),
          );
          return yield* new MendCommandRefused({
            operation,
            status: response.status,
            tag: refusal._tag === "Some" ? (refusal.value._tag ?? null) : null,
            detail: refusal._tag === "Some" ? (refusal.value.message ?? null) : null,
          });
        }
        if (response.status !== 200) {
          return yield* new MendUnavailable({ operation, status: response.status, cause: null });
        }
        const body = yield* readJson(operation, response);
        return yield* decodeWorktreeContents(body).pipe(
          Effect.mapError(
            (cause) => new MendUnavailable({ operation, status: response.status, cause }),
          ),
        );
      });
    };

    return MendHttp.of({
      mendUrl: config.mendUrl,
      http,
      url,
      send,
      read,
      command,
      removal,
      openRawAt,
      contentsAt,
    });
  });

/** Speaks to the configured Mend through whatever `HttpClient` it is given. */
export const MendHttpLive: Layer.Layer<MendHttp, never, GatewayConfig | HttpClient.HttpClient> =
  Layer.effect(MendHttp, makeMendHttp);
