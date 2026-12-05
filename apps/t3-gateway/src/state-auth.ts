
import { AuthSessionId, EnvironmentId } from "@mend/t3-contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  type BearerSession,
  GatewayStateError,
  decodeSessionRow,
  encodeScopes,
  toBearerSession,
  GatewayDatabase,
} from "./state.ts";

/** The bearer sessions a client signs in with, and the environment id a client keys its saved environment by. */
export interface GatewayAuthStateShape {
  /** Generated once, on the first start, and kept: a client keys its saved environment by it. */
  readonly environmentId: EnvironmentId;
  readonly insertSession: (session: BearerSession) => Effect.Effect<void, GatewayStateError>;
  readonly findSession: (
    tokenHash: string,
  ) => Effect.Effect<Option.Option<BearerSession>, GatewayStateError>;
  /** The session a WebSocket ticket was issued for. */
  readonly findSessionById: (
    sessionId: AuthSessionId,
  ) => Effect.Effect<Option.Option<BearerSession>, GatewayStateError>;
  readonly revokeSession: (
    sessionId: AuthSessionId,
    at: number,
  ) => Effect.Effect<void, GatewayStateError>;
  /** Revokes every bearer standing for a Mend device token Mend refused. */
  readonly revokeSessionsForDevice: (
    deviceToken: string,
    at: number,
  ) => Effect.Effect<void, GatewayStateError>;
}

/** The bearer sessions a client signs in with, and the environment id a client keys its saved environment by. */
export class GatewayAuthState extends Context.Service<GatewayAuthState, GatewayAuthStateShape>()(
  "@mend/t3-gateway/GatewayAuthState",
) {}

export const makeGatewayAuthState: Effect.Effect<GatewayAuthStateShape, never, GatewayDatabase> = Effect.gen(function* () {
    const { environmentId, database, run } = yield* GatewayDatabase;
    const findOne = (operation: string, query: string, key: string) =>
      run(operation, () => database.prepare(query).get(key)).pipe(
        Effect.flatMap((row) =>
          row === undefined
            ? Effect.succeed(Option.none<BearerSession>())
            : decodeSessionRow(row).pipe(
                Effect.mapError((cause) => new GatewayStateError({ operation, cause })),
                Effect.map((decoded) => Option.some(toBearerSession(decoded))),
              ),
        ),
      );
    const insertSession = (session: BearerSession) =>
      run("insertSession", () => {
        database
          .prepare(
            `INSERT INTO bearer_sessions (
               session_id, token_hash, device_token, mend_user_id, mend_user_name, mend_user_email,
               mend_device_id, scopes, client_label, client_device_type, client_os, issued_at,
               expires_at, revoked_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            session.sessionId,
            session.tokenHash,
            session.deviceToken,
            session.mendUser.id,
            session.mendUser.name,
            session.mendUser.email,
            session.mendDeviceId,
            encodeScopes(session.scopes),
            session.client.label,
            session.client.deviceType,
            session.client.os,
            session.issuedAt,
            session.expiresAt,
            session.revokedAt,
          );
      });
    const findSession = (tokenHash: string) =>
      findOne("findSession", "SELECT * FROM bearer_sessions WHERE token_hash = ?", tokenHash);
    const findSessionById = (sessionId: AuthSessionId) =>
      findOne("findSessionById", "SELECT * FROM bearer_sessions WHERE session_id = ?", sessionId);
    const revokeSession = (sessionId: AuthSessionId, at: number) =>
      run("revokeSession", () => {
        database
          .prepare(
            "UPDATE bearer_sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL",
          )
          .run(at, sessionId);
      });
    const revokeSessionsForDevice = (deviceToken: string, at: number) =>
      run("revokeSessionsForDevice", () => {
        database
          .prepare(
            "UPDATE bearer_sessions SET revoked_at = ? WHERE device_token = ? AND revoked_at IS NULL",
          )
          .run(at, deviceToken);
      });

    return GatewayAuthState.of({
      environmentId,
      insertSession,
      findSession,
      findSessionById,
      revokeSession,
      revokeSessionsForDevice,
    });
  });

export const GatewayAuthStateLive: Layer.Layer<GatewayAuthState, never, GatewayDatabase> = Layer.effect(
  GatewayAuthState,
  makeGatewayAuthState,
);
