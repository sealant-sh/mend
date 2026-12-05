import type { ProofArtifactId } from "@mend/domain";
import { ProofMimeType } from "@mend/domain/workbench";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { MendDeviceRefused } from "./mend-errors.ts";
export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  type MendCommand,
  MendPageUnavailable,
  type MendProofMedia,
  MendProofMediaUnavailable,
  type MendRead,
  PAGE_DEADLINE,
  PAGE_VIEW_PATH,
  RAW_HEADERS_DEADLINE,
  answered,
  decodeChangeDiff,
  decodeChangeLandings,
  decodeChangeStats,
  decodeLanding,
  decodeLandingReport,
  MendHttp,
} from "./mend-client.ts";
import {
  MendPullRequestMergeAccess,
  type MendPullRequestMergeInput,
} from "./mend-pull-request-merge.ts";
import {
  MendChangeTour,
  MendChangePass,
  MendPullRequestDetail,
  MendPullRequestPage,
  type PullRequestSearch,
} from "./mend-pull-requests.ts";
import {
  MendChangeDiff,
  MendChangeLandings,
  MendChangeStats,
  MendLanding,
  MendLandingReport,
  MendPageFrame,
} from "./mend-workbench.ts";

const withinPageDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.timeoutOrElse(effect, {
    duration: PAGE_DEADLINE,
    orElse: () => Effect.fail(new MendPageUnavailable({ status: null })),
  });

/** A change in Mend: its stats, diff, tour, passes, landings, pull requests and merges, and the proof media and pages beside it. */
export interface MendChangesShape {
  /** `GET|HEAD /api/proof-artifacts/:id/media`, with current change access checked on every read. */
  readonly openProofMedia: (
    deviceToken: Redacted.Redacted,
    artifactId: ProofArtifactId,
    input: { readonly method: "GET" | "HEAD"; readonly range?: string | undefined },
  ) => Effect.Effect<MendProofMedia, MendProofMediaUnavailable | MendDeviceRefused, Scope.Scope>;
  readonly pageFrame: (
    deviceToken: Redacted.Redacted,
    pageId: string,
  ) => Effect.Effect<Redacted.Redacted, MendPageUnavailable | MendDeviceRefused>;
  readonly openPage: (
    deviceToken: Redacted.Redacted,
    pageId: string,
  ) => Effect.Effect<
    Stream.Stream<Uint8Array, MendPageUnavailable>,
    MendPageUnavailable | MendDeviceRefused,
    Scope.Scope
  >;
  /** `GET /api/changes/:id/stats`: how many files, lines added and removed, without the patch. */
  readonly changeStats: (deviceToken: string, changeId: string) => MendRead<MendChangeStats>;
  /** `GET /api/changes/:id/diff`: the change against its base, as git answers now. */
  readonly changeDiff: (deviceToken: string, changeId: string) => MendRead<MendChangeDiff>;
  /** Stored review tour and its durable inference pass status, visible with the change. */
  readonly changeTour: (deviceToken: string, changeId: string) => MendRead<MendChangeTour | null>;
  readonly changePasses: (
    deviceToken: string,
    changeId: string,
  ) => MendRead<ReadonlyArray<MendChangePass>>;
  /** Compose with the asking person's Mend inference settings and login. */
  readonly composeChangeTour: (
    deviceToken: string,
    changeId: string,
  ) => MendCommand<{ readonly queued: boolean }>;
  /** Current caller GitHub login, without searching any repositories. */
  readonly pullRequestIdentity: (deviceToken: string) => MendRead<{ readonly viewer: string }>;
  /** Search one visible project's PRs as the caller's own GitHub account. */
  readonly pullRequestList: (
    deviceToken: string,
    projectId: string,
    input: PullRequestSearch,
  ) => MendCommand<MendPullRequestPage>;
  /** Observe a PR using the caller's GitHub rights, after Mend checks project visibility. */
  readonly pullRequestDetail: (
    deviceToken: string,
    projectId: string,
    repository: string,
    number: number,
  ) => MendRead<MendPullRequestDetail>;
  /**
   * `GET /api/changes/:id/landings`, without a fetch of origin. The change's landing record,
   * what Mend observed about it, and whether the caller owns it.
   */
  readonly changeLandings: (deviceToken: string, changeId: string) => MendRead<MendChangeLandings>;
  /**
   * `POST /api/sessions/:id/land`. Mend commits what the agent left uncommitted under its own
   * ref, pushes the change to its branch on origin, and opens or updates its pull request when
   * asked.
   * The change's owner only (403 `LandingNotAllowed`); 409 `LandingNotStarted` when nothing is
   * new. The pull request step can take a while, within `MEND_RESPONSE_DEADLINE`.
   */
  readonly land: (
    deviceToken: string,
    sessionId: string,
    input: { readonly pullRequest: boolean },
  ) => MendCommand<MendLandingReport>;
  /**
   * `POST /api/landings/:id/refresh`: Mend asks GitHub, as the change's owner, for the landing's
   * pull request now and records what it said. The owner only (403 `LandingNotAllowed`).
   */
  /** Fresh GitHub merge methods and rights on the connected person's account. */
  readonly pullRequestMergeAccess: (
    deviceToken: string,
    projectId: string,
    repository: string,
    number: number,
  ) => MendRead<MendPullRequestMergeAccess>;
  /** Only an explicit merge request, never called by automatic landing. */
  readonly mergePullRequest: (
    deviceToken: string,
    projectId: string,
    number: number,
    input: MendPullRequestMergeInput,
  ) => MendCommand<void>;
  readonly refreshLanding: (deviceToken: string, landingId: string) => MendCommand<MendLanding>;
}

