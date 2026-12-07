import { Context, type Effect, type Redacted, Schema } from "effect";

import type { Choice } from "./choice.ts";

/** The Mend server this machine signs in to, and the token it signs in with, when it has one. */
export interface MendLogin {
  /** The server's URL, as `mend login` or `MEND_URL` set it: `http://localhost:3105`. */
  readonly url: string;
  readonly token: Redacted.Redacted | null;
}

/** The CLI's login could not be read: `cli.json` is not JSON. */
export class LoginUnreadable extends Schema.TaggedError<LoginUnreadable>()("LoginUnreadable", {
  message: Schema.String,
}) {}

/**
 * The login every `mend` command reads (`MEND_URL` and `MEND_TOKEN`, then
 * `$XDG_CONFIG_HOME/mend/cli.json`), read again each time it is asked: `authenticate` after a
 * `mend login` in another terminal sees the new one. The CLI provides it.
 */
export class AcpLogin extends Context.Service<
  AcpLogin,
  { readonly read: Effect.Effect<MendLogin, LoginUnreadable> }
>()("@mend/acp/AcpLogin") {}

/** What `mend acp` was started with, read once by the CLI. */
export interface AcpSettingsShape {
  /** `--with`: the harness a new session runs. */
  readonly harness: string;
  /** `--project`: the adopted project a folder hands off into, by name; null to match the folder. */
  readonly project: string | null;
  /** `--client`: the tool that started it (`bb`, `paseo`, `pi`), for the registry. */
  readonly client: string | null;
  /** False under `--no-mirror`. The live copy of the session's files reads it. */
  readonly mirror: boolean;
  /** The tool's own thread id (`BB_THREAD_ID`, `PASEO_AGENT_ID`), when it passed one. */
  readonly threadId: string | null;
  /** The tool is bb (`--client bb`, or bb's `BB_THREAD_ID` set): it adds its own instructions. */
  readonly bb: boolean;
  /**
   * `--approvals`: Ask before acting for every turn, set by the tool's own permission setting (bb
   * starts `--approvals ask` under Accept Edits). The option is then not offered, and a reopened
   * session takes it over what its turns ran with. Null leaves it to the option.
   */
  readonly approvals: Choice["approvals"] | null;
  /** Where the registry lives: `$XDG_STATE_HOME/mend/acp`. */
  readonly stateDirectory: string;
  /** This `mend`'s version, for `initialize`'s `agentInfo`. */
  readonly version: string;
}

export class AcpSettings extends Context.Service<AcpSettings, AcpSettingsShape>()(
  "@mend/acp/AcpSettings",
) {}
