import type { RpcOutput } from "@getpaseo/plugin";

import { harnessList, type HarnessList, type mendHarnessesRpc } from "../shared/settings";
import type { MendRun, MendRunner } from "./mend-cli";
import { lastJsonLine } from "./mend-cli";

/** How long a listing is trusted: it changes only when `mend` is updated. */
const LISTING_TTL_MS = 5 * 60_000;

/** Mend's own answer when the `mend` on this machine cannot say: what `mend acp` itself starts. */
export const FALLBACK_LIST: HarnessList = { harnesses: ["claude"], default: "claude" };

const listOf = (run: MendRun): HarnessList | string => {
  if (run.kind === "missing") return "mend is not on this machine's PATH";
  if (run.kind !== "exited") return "mend did not answer";
  const data = (() => {
    const value = lastJsonLine(run.stdout);
    return typeof value === "object" && value !== null && "data" in value ? value.data : undefined;
  })();
  const parsed = harnessList.safeParse(data);
  return parsed.success ? parsed.data : "This mend cannot list its agents. Update mend.";
};

/** Reads `mend acp harnesses --json`, kept for a few minutes. */
export const createHarnessLister = (run: MendRunner, now: () => number = Date.now) => {
  let held: { readonly at: number; readonly list: HarnessList } | null = null;
  const read = async (): Promise<HarnessList | string> => {
    if (held !== null && now() - held.at < LISTING_TTL_MS) return held.list;
    const listed = listOf(await run(["acp", "harnesses", "--json"]));
    if (typeof listed !== "string") held = { at: now(), list: listed };
    return listed;
  };
  return {
    read,
    /** For the settings screen. */
    answer: async (): Promise<RpcOutput<typeof mendHarnessesRpc>> => {
      const listed = await read();
      return typeof listed === "string"
        ? { kind: "failed", message: listed }
        : { kind: "listed", list: listed };
    },
    /** For a new session: the listing, or only what `mend acp` starts by itself. */
    list: async (): Promise<HarnessList> => {
      const listed = await read();
      return typeof listed === "string" ? FALLBACK_LIST : listed;
    },
  };
};
