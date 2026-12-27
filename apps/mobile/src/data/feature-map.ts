import { loginChoiceOf, type ProviderAccount } from "@mend/domain/default-login";
import { progress, reconcile, sortChanges, type MapSession } from "@mend/domain/feature-map-model";
import {
  FEATURE_MAP_HARNESSES,
  FeatureMapSnapshot,
  FeatureMap,
  splitMapFiles,
  type FeatureMapHarness,
  type MapChange,
  type MapRepository,
} from "@mend/domain/workbench";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Schema } from "effect";
import { useRef } from "react";

import type { ProjectDetailDto, ProjectDto } from "@/data/live";
import { usePairing } from "@/data/pairing-scope";
import { uuidV4 } from "@/data/random";

const states = new Map<string, MapSession["status"]["lump"]>([
  ["starting", "run"],
  ["running", "run"],
  ["waiting", "wait"],
  ["stopping", "run"],
  ["idle", "idle"],
  ["completed", "done"],
  ["failed", "fail"],
  ["stopped", "stop"],
]);

interface InboxRow {
  readonly session: { readonly id: string; readonly updatedAt: string; readonly status: string };
  readonly title: string;
  readonly turnOpen?: boolean;
  readonly activity?: unknown;
  readonly ask: unknown;
}

export function projectActivity(
  detail: ProjectDetailDto,
  map: FeatureMap,
  inbox: readonly InboxRow[],
) {
  const byId = new Map(inbox.map((row) => [row.session.id, row]));
  const rows = detail.sessions
    .map((s) => {
      const row = byId.get(s.id);
      // The inbox can see a reply before the project refreshes. An older reply must
      // never make a newly started turn look finished.
      const live = row && (!s.updatedAt || row.session.updatedAt >= s.updatedAt) ? row : undefined;
      const status =
        live?.session.status === "running" && live.turnOpen === false && !live.activity && !live.ask
          ? "idle"
          : (live?.session.status ?? s.status);
      return {
        id: s.id,
        title: live?.title || s.label || s.branch,
        worktreeId: s.worktreeId ?? "",
        worktree: detail.worktrees?.find((w) => w.id === s.worktreeId)?.name ?? s.branch,
        agent: s.harness,
        updatedAt: new Date(live?.session.updatedAt ?? s.updatedAt ?? s.settledAt ?? s.createdAt),
        status: {
          word: status === "idle" ? "Replied" : status,
          lump: states.get(status) ?? "wait",
        },
        changeId: detail.annotations.find((a) => a.sessionId === s.id)?.changeId ?? null,
      };
    })
    .toSorted((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
  return { rows, all: map.changes.map((c) => progress(c, rows)).toSorted(sortChanges) };
}
export type Activity = ReturnType<typeof projectActivity>;
export type ChangeProgress = Activity["all"][number];

export function startWorkflow(
  p: ChangeProgress,
  owner: string,
  model: string,
  queue?: { after: string | null },
): MapChange {
  const c = p.change;
  return {
    ...c,
    model: c.model || model,
    waitFor: queue?.after ?? c.waitFor ?? null,
    ...(queue || c.waitFor ? {} : { paused: false, launchError: null }),
    run: {
      id: uuidV4(),
      owner,
      step: p.index,
      slot: p.slot,
      waitForIdle: !!queue && !queue.after,
      retry: c.attempts.some((a) => a.step === p.index && a.slot === p.slot),
    },
  };
}

export const hasLogin = (accounts: readonly ProviderAccount[], agent: string) => {
  const login = loginChoiceOf(accounts, agent);
  return login._tag === "chosen" && login.account.status === "active";
};

/** The feature map's agents by the names the composer uses. */
export const AGENT_NAMES: Readonly<Record<FeatureMapHarness, string>> = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
};

/** The first feature map agent, in its own order, whose login is ready; null when none is. */
export const firstReadyAgent = (accounts: readonly ProviderAccount[]): FeatureMapHarness | null =>
  FEATURE_MAP_HARNESSES.find((harness) => hasLogin(accounts, harness)) ?? null;

/** The project's repositories, in order; until they are read, its first by the project's address. */
export function useMapRepositories(project: ProjectDto): ReadonlyArray<MapRepository> {
  const { machine } = usePairing();
  const read = useQuery({
    queryKey: ["project", project.id, "repositories"],
    queryFn: () =>
      machine.read<ReadonlyArray<MapRepository>>(
        "/projects/" + encodeURIComponent(project.id) + "/repositories",
      ),
  });
  return read.data ?? [{ ...project, originUrl: project.originUrl ?? null }];
}

export function useFeatureMap(id: string) {
  const { machine } = usePairing();
  const client = useQueryClient();
  const queryKey = ["project", id, "feature-map"];
  const route = "/projects/" + encodeURIComponent(id) + "/feature-map";
  async function read() {
    const snapshot = await machine.read<unknown>(route);
    if (!Schema.is(FeatureMapSnapshot)(snapshot))
      throw new Error("This version of Mend can’t read the feature map.");
    return snapshot;
  }
  const query = useQuery({
    queryKey,
    queryFn: read,
    refetchInterval: (q) => (q.state.data?.map.changes.some((c) => c.run) ? 2500 : 10000),
    retry: false,
  });
  const inbox = useQuery({
    queryKey: ["feature-inbox"],
    queryFn: () => machine.read<readonly InboxRow[]>("/session-inbox"),
    enabled:
      !!query.data?.map.changes.length || !!query.data?.map.features.some((f) => f.checks?.length),
    refetchInterval: 10000,
  });
  const lock = useRef(false);
  const save = async (
    base: FeatureMapSnapshot,
    map: FeatureMap,
    mergeDraft = false,
  ): Promise<FeatureMapSnapshot> => {
    if (!Schema.is(FeatureMap)(map))
      throw new Error(
        "Check the names and links. Each worktree can belong to one change. Queues and duplicate reports can’t form loops.",
      );
    const result = await machine.write<{ revision: number | null }>("PUT", route, {
      revision: base.revision,
      map,
    });
    if (result.revision === null) {
      const latest = await read();
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, latest);
      if (
        mergeDraft &&
        latest.revision !== base.revision &&
        latest.context?.environment === base.context?.environment &&
        latest.context?.configuration === base.context?.configuration
      ) {
        const merged = reconcile(base.map, map, latest.map);
        if (!merged.conflicts.length) return save(latest, merged.map);
      }
      throw new Error(
        "The map changed or this action is no longer available. Review the latest records before trying again.",
      );
    }
    const next = { ...base, revision: result.revision, map: splitMapFiles(map).document };
    await client.cancelQueries({ queryKey });
    client.setQueryData(queryKey, next);
    return next;
  };
  const action = useMutation({
    mutationFn: (task: () => Promise<void>) => task(),
    retry: false,
    onSettled: () => {
      lock.current = false;
      void client.invalidateQueries({ queryKey: ["project", id] });
    },
  });
  // Servers before Antigravity inference omit the field.
  const identity = () =>
    machine.read<{ accounts: readonly ProviderAccount[]; inferenceAntigravity?: boolean }>(
      "/me/sealant",
    );
  return {
    query,
    inbox: inbox.isSuccess ? inbox.data : [],
    save,
    read,
    route,
    busy: action.isPending,
    error: action.error?.message,
    reset: action.reset,
    run: (task: () => Promise<void>) => {
      if (lock.current) return;
      lock.current = true;
      action.mutate(task);
    },
    accounts: async () => (await identity()).accounts,
    identity,
  };
}
export type MapActions = ReturnType<typeof useFeatureMap>;
