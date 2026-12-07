import { SessionId } from "@mend/domain";
import type { HarnessModelCatalog } from "@mend/domain/workbench";
import {
  Clock,
  Context,
  Effect,
  Exit,
  type FileSystem,
  Layer,
  Option,
  type Path,
  PubSub,
  Ref,
  Scope,
  Stream,
} from "effect";
import type { HttpClient } from "effect/http";
import type { Stdio } from "effect/Stdio";

import {
  type Attachment,
  type BridgeSignal,
  makeBridge,
  rpcOf,
  type SessionBridge,
} from "./bridge.ts";
import type { CheckoutCapture } from "./capture.ts";
import { DEFAULT_CHOICE } from "./choice.ts";
import { FolderHandoff } from "./folder.ts";
import { MendApi } from "./mend-api.ts";
import { authRequired, RpcFailure, type SessionUpdate, unknownSession } from "./protocol.ts";
import { LOCAL_PREFIX, Registry, registryServerOf, rowOfThread } from "./registry.ts";
import { AcpLogin, AcpSettings } from "./settings.ts";
import { AcpWire } from "./wire.ts";

/** One session `session/list` answers with. */
export interface SessionInfo {
  readonly sessionId: string;
  readonly cwd: string;
  readonly title?: string;
  readonly updatedAt?: string;
}

const make: Effect.Effect<
  Bridges["Service"],
  never,
  AcpLogin | AcpSettings | AcpWire | MendApi | FolderHandoff | Registry | Scope.Scope
> = Effect.gen(function* () {
  const login = yield* AcpLogin;
  const wire = yield* AcpWire;
  const settings = yield* AcpSettings;
  const mend = yield* MendApi;
  const folder = yield* FolderHandoff;
  const registry = yield* Registry;
  const scope = yield* Effect.scope;
  const signals = yield* PubSub.unbounded<BridgeSignal>();
  const catalogs = yield* Ref.make<Option.Option<ReadonlyArray<HarnessModelCatalog>>>(
    Option.none(),
  );
  const bridges = new Map<string, SessionBridge>();

  const server = login.read.pipe(
    Effect.map((read) => registryServerOf(read.url)),
    Effect.mapError((error) => authRequired(error.message)),
  );

  const catalogOf = (harness: string) =>
    Effect.gen(function* () {
      const held = yield* Ref.get(catalogs);
      const all = Option.isSome(held)
        ? held.value
        : yield* mend.models.pipe(
            Effect.tap((loaded) => Ref.set(catalogs, Option.some(loaded))),
            // Without the catalog a tool still gets the options, with the harness's defaults.
            Effect.orElseSucceed((): ReadonlyArray<HarnessModelCatalog> => []),
          );
      return all.find((catalog) => catalog.harness === harness);
    });

  /**
   * A bridge in a scope of its own, so one that never attached goes without a trace. Its signals
   * wait until `register` puts it in the map: a load that failed never starts a copy of its files,
   * and anything the copy posts back finds the bridge.
   */
  const build = (localId: string, cwd: string, harness: string, createdAt: string) =>
    Effect.gen(function* () {
      // Read before the scope is made: a login that cannot be read leaves no scope open.
      const here = yield* server;
      const own = yield* Scope.fork(scope);
      const held: Array<BridgeSignal> = [];
      let isLive = false;
      const signal = (event: BridgeSignal) =>
        isLive
          ? PubSub.publish(signals, event).pipe(Effect.asVoid)
          : Effect.sync(() => {
              held.push(event);
            });
      const live = Effect.suspend(() => {
        isLive = true;
        return PubSub.publishAll(signals, held.splice(0)).pipe(Effect.asVoid);
      });
      const bridge = yield* makeBridge(
        {
          wire,
          mend,
          folder,
          registry,
          settings,
          server: here,
          catalogOf,
          signal,
          newId: Effect.sync(() => crypto.randomUUID()),
          now: Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString())),
        },
        { localId, cwd, harness, choice: DEFAULT_CHOICE, createdAt },
      ).pipe(Effect.provideService(Scope.Scope, own));
      // The one way into the map, and it makes the bridge live: in the map means live.
      const register = Effect.suspend(() => {
        bridges.set(localId, bridge);
        return live.pipe(Effect.as(bridge));
      });
      return { bridge, own, register };
    });

  /**
   * The bridge for `localId`, attached by `attach`. A new one joins the map only once attached:
   * a load that failed leaves nothing a later prompt could find.
   */
  const attachedBridge = (
    localId: string,
    cwd: string,
    harness: string,
    createdAt: string,
    attach: (bridge: SessionBridge) => Effect.Effect<void, RpcFailure>,
  ) =>
    Effect.gen(function* () {
      const held = bridges.get(localId);
      if (held !== undefined) {
        yield* attach(held);
        return held;
      }
      const { bridge, own, register } = yield* build(localId, cwd, harness, createdAt);
      yield* attach(bridge).pipe(Effect.onError(() => Scope.close(own, Exit.void)));
      // Another load of the same session attached first: keep that one.
      const raced = bridges.get(localId);
      if (raced !== undefined) {
        yield* Scope.close(own, Exit.void);
        return raced;
      }
      return yield* register;
    });

  const nowIso = Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()));

  const checkLogin = mend.projects.pipe(Effect.asVoid, Effect.mapError(rpcOf));

  const create = Effect.fn("Bridges.create")(function* (cwd: string) {
    const createdAt = yield* nowIso;
    const threadId = settings.threadId;
    if (threadId !== null) {
      const rows = yield* registry.list.pipe(Effect.orElseSucceed(() => []));
      const row = rowOfThread(rows, { server: yield* server, cwd, threadId });
      if (row !== undefined && row.sessionId !== null) {
        // The thread already has a Mend session in this folder: never hand it off twice.
        const sessionId = SessionId.make(row.sessionId);
        return yield* attachedBridge(row.localId, cwd, row.harness, row.createdAt, (bridge) =>
          bridge.attach(sessionId, "joined", false),
        );
      }
    }
    const localId = `${LOCAL_PREFIX}${crypto.randomUUID()}`;
    const { register } = yield* build(localId, cwd, settings.harness, createdAt);
    return yield* register;
  });

  const open = Effect.fn("Bridges.open")(function* (
    sessionId: string,
    cwd: string,
    how: Extract<Attachment, "loaded" | "resumed">,
  ) {
    const row = sessionId.startsWith(LOCAL_PREFIX)
      ? yield* registry.get(sessionId).pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();
    // A first prompt that is not over: its next prompt decides, from the folder, whether its
    // session goes on. Nothing ran in the thread yet, so there is nothing to replay.
    if (Option.isSome(row) && row.value.pending !== undefined && row.value.cwd === cwd) {
      const held = bridges.get(sessionId);
      if (held !== undefined) return held;
      const { register } = yield* build(sessionId, cwd, row.value.harness, row.value.createdAt);
      return yield* register;
    }
    if (sessionId.startsWith(LOCAL_PREFIX) && (Option.isNone(row) || row.value.sessionId === null))
      return yield* unknownSession(sessionId);
    const mendSession =
      Option.isSome(row) && row.value.sessionId !== null ? row.value.sessionId : sessionId;
    return yield* attachedBridge(
      sessionId,
      cwd,
      Option.isSome(row) ? row.value.harness : settings.harness,
      Option.isSome(row) ? row.value.createdAt : yield* nowIso,
      (bridge) => bridge.attach(SessionId.make(mendSession), how, how === "loaded"),
    );
  });

  const get = (sessionId: string) =>
    Effect.suspend(() => {
      const bridge = bridges.get(sessionId);
      return bridge === undefined ? Effect.fail(unknownSession(sessionId)) : Effect.succeed(bridge);
    });

  const list = Effect.fn("Bridges.list")(function* (cwd: string | null) {
    if (cwd === null) {
      const here = yield* server;
      const rows = yield* registry.list.pipe(
        Effect.mapError((error) => new RpcFailure({ code: -32603, message: error.message })),
      );
      return rows
        .filter((row) => row.server === here && row.sessionId !== null)
        .map(
          (row): SessionInfo => ({
            sessionId: row.localId,
            cwd: row.cwd,
            updatedAt: row.updatedAt,
          }),
        );
    }
    // A folder that is no adopted project's checkout has no sessions to import.
    const where = yield* folder.projectOf(cwd).pipe(Effect.option);
    if (Option.isNone(where)) return [];
    const sessions = yield* mend
      .projectSessions(where.value.project.id)
      .pipe(Effect.mapError(rpcOf));
    return sessions
      .filter((session) => session.mode === "conversation")
      .map(
        (session): SessionInfo => ({
          sessionId: session.id,
          cwd,
          ...(session.label === null ? {} : { title: session.label }),
          updatedAt: session.updatedAt.toISOString(),
        }),
      );
  });

  return Bridges.of({
    create,
    open,
    get,
    list,
    checkLogin,
    post: (localId, update) => Effect.flatMap(get(localId), (bridge) => bridge.post(update)),
    signals: Stream.fromPubSub(signals),
  });
});