export const makeMendChanges: Effect.Effect<MendChangesShape, never, MendHttp> = Effect.gen(
  function* () {
    const { http, url, read, command, mendUrl } = yield* MendHttp;
    const pageResponse = (request: HttpClientRequest.HttpClientRequest) =>
      HttpClient.withScope(http)
        .execute(request)
        .pipe(
          Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.mapError(() => new MendPageUnavailable({ status: null })),
        );
    const openProofMedia: MendChangesShape["openProofMedia"] = (deviceToken, artifactId, input) =>
      Effect.gen(function* () {
        const request = HttpClientRequest.make(input.method)(
          url(`/api/proof-artifacts/${encodeURIComponent(artifactId)}/media`),
        ).pipe(
          HttpClientRequest.bearerToken(deviceToken),
          HttpClientRequest.setHeaders(input.range === undefined ? {} : { range: input.range }),
        );
        const response = yield* HttpClient.withScope(http)
          .execute(request)
          .pipe(
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.mapError(() => new MendProofMediaUnavailable({ status: null })),
            Effect.timeoutOrElse({
              duration: RAW_HEADERS_DEADLINE,
              orElse: () => Effect.fail(new MendProofMediaUnavailable({ status: null })),
            }),
          );
        const status = response.status;
        if (status === 401) return yield* new MendDeviceRefused({ operation: "proof media" });
        if (status !== 200 && status !== 206 && status !== 416)
          return yield* new MendProofMediaUnavailable({ status });
        const mimeType = Schema.decodeUnknownOption(ProofMimeType)(
          response.headers["content-type"],
        );
        const lengthText = response.headers["content-length"] ?? "";
        const length = Number(lengthText);
        const contentRange = response.headers["content-range"];
        if (
          Option.isNone(mimeType) ||
          !/^\d+$/.test(lengthText) ||
          !Number.isSafeInteger(length) ||
          length < 0 ||
          (input.method === "HEAD" && status !== 200) ||
          (status === 206 && !/^bytes \d+-\d+\/\d+$/.test(contentRange ?? "")) ||
          (status === 416 && (length !== 0 || !/^bytes \*\/\d+$/.test(contentRange ?? "")))
        )
          return yield* new MendProofMediaUnavailable({ status });
        return {
          status,
          mimeType: mimeType.value,
          length,
          contentRange,
          body: response.stream.pipe(
            Stream.mapError(() => new MendProofMediaUnavailable({ status })),
          ),
        };
      });
    const pageFrame: MendChangesShape["pageFrame"] = (deviceToken, pageId) =>
      Effect.scoped(
        Effect.gen(function* () {
          const response = yield* pageResponse(
            HttpClientRequest.get(
              url(`/api/pages/${encodeURIComponent(pageId)}/frame?appearance=light`),
            ).pipe(HttpClientRequest.bearerToken(deviceToken)),
          );
          if (response.status === 401)
            return yield* new MendDeviceRefused({ operation: "page frame" });
          if (response.status !== 200)
            return yield* new MendPageUnavailable({ status: response.status });
          const frame = yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(MendPageFrame)),
            Effect.mapError(() => new MendPageUnavailable({ status: 200 })),
          );
          const target = URL.parse(frame.url, mendUrl);
          if (
            target === null ||
            target.origin !== mendUrl.origin ||
            target.pathname !== PAGE_VIEW_PATH ||
            target.hash !== "" ||
            !target.searchParams.get("view") ||
            !(Date.parse(frame.expiresAt) > (yield* Clock.currentTimeMillis))
          )
            return yield* new MendPageUnavailable({ status: 200 });
          return Redacted.make(target.toString());
        }),
      ).pipe(withinPageDeadline);
    const openPage: MendChangesShape["openPage"] = (deviceToken, pageId) =>
      Effect.gen(function* () {
        const frame = yield* pageFrame(deviceToken, pageId);
        const response = yield* pageResponse(HttpClientRequest.get(Redacted.value(frame))).pipe(
          withinPageDeadline,
        );
        if (response.status !== 200)
          return yield* new MendPageUnavailable({ status: response.status });
        if (
          response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "text/html"
        )
          return yield* new MendPageUnavailable({ status: 200 });
        return response.stream.pipe(
          Stream.mapError(() => new MendPageUnavailable({ status: 200 })),
        );
      });
    const changeStats = (deviceToken: string, changeId: string) =>
      read(
        "GET /api/changes/:id/stats",
        `/api/changes/${encodeURIComponent(changeId)}/stats`,
        deviceToken,
        decodeChangeStats,
      );
    const changeDiff = (deviceToken: string, changeId: string) =>
      read(
        "GET /api/changes/:id/diff",
        `/api/changes/${encodeURIComponent(changeId)}/diff`,
        deviceToken,
        decodeChangeDiff,
      );
    const changeTour = (deviceToken: string, changeId: string) =>
      read(
        "GET /api/changes/:id/tour",
        `/api/changes/${encodeURIComponent(changeId)}/tour`,
        deviceToken,
        Schema.decodeUnknownEffect(Schema.NullOr(MendChangeTour)),
      );
    const changePasses = (deviceToken: string, changeId: string) =>
      read(
        "GET /api/changes/:id/passes",
        `/api/changes/${encodeURIComponent(changeId)}/passes`,
        deviceToken,
        Schema.decodeUnknownEffect(Schema.Array(MendChangePass)),
      );
    const composeChangeTour = (deviceToken: string, changeId: string) =>
      answered(
        command(
          "POST /api/changes/:id/tour",
          `/api/changes/${encodeURIComponent(changeId)}/tour`,
          deviceToken,
          {},
          Schema.decodeUnknownEffect(Schema.Struct({ queued: Schema.Boolean })),
        ),
        "POST /api/changes/:id/tour",
      );
    const pullRequestIdentity = (deviceToken: string) =>
      read(
        "GET /api/github/pull-request-identity",
        "/api/github/pull-request-identity",
        deviceToken,
        Schema.decodeUnknownEffect(Schema.Struct({ viewer: Schema.String })),
      );
    const pullRequestList = (deviceToken: string, projectId: string, input: PullRequestSearch) =>
      answered(
        command(
          "POST /api/projects/:id/pull-requests/search",
          `/api/projects/${encodeURIComponent(projectId)}/pull-requests/search`,
          deviceToken,
          input,
          Schema.decodeUnknownEffect(MendPullRequestPage),
        ),
        "POST /api/projects/:id/pull-requests/search",
      );
    const pullRequestDetail = (
      deviceToken: string,
      projectId: string,
      repository: string,
      number: number,
    ) =>
      read(
        "GET /api/projects/:id/pull-requests/:number",
        `/api/projects/${encodeURIComponent(projectId)}/pull-requests/${number}?repository=${encodeURIComponent(repository)}`,
        deviceToken,
        Schema.decodeUnknownEffect(MendPullRequestDetail),
      );
    const changeLandings = (deviceToken: string, changeId: string) =>
      read(
        "GET /api/changes/:id/landings",
        `/api/changes/${encodeURIComponent(changeId)}/landings`,
        deviceToken,
        decodeChangeLandings,
      );
    const land = (
      deviceToken: string,
      sessionId: string,
      input: { readonly pullRequest: boolean },
    ) =>
      answered(
        command(
          "POST /api/sessions/:id/land",
          `/api/sessions/${encodeURIComponent(sessionId)}/land`,
          deviceToken,
          { pullRequest: input.pullRequest, branch: null, title: null, body: null },
          decodeLandingReport,
        ),
        "POST /api/sessions/:id/land",
      );
    const refreshLanding = (deviceToken: string, landingId: string) =>
      answered(
        command(
          "POST /api/landings/:id/refresh",
          `/api/landings/${encodeURIComponent(landingId)}/refresh`,
          deviceToken,
          {},
          decodeLanding,
        ),
        "POST /api/landings/:id/refresh",
      );
    const pullRequestMergeAccess: MendChangesShape["pullRequestMergeAccess"] = (
      token,
      projectId,
      repository,
      number,
    ) =>
      read(
        "GET /api/projects/:id/pull-requests/:number/merge-access",
        `/api/projects/${encodeURIComponent(projectId)}/pull-requests/${number}/merge-access?${new URLSearchParams({ repository })}`,
        token,
        Schema.decodeUnknownEffect(MendPullRequestMergeAccess),
      );
    const mergePullRequest: MendChangesShape["mergePullRequest"] = (
      token,
      projectId,
      number,
      input,
    ) =>
      command(
        "POST /api/projects/:id/pull-requests/:number/merge",
        `/api/projects/${encodeURIComponent(projectId)}/pull-requests/${number}/merge`,
        token,
        input,
        null,
      ).pipe(Effect.asVoid);

    return MendChanges.of({
      openProofMedia,
      pageFrame,
      openPage,
      changeStats,
      changeDiff,
      changeTour,
      changePasses,
      composeChangeTour,
      pullRequestIdentity,
      pullRequestList,
      pullRequestDetail,
      changeLandings,
      land,
      pullRequestMergeAccess,
      mergePullRequest,
      refreshLanding,
    });
  },
);

/** A change in Mend: its stats, diff, tour, passes, landings, pull requests and merges, and the proof media and pages beside it. */
export class MendChanges extends Context.Service<MendChanges, MendChangesShape>()(
  "@mend/t3-gateway/MendChanges",
) {
  static readonly layer: Layer.Layer<MendChanges, never, MendHttp> = Layer.effect(
    MendChanges,
    makeMendChanges,
  );
}
