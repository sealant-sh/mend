import * as Context from "effect/Context";

import type { PersonHub } from "./hub.ts";
import type { BearerSession } from "./state.ts";

/**
 * One socket's bearer, as the `/ws` route admitted it: the session its ticket was issued to, that
 * person's hub, and the app version the client said it runs. The route provides it for the life of
 * the socket; the socket's handlers and its scope check read it.
 */
export class SocketBearer extends Context.Service<
  SocketBearer,
  {
    readonly session: BearerSession;
    readonly hub: PersonHub;
    readonly clientAppVersion: string | undefined;
  }
>()("@mend/t3-gateway/SocketBearer") {}
