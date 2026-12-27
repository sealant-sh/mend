import { cancelDiscovery } from "@mend/domain/feature-interview";
import {
  applyFeatureMapFinish,
  type FeatureMap,
  type FeatureMapSnapshot,
} from "@mend/domain/workbench";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { type ProjectDetailDto, stopSession } from "#/lib/api";
import { useTRPC } from "#/lib/trpc";

/** A Feature Map generation under way, as its bar and its panel both read it. */
export type Generation = ReturnType<typeof useGeneration>;

const LIVE = new Set(["starting", "running", "waiting", "idle"]);

/**
 * Where the map's generation has got to, and how to call it off. A run that ended without saying so
 * is finished here once it saved features, and reads as ended early when it saved none.
 */
export function useGeneration({
  detail,
  snapshot,
  editable,
  run,
  persist,
  onRetry,
}: {
  readonly detail: ProjectDetailDto;
  readonly snapshot: FeatureMapSnapshot;
  readonly editable: boolean;
  readonly run: (task: () => Promise<void>) => Promise<boolean>;
  readonly persist: (map: FeatureMap, base: FeatureMapSnapshot) => Promise<FeatureMapSnapshot>;
  readonly onRetry: () => void;
}) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { project } = detail;
  const { map } = snapshot;
  const scan = map.discovery ?? null;
  const session = scan?.session ? detail.sessions.find((s) => s.id === scan.session) : undefined;
  const sessionId = session?.id;

  // Fetch the latest turn status when a generation session is active.
  const latestTurnQuery = useQuery({
    ...trpc.sessions.historyTurns.queryOptions({
      id: sessionId ?? "",
      cursor: null,
      limit: 1,
    }),
    enabled: Boolean(scan && sessionId),
    retry: false,
    refetchInterval: 4000,
  });
  const latestTurn =
    latestTurnQuery.isPending || latestTurnQuery.isError
      ? undefined
      : latestTurnQuery.data.turns.toSorted((a, b) => b.ordinal - a.ordinal).at(0);
  const turnFinished =
    latestTurn !== undefined && latestTurn.status !== "running" && latestTurn.status !== "queued";
  const sessionStopped =
    session !== undefined &&
    (session.status === "stopped" || session.status === "failed" || session.status === "completed");
  const endedWithoutFinish = Boolean(scan && sessionId && (turnFinished || sessionStopped));
  const wroteFeatures = Boolean(
    scan && (scan.phase === "architecture" || (scan.mappedCount ?? 0) > 0),
  );

  // Auto-finalize if the turn completed cleanly after already saving features via MCP.
  const autoClearedKey = useRef<string | null>(null);
  useEffect(() => {
    if (!editable || !scan || !endedWithoutFinish || !wroteFeatures) return;
    if (latestTurn?.status === "failed") return;
    if (autoClearedKey.current === scan.key) return;
    autoClearedKey.current = scan.key;
    void run(async () => {
      await persist(applyFeatureMapFinish(map), snapshot);
    });
  }, [
    editable,
    endedWithoutFinish,
    latestTurn?.status,
    map,
    persist,
    run,
    scan,
    snapshot,
    wroteFeatures,
  ]);

  /** End it as the map stands now: the agent may have written since this page last read it. */
  const callOff = async () => {
    const latest = await client.fetchQuery(
      trpc.projects.featureMap.queryOptions({ id: project.id }, { staleTime: 0 }),
    );
    if (latest.map.discovery) await persist(cancelDiscovery(latest.map), latest);
  };
  const archTotal = scan?.archTotal ?? scan?.mappedCount ?? 0;
  return {
    scan,
    session,
    failedEarly: endedWithoutFinish && (!wroteFeatures || latestTurn?.status === "failed"),
    archTotal,
    archDone: Math.min(scan?.archDone ?? 0, archTotal),
    /** Call it off and stop its session, so nothing it asked keeps waiting on anyone. */
    cancel: () =>
      void run(async () => {
        await callOff();
        if (session !== undefined && LIVE.has(session.status)) await stopSession(session.id);
        await client.invalidateQueries({
          queryKey: trpc.projects.detail.queryKey({ id: project.id }),
        });
      }),
    retry: () =>
      void run(async () => {
        await callOff();
        onRetry();
      }),
  };
}
