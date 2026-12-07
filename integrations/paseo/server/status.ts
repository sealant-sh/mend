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

/** The last full read of one agent's session: its line counts, and whether a turn was open. */
interface LastFull {
  readonly at: number;
  readonly change: StatusAttached["change"];
  readonly turnOpen: boolean;
}

/** Whether a light read calls for a full one now: none yet, 30 s passed, or the turn just ended. */
export const wantsLineCounts = (
  light: StatusAttached,
  last: LastFull | undefined,
  now: number,
): boolean =>
  light.change !== null &&
  (last === undefined ||
    now - last.at >= LINE_COUNTS_EVERY_MS ||
    (last.turnOpen && !light.session.turnOpen));

/**
 * A light read with the change's size from the last full read, so files and lines in one line
 * come from one read. Before any full read, the light read's file count (Mend's count at its last
 * checkpoint) stands alone.
 */
export const withLastLineCounts = (
  light: StatusAttached,
  last: LastFull | undefined,
): StatusAttached => {
  if (light.change === null || last === undefined || last.change === null) return light;
  return {
    ...light,
    change: {
      ...light.change,
      files: last.change.files ?? light.change.files,
      additions: last.change.additions,
      deletions: last.change.deletions,
    },
  };
};

const attachedOf = (answer: PanelAnswer): StatusAttached | null =>
  answer.kind === "status" && answer.status.state === "attached" ? answer.status : null;

/**
 * Answers the panel: which Mend session an agent drives and what it looks like now, read with
 * `mend acp status` on the daemon's machine. Only one read per agent runs at a time; a request
 * that arrives while one runs gets that read's answer.
 */
/** The agent as the status read needs it: whose provider it is, and what Paseo saved for it. */
export interface AgentFacts {
  readonly provider: string;
  readonly persistence: AgentPersistence | null;
}

export const createStatusReader = (run: MendRunner, now: () => number = Date.now) => {
  const inFlight = new Map<string, Promise<PanelAnswer>>();
  const lastFull = new Map<string, LastFull>();

  const readStatus = async (args: readonly string[], agentId: string): Promise<PanelAnswer> => {
    const light = answerOf(await run([...args, "--no-line-counts"]));
    const lightStatus = attachedOf(light);
    if (lightStatus === null) {
      lastFull.delete(agentId);
      return light;
    }
    const last = lastFull.get(agentId);
    if (wantsLineCounts(lightStatus, last, now())) {
      const full = answerOf(await run(args));
      const fullStatus = attachedOf(full);
      if (fullStatus !== null) {
        lastFull.set(agentId, {
          at: now(),
          change: fullStatus.change,
          turnOpen: fullStatus.session.turnOpen,
        });
        return full;
      }
    }
    if (last !== undefined)
      lastFull.set(agentId, { ...last, turnOpen: lightStatus.session.turnOpen });
    return { kind: "status", status: withLastLineCounts(lightStatus, last) };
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
