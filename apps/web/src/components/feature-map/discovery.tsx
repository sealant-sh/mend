import { cancelDiscovery, charterTopicOf } from "@mend/domain/feature-interview";
import {
  beginDiscovery,
  CHARTER_TOPICS,
  FEATURE_MAP_QUESTION_LIMIT,
  type MapRepository,
  rangeState,
  type ReadAt,
  type RepositoryRange,
  repositoryRanges,
  type StartedRepository,
  restorePreviousFeatureMap,
  FEATURE_MAP_HARNESSES,
  type DiscoveryJiraContext,
  type DiscoveryLinearContext,
  type FeatureMapHarness,
  type FeatureMap,
  type FeatureMapSnapshot,
  type JiraProjectMapping,
  type LinearProjectMapping,
} from "@mend/domain/workbench";
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
} from "@mend/ui/components/ui/autocomplete";
import { Button } from "@mend/ui/components/ui/button";
import { Checkbox } from "@mend/ui/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@mend/ui/components/ui/select";
import { Spinner } from "@mend/ui/components/ui/spinner";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import { StartsFromSentence } from "#/components/starts-from";
import { startSessionNow, type ProjectDetailDto } from "#/lib/api";
import { agentLogin, agentOf } from "#/lib/new-session";
import { sessionLink } from "#/lib/session-sheet";
import { nameList, startedRepositories, startingBranches } from "#/lib/starts-from";
import { useTRPC } from "#/lib/trpc";
import { useStartingRepositories } from "#/lib/use-starting-repositories";

import { CodeLink } from "./code-link.tsx";
import { uid } from "./model.ts";
import type { Generation } from "./use-generation.ts";

interface Props {
  detail: ProjectDetailDto;
  viewer: string;
  snapshot: FeatureMapSnapshot;
  busy: boolean;
  error: string;
  /** Re-grill structure: a new interview that starts from the charter's answers. */
  regrill?: boolean;
  linearMapping?: LinearProjectMapping | null;
  jiraMapping?: JiraProjectMapping | null;
  jiraSite?: { readonly name: string | null; readonly url: string | null } | null;
  run: (task: () => Promise<void>) => Promise<boolean>;
  persist: (map: FeatureMap, base: FeatureMapSnapshot) => Promise<FeatureMapSnapshot>;
  close: () => void;
}

/**
 * Compact launch dialog for unified Feature Map generation (cohesive features + user flows +
 * state machines + database schemas + Linear/Jira links). Closes immediately on start: the
 * interview and its progress show beside the map (`GenerateStage`), an update's in
 * `GenerationStatusBar`.
 */
