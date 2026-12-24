import {
  applyDiscovery,
  beginDiscovery,
  discoveryIssue,
  discoveryReply,
  evidenceLines,
  githubFileUrl,
  reviewDiscovery,
  type DiscoveryLinearContext,
  type FeatureMapSnapshot,
  type FeatureMap,
  type LinearProjectMapping,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import { startSessionNow, type ProjectDetailDto } from "#/lib/api";
import { agentLogin } from "#/lib/new-session";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

import { uid } from "./model.ts";

interface Props {
  detail: ProjectDetailDto;
  viewer: string;
  snapshot: FeatureMapSnapshot;
  busy: boolean;
  error: string;
  linearMapping?: LinearProjectMapping | null;
  initialFullRescan?: boolean;
  run: (task: () => Promise<void>) => Promise<boolean>;
  persist: (map: FeatureMap, base: FeatureMapSnapshot) => Promise<FeatureMapSnapshot>;
  close: () => void;
}

export function Discovery({
  detail,
  viewer,
  snapshot,
  busy,
  error,
  linearMapping = null,
  initialFullRescan = false,
  run,
  persist,
  close,
}: Props) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { project } = detail;
  const { map } = snapshot;
  const scan = map.discovery;
  const [agent, choose] = useState<"codex" | "claude">("codex");
  const canChooseScope = map.features.length > 0 && Boolean(map.reviewedCommit);
  const [fullRescan, setFullRescan] = useState(initialFullRescan || !canChooseScope);
  const [includeLinear, setIncludeLinear] = useState(Boolean(linearMapping));
  const session = detail.sessions.find((s) => s.id === scan?.session);
  const sessionId = session?.id;
  const history = useQuery(
    queryOptions({
      queryKey: ["feature-discovery", viewer, project.id, sessionId],
      enabled: !!sessionId,
      retry: false,
      refetchInterval: (q) =>
        q.state.data && reviewDiscovery(map, q.state.data).rows ? false : 5000,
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
  const reply = history.data;
  const result = reply ? reviewDiscovery(map, reply) : null;
  const branch = scan?.branch ?? project.defaultBranch;

  function launch() {
    void run(async () => {
      const request = scan ?? { key: uid(), owner: viewer, harness: agent, branch, session: null };
      const identity = await client.fetchQuery(
        trpc.platform.sealantIdentity.queryOptions(undefined, { retry: false }),
      );
      if (agentLogin(identity.accounts, request.harness) !== "ready")
        throw new Error(
          "Connect " + request.harness + " in Settings → Agent logins before starting.",
        );
      let linear: DiscoveryLinearContext | null = null;
      if (includeLinear && linearMapping) {
        const [issuesData, projectsData] = await Promise.all([
          client.fetchQuery(
            trpc.linear.projectIssues.queryOptions(
              { projectId: project.id, includeCompleted: true },
              { staleTime: 0, retry: false },
            ),
          ),
          client
            .fetchQuery(
              trpc.linear.teamProjects.queryOptions(
                { teamId: linearMapping.teamId },
                { staleTime: 0, retry: false },
              ),
            )
            .catch(() => ({ projects: [] })),
        ]);
        linear = {
          teamKey: linearMapping.teamKey,
          teamName: linearMapping.teamName,
          projectName: linearMapping.linearProjectName,
          projects: projectsData.projects.map((p) => ({ name: p.name, state: p.state })),
          issues: issuesData.issues.map((issue) => ({
            identifier: issue.identifier,
            title: issue.title,
            stateName: issue.stateName,
            stateType: issue.stateType,
            priorityLabel: issue.priorityLabel,
            labels: issue.labels,
            url: issue.url,
          })),
        };
      }
      await beginDiscovery(
        snapshot,
        request,
        {
          save: (base, data) => persist(data, base),
          read: () =>
            client.fetchQuery(
              trpc.projects.featureMap.queryOptions({ id: project.id }, { staleTime: 0 }),
            ),
          start: (prompt) =>
            startSessionNow(
              request.key,
              { _tag: "project", projectId: project.id, base: branch, autoLand: false },
              request.harness,
              { prompt },
            ),
        },
        { fullRescan, linear },
      );
      await client.invalidateQueries({
        queryKey: trpc.projects.detail.queryKey({ id: project.id }),
      });
    });
  }
  function finish(data: FeatureMap) {
    void run(async () => {
      await persist(data, snapshot);
      close();
    });
  }

  const startLabel = busy
    ? "Starting…"
    : scan
      ? "Resume start"
      : fullRescan && includeLinear && linearMapping
        ? "Rebuild map with Linear"
        : fullRescan && canChooseScope
          ? "Start full rescan"
          : "Start discovery";

  return (
    <Overlay
      open
      title={
        scan
          ? "Review discovery"
          : fullRescan && includeLinear && linearMapping && canChooseScope
            ? "Rebuild feature map with Linear"
            : map.features.length
              ? "Refresh features"
              : "Discover features"
      }
      size="lg"
      fullHeightOnPhone
      onOpenChange={(open) => {
        if (!open) close();
      }}
      footer={
        <>
          {scan && (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => {
                if (
                  window.confirm(
                    "Discard this review? The session stays in the project and any running turn continues.",
                  )
                )
                  finish({ ...map, discovery: null });
              }}
            >
              Discard review
            </Button>
          )}
          <Button variant="outline" onClick={close}>
            Close
          </Button>
          {!scan?.session && (!scan || scan.owner === viewer) && (
            <Button disabled={busy} onClick={launch}>
              {startLabel}
            </Button>
          )}
        </>
      }
    >
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="grid gap-1">
        <strong className="wrap-anywhere">
          {project.name} · <code>{branch}</code>
        </strong>
        {map.reviewedCommit && !fullRescan && (
          <p>
            Compare with the last review at <code>{map.reviewedCommit.slice(0, 10)}</code>.
          </p>
        )}
      </div>
      {!scan ? (
        <>
          <p>
            Start a session with your agent login in a new worktree. Mend asks the agent to read the
            code without editing it. Automatic landing is off.
          </p>
          <p>
            Review suggested features, area updates, Linear links, archives and prerequisites before
            sharing them with the project. Existing feature names and workflows stay in place.
          </p>
          {canChooseScope && (
            <fieldset className="grid gap-2 border-t pt-3">
              <legend className="text-meta font-medium text-foreground">Scan scope</legend>
              <div className="flex items-start gap-2.5 text-row">
                <input
                  id="discovery-scope-incremental"
                  type="radio"
                  name="discovery-scope"
                  className="mt-1"
                  checked={!fullRescan}
                  onChange={() => setFullRescan(false)}
                />
                <label htmlFor="discovery-scope-incremental" className="grid gap-0.5">
                  <strong className="font-medium">Incremental refresh</strong>
                  <span className="text-meta text-muted-foreground">
                    Inspect changes since <code>{map.reviewedCommit?.slice(0, 10)}</code> and check
                    existing entries.
                  </span>
                </label>
              </div>
              <div className="flex items-start gap-2.5 text-row">
                <input
                  id="discovery-scope-full"
                  type="radio"
                  name="discovery-scope"
                  className="mt-1"
                  checked={fullRescan}
                  onChange={() => setFullRescan(true)}
                />
                <label htmlFor="discovery-scope-full" className="grid gap-0.5">
                  <strong className="font-medium">Rebuild whole map</strong>
                  <span className="text-meta text-muted-foreground">
                    Re-read the whole repository from scratch, reorganize product areas, attach
                    issues and catch anything missed.
                  </span>
                </label>
              </div>
            </fieldset>
          )}
          {linearMapping ? (
            <div className="flex items-start gap-2.5 border-t pt-3 text-row">
              <input
                id="discovery-include-linear"
                type="checkbox"
                className="mt-1"
                checked={includeLinear}
                onChange={(e) => setIncludeLinear(e.target.checked)}
              />
              <label htmlFor="discovery-include-linear" className="grid gap-0.5">
                <strong className="font-medium">
                  Use Linear projects and issues ({linearMapping.teamName} · {linearMapping.teamKey}
                  {linearMapping.linearProjectName ? ` · ${linearMapping.linearProjectName}` : ""})
                </strong>
                <span className="text-meta text-muted-foreground">
                  Feeds live Linear projects and issues into the prompt and enables read-only lookup
                  through the organization&apos;s <code>linear</code> MCP server.
                </span>
              </label>
            </div>
          ) : (
            <p className="text-meta text-muted-foreground">
              Map a Linear team in{" "}
              <Link
                to="/projects/$projectId/settings/general"
                params={{ projectId: project.id }}
                className="underline underline-offset-2"
              >
                Project settings → General
              </Link>{" "}
              to rebuild the map with Linear projects and issues.
            </p>
          )}
          <label htmlFor="discovery-agent" className="grid gap-1">
            Agent
            <NativeSelect
              id="discovery-agent"
              value={agent}
              onChange={(e) => choose(e.target.value === "claude" ? "claude" : "codex")}
            >
              <option value="codex">Codex</option>
              <option value="claude">Claude</option>
            </NativeSelect>
          </label>
        </>
      ) : !scan.session ? (
        <p>
          {busy
            ? "Starting the session…"
            : scan.owner === viewer
              ? "Resume the original start if the connection closed."
              : "Another project member started discovery. Waiting for the session."}
        </p>
      ) : !session ? (
        <p>
          Waiting for the project to list this session. If it was removed, discard the review to
          start again.
        </p>
      ) : (
        <>
          <Link {...sessionLink(session.id)} target="_blank" className="text-primary">
            Open session · {session.status} · {session.baseSha.slice(0, 10)}
          </Link>
          {history.isError ? (
            <p role="alert">
              {history.error.message}{" "}
              <Button variant="outline" onClick={() => void history.refetch()}>
                Retry
              </Button>
            </p>
          ) : history.isPending ? (
            <p>Reading the session…</p>
          ) : !reply ? (
            <p>No suggestions yet. Open the session to check progress or answer a question.</p>
          ) : result?.error ? (
            <p role="alert">{result.error}</p>
          ) : (
            result?.rows && (
              <Suggestions
                key={JSON.stringify([snapshot.revision, reply])}
                map={map}
                origin={project.originUrl ?? null}
                commit={session.baseSha}
                rows={result.rows}
                skipped={result.skipped}
                busy={busy}
                apply={(selected) =>
                  finish(applyDiscovery(map, reply, selected, session.baseSha, uid))
                }
              />
            )
          )}
        </>
      )}
    </Overlay>
  );
}

function Suggestions({
  origin,
  commit,
  map,
  rows,
  skipped,
  apply,
  busy,
}: {
  origin: string | null;
  commit: string;
  map: FeatureMap;
  rows: NonNullable<ReturnType<typeof reviewDiscovery>["rows"]>;
  skipped: number;
  apply: (keys: string[]) => void;
  busy: boolean;
}) {
  const [selected, set] = useState<string[]>([]);
  const issue = discoveryIssue(map, rows, selected);
  const additions = rows.filter((r) => r.proposal._tag === "Add").map((r) => r.key);
  const allKeys = rows.map((r) => r.key);
  return (
    <div className="grid min-w-0 shrink-0 gap-4">
      <p>
        {rows.length
          ? "Select the changes to share. Links add prerequisites between features. Updates refresh the description, area, code references and linked issues. Archived features keep their history."
          : "No changes to review."}{" "}
        {skipped > 0 && "Skipped " + skipped + " known, dismissed or unavailable entries."}
      </p>
      {rows.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => set(allKeys)}>
            Select all ({allKeys.length})
          </Button>
          {additions.length > 0 && additions.length < allKeys.length && (
            <Button
              variant="outline"
              onClick={() => set([...new Set([...selected, ...additions])])}
            >
              Select all additions
            </Button>
          )}
          {selected.length > 0 && (
            <Button variant="ghost" onClick={() => set([])}>
              Clear
            </Button>
          )}
        </div>
      )}
      {rows.map(({ key, proposal: p, title, previous, previousArea, proposedArea }) => (
        <label key={key} className="flex items-start gap-3 border-t py-3 wrap-anywhere">
          <input
            type="checkbox"
            className="mt-1"
            checked={selected.includes(key)}
            onChange={(e) =>
              set(e.target.checked ? [...selected, key] : selected.filter((k) => k !== key))
            }
          />
          <span className="grid min-w-0 gap-1">
            <strong>
              {p._tag} · {title}
            </strong>
            {p._tag !== "Add" && <span>{p.reason}</span>}
            {p._tag === "Update" && proposedArea !== undefined && proposedArea !== previousArea && (
              <span className="text-meta text-muted-foreground">
                Area · {previousArea ?? "Unassigned"} → {proposedArea ?? "Unassigned"}
              </span>
            )}
            {p._tag === "Link" && <SourceFiles origin={origin} commit={commit} files={p.files} />}
            {previous && (
              <span className="text-muted-foreground">
                Current · {previous.description || "No description"}
                {previous.evidence && " · " + evidenceLines(previous.evidence).join(" · ")}
              </span>
            )}
            {"evidence" in p && (
              <>
                <span>{p.description}</span>
                {p.externalIssues && p.externalIssues.length > 0 && (
                  <span className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {p.externalIssues.map((ext) => (
                      <span
                        key={`${ext.source}:${ext.key}`}
                        className="rounded border px-1.5 py-0.5 font-mono text-meta text-muted-foreground"
                      >
                        {ext.key}
                        {ext.state ? ` · ${ext.state}` : ""}
                      </span>
                    ))}
                  </span>
                )}
                <SourceFiles origin={origin} commit={commit} files={p.evidence.files} />
                {evidenceLines(p.evidence, false).map((line) => (
                  <span className="text-meta text-muted-foreground" key={line}>
                    {line}
                  </span>
                ))}
              </>
            )}
          </span>
        </label>
      ))}
      {issue && (
        <p role="alert" className="text-destructive">
          {issue}
        </p>
      )}
      <Button
        disabled={busy || !!issue || (!!rows.length && !selected.length)}
        onClick={() => apply(selected)}
      >
        {rows.length ? "Apply selected (" + selected.length + ")" : "Mark as reviewed"}
      </Button>
    </div>
  );
}

export function SourceFiles({
  origin,
  commit,
  files,
  bare = false,
}: {
  origin: string | null;
  commit: string;
  files: readonly string[];
  bare?: boolean;
}) {
  return (
    <span
      className={
        bare
          ? "font-mono text-meta text-foreground-2 wrap-anywhere"
          : "text-meta text-muted-foreground wrap-anywhere"
      }
    >
      {!bare && "Files · "}
      {Array.from(new Set(files)).map((file, i) => {
        const url = githubFileUrl(origin, commit, file);
        return (
          <span key={file}>
            {i > 0 && ", "}
            {url ? (
              <a
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="text-info underline"
              >
                {file}
              </a>
            ) : (
              file
            )}
          </span>
        );
      })}
    </span>
  );
}
