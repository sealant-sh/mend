import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

import type { mendStatusRpc, PanelAnswer, StatusAttached } from "../shared/status";
import {
  acpSessionIdOf,
  type AgentPersistence,
  MEND_PROVIDER_ID,
  statusArgumentsOf,
} from "./agent-session";
import { answerOf, type MendRunner } from "./mend-cli";

/**
 * How often, at most, the change's line counts are read again. They cost the server a git run,
 * so the panel's 5 s reads leave them out and this plugin reads them on its own clock.
 */
export const LINE_COUNTS_EVERY_MS = 30_000;

/**
 * One agent's full reads: when the last was tried, whatever came of it, the change it last read
 * (absent until one succeeds), and whether a turn was open then. The attempt and the counts are
 * kept apart, so a full read that fails waits its 30 s like one that works.
 */
interface FullReads {
  readonly attemptAt: number;
  readonly counts: StatusAttached["change"] | undefined;
  readonly turnOpen: boolean;
}

/** Whether a light read calls for a full one now: none yet, 30 s passed, or the turn just ended. */
export const wantsLineCounts = (
  light: StatusAttached,
  last: FullReads | undefined,
  now: number,
): boolean =>
  light.change !== null &&
  (last === undefined ||
    now - last.attemptAt >= LINE_COUNTS_EVERY_MS ||
    (last.turnOpen && !light.session.turnOpen));

/**
 * A light read with the change's size from the last full read that worked, so files and lines in
 * one line come from one read. Before any, the light read's file count (Mend's count at its last
 * checkpoint) stands alone.
 */
export const withLastLineCounts = (
  light: StatusAttached,
  counts: StatusAttached["change"] | undefined,
): StatusAttached => {
  if (light.change === null || counts === undefined || counts === null) return light;
  return {
    ...light,
    change: {
      ...light.change,
      files: counts.files ?? light.change.files,
      additions: counts.additions,
      deletions: counts.deletions,
    },
  };
};

const attachedOf = (answer: PanelAnswer): StatusAttached | null =>
  answer.kind === "status" && answer.status.state === "attached" ? answer.status : null;

/** The agent as the status read needs it: whose provider it is, and what Paseo saved for it. */
export interface AgentFacts {
  readonly provider: string;
  readonly persistence: AgentPersistence | null;
}

/**
 * Answers the panel: which Mend session an agent drives and what it looks like now, read with
 * `mend acp status` on the daemon's machine. Only one read per agent runs at a time; a request
 * that arrives while one runs gets that read's answer.
 */
export const createStatusReader = (run: MendRunner, now: () => number = Date.now) => {
  const inFlight = new Map<string, Promise<PanelAnswer>>();
  const fullReads = new Map<string, FullReads>();

  const readStatus = async (args: readonly string[], agentId: string): Promise<PanelAnswer> => {
    const light = answerOf(await run([...args, "--no-line-counts"]));
    const lightStatus = attachedOf(light);
    if (lightStatus === null) {
      fullReads.delete(agentId);
      return light;
    }
    const last = fullReads.get(agentId);
    if (wantsLineCounts(lightStatus, last, now())) {
      const full = answerOf(await run(args));
      const fullStatus = attachedOf(full);
      fullReads.set(agentId, {
        attemptAt: now(),
        counts: fullStatus === null ? last?.counts : fullStatus.change,
        turnOpen: (fullStatus ?? lightStatus).session.turnOpen,
      });
      if (fullStatus !== null) return full;
    } else if (last !== undefined)
      fullReads.set(agentId, { ...last, turnOpen: lightStatus.session.turnOpen });
    return {
      kind: "status",
      status: withLastLineCounts(lightStatus, fullReads.get(agentId)?.counts),
    };
  };

  const read = (agentId: string, agent: AgentFacts | null): Promise<PanelAnswer> =>
    agent === null || agent.provider !== MEND_PROVIDER_ID
      ? Promise.resolve({ kind: "not-mend" })
      : readStatus(statusArgumentsOf(agentId, acpSessionIdOf(agent.persistence)), agentId);

  return (agentId: string, agent: AgentFacts | null): Promise<PanelAnswer> => {
    const held = inFlight.get(agentId);
    if (held !== undefined) return held;
    const answer = read(agentId, agent).finally(() => inFlight.delete(agentId));
    inFlight.set(agentId, answer);
    return answer;
  };
};

/** The RPC handler: looks the agent up in Paseo, then reads its session. */
export const createStatusHandler = (run: MendRunner) => {
  const readStatusOf = createStatusReader(run);
  return async ({ agentId }: RpcInput<typeof mendStatusRpc>, { paseo }: PluginHandlerContext) => {
    const handle = paseo.agents.ref(agentId);
    await handle.refresh();
    return readStatusOf(agentId, handle.current());
  };
};