export function Discovery({
  detail,
  viewer,
  snapshot,
  busy,
  error,
  regrill = false,
  linearMapping = null,
  jiraMapping = null,
  jiraSite = null,
  run,
  persist,
  close,
}: Props) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { project } = detail;
  const { map } = snapshot;
  const activeFeatures = map.features.filter((f) => !f.archived);
  const hasExisting = activeFeatures.length > 0;
  const canUpdate = hasExisting && Boolean(map.reviewedCommit);
  const hasUnmappedLegacy = activeFeatures.some(
    (f) => !f.evidence?.files.length || !f.architecture,
  );
  const [mode, setMode] = useState<"replace" | "update">(
    regrill || !canUpdate || hasUnmappedLegacy ? "replace" : "update",
  );
  const [revisit, setRevisit] = useState<ReadonlyArray<string>>([]);
  const settledTopics = (map.charter?.answers ?? []).map(
    (each) => charterTopicOf(each.topic) ?? each.topic,
  );
  const title = regrill ? "Re-grill structure" : "Generate feature map";
  const [includeLinear, setIncludeLinear] = useState(Boolean(linearMapping));
  const [includeJira, setIncludeJira] = useState(Boolean(jiraMapping));
  const [agent, choose] = useState<FeatureMapHarness>("codex");
  // With several repositories no branch means each one's default, so nothing is picked at first.
  const repositories = useStartingRepositories(project.id);
  const [typedBranch, setTypedBranch] = useState<string | null>(null);
  const branchInput = typedBranch ?? (repositories === null ? project.defaultBranch : "");
  const branchesQuery = useQuery({
    ...trpc.projects.branches.queryOptions({ id: project.id }),
    retry: false,
  });
  const branchNames =
    repositories !== null
      ? startingBranches(repositories).map((item) => item.name)
      : branchesQuery.isPending || branchesQuery.isError
        ? [project.defaultBranch]
        : branchesQuery.data.map((item) => item.name);
  const start = branchInput.trim() || null;
  const branch = start ?? project.defaultBranch;
  const started = repositories === null ? null : startedRepositories(repositories, start);

  function launch() {
    void run(async () => {
      const request = {
        key: uid(),
        owner: viewer,
        harness: agent,
        branch,
        session: null,
        mode,
      };
      const identity = await client.fetchQuery(
        trpc.platform.sealantIdentity.queryOptions(undefined, { retry: false }),
      );
      if (agentLogin(identity.accounts, request.harness) !== "ready") {
        throw new Error(
          `Connect ${agentOf(request.harness).label} in Settings → Agent logins before generating.`,
        );
      }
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
            .catch(() => ({ projects: [], initiatives: [] })),
        ]);
        linear = {
          teamKey: linearMapping.teamKey,
          teamName: linearMapping.teamName,
          projectName: linearMapping.linearProjectName,
          initiatives: (projectsData.initiatives ?? []).map((item) => ({
            name: item.name,
            status: item.status,
            description: item.description,
          })),
          projects: projectsData.projects.map((p) => ({
            name: p.name,
            state: p.state,
            description: p.description ?? null,
          })),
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
      let jira: DiscoveryJiraContext | null = null;
      if (includeJira && jiraMapping) {
        const [issuesData, epicsData, projectsData] = await Promise.all([
          client.fetchQuery(
            trpc.jira.projectIssues.queryOptions(
              { projectId: project.id, includeCompleted: true },
              { staleTime: 0, retry: false },
            ),
          ),
          client
            .fetchQuery(
              trpc.jira.epics.queryOptions(
                { projectKey: jiraMapping.jiraProjectKey },
                { staleTime: 0, retry: false },
              ),
            )
            .catch(() => ({ epics: [] })),
          client
            .fetchQuery(trpc.jira.projects.queryOptions(undefined, { staleTime: 0, retry: false }))
            .catch(() => ({ projects: [] })),
        ]);
        jira = {
          siteName: issuesData.siteName ?? jiraSite?.name ?? null,
          siteUrl: issuesData.siteUrl ?? jiraSite?.url ?? null,
          projectKey: jiraMapping.jiraProjectKey,
          projectName: jiraMapping.jiraProjectName,
          epicKey: jiraMapping.jiraEpicKey,
          epicSummary: jiraMapping.jiraEpicSummary,
          projects: projectsData.projects.map((p) => ({
            key: p.key,
            name: p.name,
            projectTypeKey: p.projectTypeKey,
          })),
          epics: epicsData.epics.map((epic) => ({
            key: epic.key,
            summary: epic.summary,
            statusName: epic.statusName,
          })),
          issues: issuesData.issues.map((issue) => ({
            key: issue.key,
            title: issue.title,
            issueType: issue.issueType,
            statusName: issue.statusName,
            priorityName: issue.priorityName,
            epicKey: issue.epicKey,
            epicSummary: issue.epicSummary,
            labels: issue.labels,
            components: issue.components,
            url: issue.url,
          })),
        };
      }
      const readLatestMap = () =>
        client.fetchQuery(
          trpc.projects.featureMap.queryOptions({ id: project.id }, { staleTime: 0 }),
        );
      try {
        await beginDiscovery(
          snapshot,
          request,
          {
            save: (base, data) => persist(data, base),
            read: readLatestMap,
            start: (prompt) =>
              startSessionNow(
                request.key,
                {
                  _tag: "project",
                  projectId: project.id,
                  ...(repositories === null
                    ? { base: branch }
                    : start === null
                      ? {}
                      : { base: start }),
                  autoLand: false,
                  label: mode === "update" ? "Update feature map" : title,
                },
                request.harness,
                { prompt },
              ),
          },
          {
            mode,
            repositories: started,
            linear,
            jira,
            ...(regrill ? { regrill: { revisit } } : {}),
          },
        );
      } catch (err) {
        // Release an unattached reservation (e.g. nonexistent branch) so the user can fix the
        // branch name and retry inside the dialog without getting stuck on a stale lock.
        try {
          const latest = await readLatestMap();
          if (latest.map.discovery?.key === request.key && latest.map.discovery.session === null) {
            await persist(cancelDiscovery(latest.map), latest);
          }
        } catch {
          // Best-effort cleanup; surface the original launch error below.
        }
        throw err;
      }
      await Promise.all([
        client.invalidateQueries({ queryKey: trpc.projects.detail.queryKey({ id: project.id }) }),
        client.invalidateQueries({
          queryKey: trpc.projects.featureMap.queryKey({ id: project.id }),
        }),
      ]);
      close();
    });
  }

  const where =
    repositories === null ? <code>{branch}</code> : nameList(repositories.map(({ name }) => name));

  return (
    <Overlay
      open
      title={title}
      size="md"
      fullHeightOnPhone
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button disabled={busy} onClick={launch}>
            {busy ? "Starting…" : title}
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <p className="text-row text-muted-foreground">
        {mode === "update" ? (
          <>
            Reads what changed in <strong>{project.name}</strong> ({where}) and updates the map.{" "}
            {map.charter
              ? "It follows the map charter and asks only about something it can't place."
              : "It keeps the areas the map has and asks nothing."}
          </>
        ) : (
          <>
            Reads <strong>{project.name}</strong> ({where}) first, then asks up to{" "}
            {FEATURE_MAP_QUESTION_LIMIT} questions about how to organise the map. You can skip any
            of them. It maps nothing until you accept the outline.
          </>
        )}
      </p>
      {regrill && settledTopics.length > 0 && (
        <fieldset className="grid gap-1 border-t pt-3">
          <legend className="float-left w-full text-meta font-medium text-foreground">
            Ask again about
          </legend>
          <p className="text-meta text-muted-foreground">
            Mend starts from the current answers and asks again where the facts changed. Pick any
            others you want to revisit.
          </p>
          <div className="grid sm:grid-cols-2">
            {[...CHARTER_TOPICS, ...settledTopics]
              .filter(
                (topic, at, all) => all.indexOf(topic) === at && settledTopics.includes(topic),
              )
              .map((topic) => (
                <label key={topic} className="flex min-h-9 items-center gap-2.5 max-lg:min-h-11">
                  <Checkbox
                    checked={revisit.includes(topic)}
                    onCheckedChange={(on) =>
                      setRevisit(
                        on ? [...revisit, topic] : revisit.filter((each) => each !== topic),
                      )
                    }
                  />
                  {topic}
                </label>
              ))}
          </div>
        </fieldset>
      )}
      {canUpdate && !regrill && (
        <fieldset className="grid gap-2 border-t pt-3">
          <legend className="text-meta font-medium text-foreground">Mode</legend>
          <div className="flex items-start gap-2.5 text-row">
            <input
              id="generate-mode-replace"
              type="radio"
              name="generate-mode"
              className="mt-1"
              checked={mode === "replace"}
              onChange={() => setMode("replace")}
            />
            <label htmlFor="generate-mode-replace" className="grid gap-0.5">
              <strong className="font-medium">Rebuild from scratch</strong>
              <span className="text-meta text-muted-foreground">
                Asks how to organise the map again, then replaces it, with full architecture. Undo
                brings back the map and charter you have now.
              </span>
            </label>
          </div>
          <div className="flex items-start gap-2.5 text-row">
            <input
              id="generate-mode-update"
              type="radio"
              name="generate-mode"
              className="mt-1"
              checked={mode === "update"}
              onChange={() => setMode("update")}
            />
            <label htmlFor="generate-mode-update" className="grid gap-0.5">
              <strong className="font-medium">Update from recent changes</strong>
              <span className="text-meta text-muted-foreground">
                {started === null ? (
                  <>
                    Keeps existing features and updates what changed since{" "}
                    <code>{map.reviewedCommit?.slice(0, 10)}</code>.
                  </>
                ) : (
                  <>
                    Keeps existing features and updates what changed in each repository.
                    <RepositoryRanges ranges={repositoryRanges(map, started)} />
                  </>
                )}
              </span>
            </label>
          </div>
        </fieldset>
      )}
      {linearMapping || jiraMapping ? (
        <div className="grid gap-3 border-t pt-3">
          {linearMapping && (
            <div className="flex items-start gap-2.5 text-row">
              <input
                id="generate-include-linear"
                type="checkbox"
                className="mt-1"
                checked={includeLinear}
                onChange={(e) => setIncludeLinear(e.target.checked)}
              />
              <label htmlFor="generate-include-linear" className="grid gap-0.5">
                <strong className="font-medium">
                  Include Linear ({linearMapping.teamName} · {linearMapping.teamKey}
                  {linearMapping.linearProjectName ? ` · ${linearMapping.linearProjectName}` : ""})
                </strong>
                <span className="text-meta text-muted-foreground">
                  Uses live Linear initiatives, projects, issues, and the read-only{" "}
                  <code>linear</code> MCP server to organize product areas and attach tickets.
                </span>
              </label>
            </div>
          )}
          {jiraMapping && (
            <div className="flex items-start gap-2.5 text-row">
              <input
                id="generate-include-jira"
                type="checkbox"
                className="mt-1"
                checked={includeJira}
                onChange={(e) => setIncludeJira(e.target.checked)}
              />
              <label htmlFor="generate-include-jira" className="grid gap-0.5">
                <strong className="font-medium">
                  Include Jira ({jiraMapping.jiraProjectName} · {jiraMapping.jiraProjectKey}
                  {jiraMapping.jiraEpicKey ? ` · ${jiraMapping.jiraEpicKey}` : ""})
                </strong>
                <span className="text-meta text-muted-foreground">
                  Uses live Jira spaces, epics, issues, and the read-only <code>jira</code> MCP
                  server to organize product areas and attach tickets.
                </span>
              </label>
            </div>
          )}
        </div>
      ) : (
        <p className="border-t pt-3 text-meta text-muted-foreground">
          Want Linear or Jira projects, epics, and issues included? Map a tracker in{" "}
          <Link
            to="/projects/$projectId/settings/general"
            params={{ projectId: project.id }}
            className="underline underline-offset-2"
          >
            Project settings → General
          </Link>
          .
        </p>
      )}
      <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
        <div className="grid gap-1">
          <label htmlFor="discovery-branch" className="text-meta font-medium">
            Branch
          </label>
          <Autocomplete items={branchNames} value={branchInput} onValueChange={setTypedBranch}>
            <AutocompleteInput
              id="discovery-branch"
              placeholder={repositories === null ? project.defaultBranch : "Default branches"}
              aria-describedby={repositories === null ? undefined : "discovery-starts-from"}
              disabled={busy}
              className="w-full font-mono"
            />
            <AutocompleteContent>
              <AutocompleteEmpty>
                {repositories === null && branchesQuery.isPending
                  ? "Reading branches…"
                  : repositories === null && branchesQuery.isError
                    ? "Branches didn't load. Mend tries what you typed."
                    : "No branch matches. Mend tries what you typed."}
              </AutocompleteEmpty>
              <AutocompleteList>
                {(item: string) => (
                  <AutocompleteItem key={item} value={item} className="font-mono">
                    {item}
                  </AutocompleteItem>
                )}
              </AutocompleteList>
            </AutocompleteContent>
          </Autocomplete>
        </div>
        <div className="grid gap-1">
          <label htmlFor="discovery-agent" className="text-meta font-medium">
            Agent
          </label>
          <Select
            value={agent}
            disabled={busy}
            onValueChange={(value) => {
              const harness = FEATURE_MAP_HARNESSES.find((each) => each === value);
              if (harness !== undefined) choose(harness);
            }}
          >
            <SelectTrigger id="discovery-agent" className="h-9 w-full">
              <SelectValue>{agentOf(agent).label}</SelectValue>
            </SelectTrigger>
            <SelectContent align="start" alignItemWithTrigger={false}>
              {FEATURE_MAP_HARNESSES.map((harness) => (
                <SelectItem key={harness} value={harness}>
                  {agentOf(harness).label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {repositories === null ? null : (
          <div id="discovery-starts-from" className="text-meta text-muted-foreground sm:col-span-2">
            <StartsFromSentence repositories={repositories} start={start} />
          </div>
        )}
      </div>
    </Overlay>
  );
}

/** What an update reads in each repository: since which commit, all of a new one, or nothing. */
function RepositoryRanges({
  ranges,
}: {
  readonly ranges: ReadonlyArray<RepositoryRange<StartedRepository>>;
}) {
  return (
    <ul className="mt-1 grid gap-0.5">
      {ranges.map((range) => {
        const state = rangeState(range);
        const since = <code>{range.from?.slice(0, 10)}</code>;
        return (
          <li key={range.repository.id}>
            <span className="text-foreground">{range.repository.name}</span>:{" "}
            {state === "new" ? (
              "new to the map, read whole"
            ) : state === "current" ? (
              <>no new commits since {since}</>
            ) : (
              <>
                {state === "moved" ? "new commits since " : "since "}
                {since}
              </>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Non-blocking live progress bar of an update, and the one-click Undo banner once a run finished,
 * right above the Feature Map canvas.
 */
export function GenerationStatusBar({
  detail,
  snapshot,
  generation,
  linearMapping,
  jiraMapping = null,
  editable,
  busy,
  run,
  persist,
}: {
  readonly detail: ProjectDetailDto;
  readonly snapshot: FeatureMapSnapshot;
  readonly generation: Generation;
  readonly linearMapping: LinearProjectMapping | null;
  readonly jiraMapping?: JiraProjectMapping | null;
  readonly editable: boolean;
  readonly busy: boolean;
  readonly run: (task: () => Promise<void>) => Promise<boolean>;
  readonly persist: (map: FeatureMap, base: FeatureMapSnapshot) => Promise<FeatureMapSnapshot>;
}) {
  const { project } = detail;
  const { map } = snapshot;
  const { scan, session, failedEarly, archDone, archTotal } = generation;

  if (scan) {
    const pct =
      scan.phase === "architecture" && archTotal > 0
        ? Math.max(12, Math.min(100, Math.round((archDone / archTotal) * 100)))
        : 0;

    return (
      <div
        role="status"
        className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b bg-card px-4 py-2.5 text-row"
      >
        {failedEarly ? (
          <span className="min-w-0 flex-1 text-destructive">
            Feature map generation ended before finishing.
          </span>
        ) : (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="inline-flex items-center gap-2 font-medium text-foreground">
              <Spinner aria-hidden className="size-3.5" />
              {scan.phase === "architecture"
                ? `Tracing user flows, state machines & DB schemas (${archDone}/${archTotal})…`
                : `Updating feature map · Reading ${project.name} (${scan.branch})${
                    linearMapping || jiraMapping
                      ? ` and ${[
                          linearMapping ? `Linear (${linearMapping.teamName})` : null,
                          jiraMapping ? `Jira (${jiraMapping.jiraProjectKey})` : null,
                        ]
                          .filter(Boolean)
                          .join(" + ")}`
                      : ""
                  }…`}
            </span>
            {scan.phase === "architecture" && archTotal > 0 && (
              <div aria-hidden className="h-1.5 w-32 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-primary transition-all duration-300"
                  style={{ width: `${pct}%` }}
                />
              </div>
            )}
          </div>
        )}
        <div className="flex shrink-0 items-center gap-2">
          {session && (
            <Link
              {...sessionLink(session.id)}
              target="_blank"
              className="inline-flex items-center gap-1 text-meta text-muted-foreground hover:text-foreground"
            >
              Logs
              <ExternalLinkIcon className="size-3" aria-hidden />
            </Link>
          )}
          {editable && failedEarly && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={generation.retry}
            >
              Retry
            </Button>
          )}
          {editable && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={generation.cancel}
            >
              {failedEarly ? "Dismiss" : "Cancel"}
            </Button>
          )}
        </div>
      </div>
    );
  }

  if (map.previousMap) {
    const active = map.features.filter((f) => !f.archived);
    const flowCount = active.reduce((sum, f) => sum + (f.architecture?.flows?.length ?? 0), 0);
    const stateCount = active.reduce(
      (sum, f) => sum + (f.architecture?.stateMachines?.length ?? 0),
      0,
    );
    const dbCount = active.filter((f) => f.architecture?.schema).length;
    const summaryParts = [
      `${active.length} ${active.length === 1 ? "feature" : "features"}`,
      ...(flowCount > 0 ? [`${flowCount} ${flowCount === 1 ? "flow" : "flows"}`] : []),
      ...(stateCount > 0
        ? [`${stateCount} ${stateCount === 1 ? "state machine" : "state machines"}`]
        : []),
      ...(dbCount > 0 ? [`${dbCount} DB ${dbCount === 1 ? "schema" : "schemas"}`] : []),
    ];

    return (
      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-2 border-b bg-card px-4 py-2 text-row"
      >
        <span className="text-muted-foreground">
          <strong className="font-medium text-foreground">Feature map updated</strong> ·{" "}
          {summaryParts.join(" · ")}
        </span>
        {editable && (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await persist(restorePreviousFeatureMap(map), snapshot);
                })
              }
            >
              <RotateCcwIcon className="size-3.5" aria-hidden />
              Undo
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Dismiss update banner"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await persist({ ...map, previousMap: null }, snapshot);
                })
              }
            >
              <XIcon className="size-3.5" aria-hidden />
            </Button>
          </div>
        )}
      </div>
    );
  }

  return null;
}

export function SourceFiles({
  repositories,
  at,
  files,
}: {
  readonly repositories: ReadonlyArray<MapRepository>;
  readonly at: ReadAt;
  readonly files: readonly string[];
}) {
  return (
    <span className="font-mono text-meta text-foreground-2 wrap-anywhere">
      {Array.from(new Set(files)).map((file, i) => (
        <span key={file}>
          {i > 0 && ", "}
          <CodeLink repositories={repositories} at={at} file={file} />
        </span>
      ))}
    </span>
  );
}
