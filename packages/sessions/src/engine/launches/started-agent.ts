import type { SealantRunId } from "@mend/domain";
import type { SessionProcess } from "@mend/domain/workbench";
import type { SealantProcessesShape } from "@mend/sealant";
import type { Effect } from "effect";

import type { ConversationStartsShape } from "../provisioning/conversation-start.ts";
import type { DotfilesBootstrapsShape } from "../provisioning/dotfiles-bootstraps.ts";
import type { LaunchStepsShape } from "../provisioning/launch-steps.ts";
import type { NativeHistoriesShape } from "../provisioning/native-histories.ts";
import type { PersonalMcpDeliveryShape } from "../provisioning/personal-mcp.ts";
import type { LaunchRecords } from "./supervision.ts";

/** A launch's agent, started and its process recorded: what the launch does with it next. */
export interface StartedAgent {
  /** opencode's conversations before it started; null when none were read. */
  readonly opencodeAtLaunch: ReadonlyArray<string> | null;
  readonly personal: Effect.Success<ReturnType<PersonalMcpDeliveryShape["personalMcpFor"]>>;
  readonly bootstrapWaited: Effect.Success<ReturnType<DotfilesBootstrapsShape["awaitBootstrap"]>>;
  /** The take on a once-shared conversation the process runs in; null outside one. */
  readonly inConversation: Effect.Success<
    ReturnType<ConversationStartsShape["startInConversation"]>
  > | null;
  readonly nativeBootstrap: Effect.Success<ReturnType<NativeHistoriesShape["prepareNativeFork"]>>;
  readonly importedDelivery: Effect.Success<
    ReturnType<ConversationStartsShape["prepareImportedConversation"]>
  >;
  readonly records: LaunchRecords;
  readonly onScreen: Effect.Success<ReturnType<LaunchStepsShape["displayOfLaunch"]>>;
  readonly pty: Effect.Success<ReturnType<SealantProcessesShape["openSession"]>>;
  readonly sealantRunId: SealantRunId;
  readonly agentProcess: SessionProcess;
}
