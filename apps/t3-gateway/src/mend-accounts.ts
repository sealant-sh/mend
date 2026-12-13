import { isChosenDefault } from "@mend/domain/default-login";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { MendDeviceRefused, MendUnavailable } from "./mend-errors.ts";
export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  type MendCommand,
  MendCommandRefused,
  type MendConnectedAccount,
  type MendDevicePlatform,
  MendHarnessCatalog,
  MendPairingRateLimited,
  MendPairingRefused,
  type MendRead,
  PairClaim,
  PairingRateLimitedBody,
  decodeConnectedAccounts,
  decodeHarnessCatalogs,
  decodeSettleSettings,
  readJson,
  MendHttp,
} from "./mend-client.ts";

/** Pairing a device, checking it, and a person's connected accounts, settings and harness models in Mend. */
export interface MendAccountsShape {
  /**
   * `POST /api/pair`: spends the code and returns a device token for its person. `forwardedFor`
   * is the `x-forwarded-for` the gateway sends: the client's chain plus the address the gateway
   * saw, so Mend counts failed claims per client rather than one bucket for the gateway.
   */
  readonly claimPairing: (input: {
    readonly code: string;
    readonly name: string;
    readonly platform: MendDevicePlatform;
    readonly forwardedFor: string | undefined;
  }) => Effect.Effect<PairClaim, MendPairingRefused | MendPairingRateLimited | MendUnavailable>;
  /**
   * Whether Mend still accepts a device token. Mend has no `GET /api/me`; `GET /api/me/devices`
   * is the smallest read every signed-in person may make, and it answers 401 once the device is
   * revoked or its person deactivated.
   */
  readonly checkDevice: (
    deviceToken: string,
  ) => Effect.Effect<"accepted" | "refused", MendUnavailable>;
  /** `GET /api/me/sealant`, as the person who paired: the logins Mend holds for them. */
  readonly connectedAccounts: (
    deviceToken: string,
  ) => Effect.Effect<ReadonlyArray<MendConnectedAccount>, MendDeviceRefused | MendUnavailable>;
  /** `GET /api/me/settle-settings`, as the person who paired: whether a settle stops the session. */
  readonly settleSettings: (
    deviceToken: string,
  ) => MendRead<{ readonly stopSessionOnSettle: boolean }>;
  /** Disconnect the caller's exact connected login, through Mend's existing account route. */
  readonly disconnectAccount: (deviceToken: string, accountId: string) => MendCommand<void>;
  /** `GET /api/harnesses/models`, as the person who paired: Mend's model catalog. */
  readonly listHarnessModels: (
    deviceToken: string,
    refresh?: boolean,
  ) => Effect.Effect<ReadonlyArray<MendHarnessCatalog>, MendDeviceRefused | MendUnavailable>;
}

