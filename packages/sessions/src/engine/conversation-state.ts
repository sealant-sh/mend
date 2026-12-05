import { type SessionProcess, type Session, type LaunchStart } from "@mend/domain/workbench";

import { type Continuation } from "../end-ownership.ts";
import { HarnessStateIOError } from "../harness-state.ts";
import { type TakenAhead } from "./provisioning/conversation-start.ts";
import { ModeSwitchFailedError } from "./refusals.ts";

export const nothingToContinue = () =>
  new ModeSwitchFailedError({
    reason: "nothing-saved",
    message: "Nothing to continue in a terminal yet · wait for the first reply, then try again",
  });

export const savedStateUnreadable = (error: HarnessStateIOError) =>
  new ModeSwitchFailedError({
    reason: "state-unreadable",
    message: `Mend could not read the conversation's saved state (${error.message.replace(/\.+$/, "")}) · nothing was stopped · try again`,
    cause: error,
  });

export interface SwitchStep {
  readonly session: Session;
  readonly start: LaunchStart;
  readonly ahead: TakenAhead;
  readonly continuation: Continuation;
}

/** The open workbench: a shell Mend launched as the session's agent (`resumeSession(…, "shell")`). */
export const isWorkbenchShell = (row: SessionProcess): boolean =>
  row.kind === "agent-pty" && row.harness === "shell";
