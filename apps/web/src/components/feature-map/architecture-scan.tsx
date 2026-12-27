import {
  applyArchitecture,
  readingWords,
  beginArchitectureScan,
  discoveryReply,
  reviewArchitecture,
  type FeatureMap,
  type FeatureMapHarness,
  type FeatureMapSnapshot,
  type MapFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import { startSessionNow, type ProjectDetailDto } from "#/lib/api";
import { agentLogin, agentOf } from "#/lib/new-session";
import { sessionLink } from "#/lib/session-sheet";
import { startedRepositories } from "#/lib/starts-from";
import { useTRPC } from "#/lib/trpc";
import { useStartingRepositories } from "#/lib/use-starting-repositories";

import { FeatureMapAgentSelect } from "./agent-select.tsx";
import { resolveArchitectureCommit, uid } from "./model.ts";

interface Props {
  detail: ProjectDetailDto;
  viewer: string;
  snapshot: FeatureMapSnapshot;
  feature: MapFeature;
  busy: boolean;
  error: string;
  run: (task: () => Promise<void>) => Promise<boolean>;
  persist: (map: FeatureMap, base: FeatureMapSnapshot) => Promise<FeatureMapSnapshot>;
  close: () => void;
}

/** On-demand per-feature architecture scanner (User flows, State machine, Database schema). */
export function ArchitectureScanDialog({
  detail,
  viewer,
  snapshot,
  feature,
  busy,
  error,
  run,
  persist,
  close,
}: Props) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { project } = detail;
  const { map } = snapshot;
  const scan = feature.architectureScan ?? null;
  const repositories = useStartingRepositories(project.id);
  const [agent, choose] = useState<FeatureMapHarness>("codex");
  const session = detail.sessions.find((s) => s.id === scan?.session);
  const sessionId = scan?.session ?? undefined;
  const previousCommit = resolveArchitectureCommit(feature.architecture, detail.sessions);

  const history = useQuery(
    queryOptions({
      queryKey: ["feature-architecture-scan", viewer, project.id, feature.id, sessionId],
      enabled: !!sessionId,
      retry: false,
      refetchInterval: (q) =>
        q.state.data && reviewArchitecture(q.state.data).report ? false : 5000,
      queryFn: async () => {
        if (!sessionId) return null;
        const page = { id: sessionId, cursor: null };
        const options = { staleTime: 0, retry: false };
        const { turns } = await client.fetchQuery(
          trpc.sessions.historyTurns.queryOptions({ ...page, limit: 1 }, options),
        );
        return discoveryReply(turns, () =>
          client.fetchQuery(
            trpc.sessions.historyItems.queryOptions({ ...page, limit: 12 }, options),
          ),
        );
      },
    }),
  );

  const reviewed = history.data ? reviewArchitecture(history.data) : null;

  function start() {
    void run(async () => {
      const identity = await client.fetchQuery(trpc.platform.sealantIdentity.queryOptions());
      if (agentLogin(identity.accounts, agent) !== "ready")
        throw new Error(
          `Connect ${agentOf(agent).label} in Settings → Agent logins before mapping architecture.`,
        );
      const request =
        scan && !scan.session
          ? scan
          : {
              key: uid(),
              owner: viewer,
              branch: project.defaultBranch,
              harness: agent,
              session: null,
            };
      await beginArchitectureScan(
        snapshot,
        feature.id,
        request,
        {
          save: (base, next) => persist(next, base),
          read: () =>
            client.fetchQuery(
              trpc.projects.featureMap.queryOptions({ id: project.id }, { staleTime: 0 }),
            ),
          start: (prompt) =>
            startSessionNow(
              request.key,
              {
                _tag: "project",
                projectId: project.id,
                autoLand: false,
                ...(repositories === null ? { base: request.branch } : {}),
              },
              request.harness,
              { prompt },
            ),
        },
        repositories === null ? null : startedRepositories(repositories, null),
      );
      await client.invalidateQueries({
        queryKey: trpc.projects.detail.queryKey({ id: project.id }),
      });
    });
  }

  function discard() {
    void run(async () => {
      await persist(
        {
          ...map,
          features: map.features.map((f) =>
            f.id === feature.id ? { ...f, architectureScan: null } : f,
          ),
        },
        snapshot,
      );
      close();
    });
  }

  function apply() {
    if (!history.data || !sessionId) return;
    void run(async () => {
      let scanned = session;
      if (scanned === undefined) {
        const refreshed = await client.fetchQuery(
          trpc.projects.detail.queryOptions({ id: project.id }, { staleTime: 0 }),
        );
        scanned = refreshed.sessions.find((s) => s.id === sessionId);
      }
      // The worktree says what each of its repositories started from.
      const tree =
        scanned === undefined
          ? null
          : await client.fetchQuery(
              trpc.worktrees.detail.queryOptions({ id: scanned.worktreeId }, { staleTime: 0 }),
            );
      const commit = scanned?.baseSha || tree?.worktree.baseSha;
      const commits = tree?.commits;
      if (!commit)
        throw new Error("Could not read the base commit SHA for this architecture scan.");
      await persist(
        applyArchitecture(map, feature.id, history.data ?? "", {
          commit,
          ...(commits === undefined ? {} : { commits }),
        }),
        snapshot,
      );
      close();
    });
  }

  return (
    <Overlay
      open
      title={feature.architecture ? "Refresh architecture" : "Map architecture"}
      description={`Inspect tracked files for ${feature.name} to derive User flows, State machine, and Database schema tabs.`}
      size="md"
      onOpenChange={(open) => {
        if (!open) close();
      }}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          {scan ? (
            <Button variant="ghost" disabled={busy} onClick={discard}>
              Discard scan
            </Button>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-2">
            <Button variant="outline" onClick={close}>
              Close
            </Button>
            {!scan || !scan.session ? (
              <Button disabled={busy} onClick={start}>
                {scan ? "Retry scan" : "Start read-only scan"}
              </Button>
            ) : reviewed?.report ? (
              <Button disabled={busy} onClick={apply}>
                Apply architecture
              </Button>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="grid gap-4">
        {previousCommit && (
          <p className="text-meta text-muted-foreground">
            Previously mapped at{" "}
            <code className="font-mono text-foreground">
              {readingWords({ ...feature.architecture, commit: previousCommit })}
            </code>
            .
          </p>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {!scan || !scan.session ? (
          <label htmlFor="arch-scan-agent" className="grid gap-1.5 text-meta">
            Agent
            <FeatureMapAgentSelect
              id="arch-scan-agent"
              aria-label="Agent"
              value={agent}
              choose={choose}
            />
          </label>
        ) : history.isPending ? (
          <p role="status" className="text-muted-foreground">
            Reading architecture scan results…
          </p>
        ) : history.isError ? (
          <p role="alert" className="text-destructive">
            {history.error.message}
          </p>
        ) : !history.data ? (
          <div className="grid gap-2 text-meta text-muted-foreground">
            <p role="status">
              Read-only architecture scan is running on{" "}
              <span className="font-mono">{scan.branch}</span>.
            </p>
            <Link
              className="w-fit text-info hover:underline"
              target="_blank"
              {...sessionLink(scan.session)}
            >
              Open scan session
            </Link>
          </div>
        ) : reviewed?.error ? (
          <div className="grid gap-2">
            <p role="alert" className="text-destructive">
              {reviewed.error}
            </p>
            <Link
              className="w-fit text-info hover:underline"
              target="_blank"
              {...sessionLink(scan.session)}
            >
              Open scan session
            </Link>
          </div>
        ) : reviewed?.report ? (
          <div className="grid gap-2 text-meta">
            <p className="font-medium text-foreground">Ready to apply:</p>
            <ul className="grid list-disc gap-1 pl-5 text-muted-foreground">
              <li>
                User flows: {reviewed.report.flows?.length ?? 0}{" "}
                {(reviewed.report.flows?.length ?? 0) === 1 ? "flow" : "flows"}
              </li>
              <li>
                State machines: {reviewed.report.stateMachines?.length ?? 0}{" "}
                {(reviewed.report.stateMachines?.length ?? 0) === 1 ? "machine" : "machines"}
              </li>
              <li>
                Database schema:{" "}
                {reviewed.report.schema
                  ? `${reviewed.report.schema.tables.length} tables, ${reviewed.report.schema.queries.length} queries`
                  : "none"}
              </li>
            </ul>
          </div>
        ) : null}
      </div>
    </Overlay>
  );
}