export const makeMendAccounts: Effect.Effect<MendAccountsShape, never, MendHttp> = Effect.gen(
  function* () {
    const { url, send, read } = yield* MendHttp;
    const claimPairing = Effect.fnUntraced(function* ({
      forwardedFor,
      ...claim
    }: {
      readonly code: string;
      readonly name: string;
      readonly platform: MendDevicePlatform;
      readonly forwardedFor: string | undefined;
    }) {
      const operation = "POST /api/pair";
      const response = yield* send(
        operation,
        HttpClientRequest.post(url("/api/pair")).pipe(
          HttpClientRequest.acceptJson,
          forwardedFor === undefined
            ? (request) => request
            : HttpClientRequest.setHeader("x-forwarded-for", forwardedFor),
          HttpClientRequest.bodyJsonUnsafe(claim),
        ),
      );
      switch (response.status) {
        case 200: {
          const body = yield* readJson(operation, response);
          return yield* Schema.decodeUnknownEffect(PairClaim)(body).pipe(
            Effect.mapError(
              (cause) => new MendUnavailable({ operation, status: response.status, cause }),
            ),
          );
        }
        case 404:
          return yield* new MendPairingRefused({ reason: "unknown-code" });
        case 410:
          return yield* new MendPairingRefused({ reason: "spent-code" });
        case 429: {
          const body = yield* response.json.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(PairingRateLimitedBody)),
            Effect.option,
          );
          return yield* new MendPairingRateLimited({
            retryAfterSeconds: Option.getOrNull(Option.map(body, (b) => b.retryAfterSeconds)),
          });
        }
        default:
          return yield* new MendUnavailable({
            operation,
            status: response.status,
            cause: null,
          });
      }
    });
    const checkDevice = Effect.fnUntraced(function* (deviceToken: string) {
      const operation = "GET /api/me/devices";
      const response = yield* send(
        operation,
        HttpClientRequest.get(url("/api/me/devices")).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(deviceToken),
        ),
      );
      if (response.status === 200) return "accepted" as const;
      if (response.status === 401) return "refused" as const;
      return yield* new MendUnavailable({ operation, status: response.status, cause: null });
    });
    const connectedAccounts = Effect.fn("MendClient.connectedAccounts")(function* (
      deviceToken: string,
    ) {
      const operation = "GET /api/me/sealant";
      const response = yield* send(
        operation,
        HttpClientRequest.get(url("/api/me/sealant")).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(deviceToken),
        ),
      );
      if (response.status === 401) return yield* new MendDeviceRefused({ operation });
      if (response.status !== 200) {
        return yield* new MendUnavailable({ operation, status: response.status, cause: null });
      }
      const body = yield* readJson(operation, response);
      return yield* decodeConnectedAccounts(body).pipe(
        Effect.map((identity) =>
          identity.accounts.map(
            (account): MendConnectedAccount => ({
              ...account,
              isDefault: isChosenDefault(account),
            }),
          ),
        ),
        Effect.mapError(
          (cause) => new MendUnavailable({ operation, status: response.status, cause }),
        ),
      );
    });
    const settleSettings = (deviceToken: string) =>
      read(
        "GET /api/me/settle-settings",
        "/api/me/settle-settings",
        deviceToken,
        decodeSettleSettings,
      );
    const disconnectAccount: MendAccountsShape["disconnectAccount"] = Effect.fnUntraced(
      function* (deviceToken, accountId) {
        const operation = "DELETE /api/me/sealant/accounts/:id";
        const response = yield* send(
          operation,
          HttpClientRequest.delete(
            url(`/api/me/sealant/accounts/${encodeURIComponent(accountId)}`),
          ).pipe(HttpClientRequest.bearerToken(deviceToken)),
        );
        if (response.status === 401) return yield* new MendDeviceRefused({ operation });
        if (response.status >= 500)
          return yield* new MendUnavailable({ operation, status: response.status, cause: null });
        if (response.status !== 200)
          return yield* new MendCommandRefused({
            operation,
            status: response.status,
            tag: null,
            detail: null,
          });
      },
    );
    const listHarnessModels = Effect.fnUntraced(function* (deviceToken: string, refresh = false) {
      const operation = "GET /api/harnesses/models";
      const response = yield* send(
        operation,
        HttpClientRequest.get(url("/api/harnesses/models")).pipe(
          HttpClientRequest.setUrlParams(refresh ? { refresh: "true" } : {}),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bearerToken(deviceToken),
        ),
      );
      if (response.status === 401) return yield* new MendDeviceRefused({ operation });
      if (response.status !== 200) {
        return yield* new MendUnavailable({ operation, status: response.status, cause: null });
      }
      const body = yield* readJson(operation, response);
      return yield* decodeHarnessCatalogs(body).pipe(
        Effect.mapError(
          (cause) => new MendUnavailable({ operation, status: response.status, cause }),
        ),
      );
    });

    return MendAccounts.of({
      claimPairing,
      checkDevice,
      connectedAccounts,
      settleSettings,
      disconnectAccount,
      listHarnessModels,
    });
  },
);

/** Pairing a device, checking it, and a person's connected accounts, settings and harness models in Mend. */
export class MendAccounts extends Context.Service<MendAccounts, MendAccountsShape>()(
  "@mend/t3-gateway/MendAccounts",
) {
  static readonly layer: Layer.Layer<MendAccounts, never, MendHttp> = Layer.effect(
    MendAccounts,
    makeMendAccounts,
  );
}