/**
 * Every ACP session of this connection, each a `SessionBridge` in this layer's scope. `create`
 * makes one with no Mend session yet, or joins the one this tool thread already has in the folder;
 * `open` drives a Mend session the tool names by a local id this machine recorded, or by the Mend
 * session id `session/list` gave it.
 */
export class Bridges extends Context.Service<
  Bridges,
  {
    readonly create: (cwd: string) => Effect.Effect<SessionBridge, RpcFailure>;
    readonly open: (
      sessionId: string,
      cwd: string,
      how: Extract<Attachment, "loaded" | "resumed">,
    ) => Effect.Effect<SessionBridge, RpcFailure>;
    readonly get: (sessionId: string) => Effect.Effect<SessionBridge, RpcFailure>;
    readonly list: (cwd: string | null) => Effect.Effect<ReadonlyArray<SessionInfo>, RpcFailure>;
    /** Signed in, and Mend takes the login: `auth_required` otherwise. */
    readonly checkLogin: Effect.Effect<void, RpcFailure>;
    /** Post an update into one ACP session's thread: a report from another part of `mend acp`. */
    readonly post: (localId: string, update: SessionUpdate) => Effect.Effect<void, RpcFailure>;
    /** What happens to every bridge's session, for the live copy of its files to follow. */
    readonly signals: Stream.Stream<BridgeSignal>;
  }
>()("@mend/acp/Bridges") {
  static readonly layerNoDeps: Layer.Layer<
    Bridges,
    never,
    AcpLogin | AcpSettings | AcpWire | MendApi | FolderHandoff | Registry
  > = Layer.effect(Bridges, make);

  /**
   * Its own services provided; the CLI supplies stdio, HTTP, the file system, the login and the
   * checkout capture.
   */
  static readonly layer: Layer.Layer<
    Bridges,
    never,
    | AcpLogin
    | AcpSettings
    | Stdio
    | HttpClient.HttpClient
    | FileSystem.FileSystem
    | Path.Path
    | CheckoutCapture
  > = Bridges.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(FolderHandoff.layer, Registry.layer, MendApi.layer, AcpWire.layer),
    ),
  );
}
