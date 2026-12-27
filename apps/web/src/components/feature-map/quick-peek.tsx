import {
  checkContextIssue,
  type ExternalIssue,
  type FeatureMap,
  type FeatureMapSnapshot,
  type MapFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, XIcon } from "lucide-react";

import type { ProjectSessionRow } from "#/lib/project-sessions";

import { useFeatureCatalogue } from "./catalogue/feature-tabs.tsx";
import { counted } from "./catalogue/parts.tsx";
import { QuickPeekCheckStrip } from "./evidence.tsx";
import {
  bugState,
  date,
  featureRuntimeLabel,
  featureSpecs,
  featureSummary,
  featureWorkContext,
  isOpen,
  shortId,
  type Progress,
} from "./model.ts";
import { latestCheckSubject } from "./update-records.ts";

interface Props {
  projectId: string;
  map: FeatureMap;
  snapshot: FeatureMapSnapshot;
  feature: MapFeature;
  changes: readonly Progress[];
  externalIssues?: readonly ExternalIssue[] | undefined;
  sessions: readonly ProjectSessionRow[];
  defaultBranch: string;
  repositories: readonly string[];
  relatedProjects: readonly string[];
  style?: React.CSSProperties | undefined;
  onClose: () => void;
  onOpen: (id: string) => void;
  onOpenChange: (featureId: string, changeId: string) => void;
  onOpenBug: (bugId: string) => void;
  onPeek: (id: string) => void;
}

const NO_EXTERNAL_ISSUES: readonly ExternalIssue[] = [];

/** The feature's APIs and queries, each opening its tab; nothing when it has none. */
function CatalogueRow({ projectId, featureId }: { projectId: string; featureId: string }) {
  const catalogue = useFeatureCatalogue(projectId, featureId);
  if (catalogue.isPending || catalogue.isError) return null;
  const { operations, queries } = catalogue.data;
  const links = [
    {
      tab: "apis" as const,
      count: operations.length,
      words: counted(operations.length, "API", "APIs"),
    },
    {
      tab: "queries" as const,
      count: queries.length,
      words: counted(queries.length, "query", "queries"),
    },
  ].filter(({ count }) => count > 0);
  if (links.length === 0) return null;
  return (
    <div className="flex items-baseline justify-between gap-3 py-2">
      <dt className="shrink-0 text-muted-foreground">APIs and queries</dt>
      <dd className="flex min-w-0 gap-3 text-right">
        {links.map(({ tab, words }) => (
          <Link
            key={tab}
            to="/projects/$projectId/features"
            params={{ projectId }}
            search={{ feature: featureId, tab }}
            className="text-info hover:underline"
          >
            {words}
          </Link>
        ))}
      </dd>
    </div>
  );
}

export function QuickPeekCard({
  projectId,
  map,
  snapshot,
  feature,
  changes,
  externalIssues = NO_EXTERNAL_ISSUES,
  sessions,
  defaultBranch,
  repositories,
  relatedProjects,
  style,
  onClose,
  onOpen,
  onOpenChange,
  onOpenBug,
  onPeek,
}: Props) {
  const areaName = map.areas.find((a) => a.id === feature.area)?.name ?? "Unassigned";
  const summary = featureSummary(feature.description);
  const linked = changes.filter((p) => p.change.features.includes(feature.id));
  const work = featureWorkContext(map, feature.id, changes);
  const openBugs = map.bugs.filter((b) => b.features.includes(feature.id) && isOpen(b));
  const subject = latestCheckSubject(feature, linked);
  const lastCheck = subject?.checks?.at(-1);
  const checkTarget =
    subject && "worktree" in subject
      ? sessions.find((r) => r.worktreeId === subject.worktree)?.worktree
      : feature.release.trim() || defaultBranch;
  const checkIssue = lastCheck ? checkContextIssue(lastCheck, snapshot.context, map.bugs) : null;
  const requires = map.features.filter((f) => !f.archived && feature.requires.includes(f.id));
  const services = feature.evidence?.services ?? [];
  const runtimeLabel = featureRuntimeLabel(feature);
  const specs = featureSpecs(feature);
  const primaryActive = work.activeChanges[0] ?? linked[0];
  const primaryBug = openBugs[0];
  const primaryExternal = externalIssues[0];
  const totalIssues = openBugs.length + externalIssues.length;
  const primaryUpstream = work.upstreamActive[0];
  const primaryBlocker = work.blockedBy[0];

  return (
    <aside
      aria-label={feature.name}
      style={style}
      className="z-30 flex flex-col overflow-hidden rounded-xl border border-sheet-border bg-popover text-popover-foreground shadow-pop max-lg:fixed max-lg:inset-x-3 max-lg:top-auto! max-lg:right-3! max-lg:bottom-3 max-lg:left-3! max-lg:max-h-[75dvh] max-lg:w-auto max-lg:overflow-y-auto lg:absolute lg:w-96"
    >
      <div className="grid gap-1 border-b px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-meta text-muted-foreground">{areaName}</span>
          <Button
            variant="ghost"
            size="sm"
            className="size-7 shrink-0 p-0"
            aria-label="Close summary"
            onClick={onClose}
          >
            <XIcon className="size-4" />
          </Button>
        </div>
        <h3 className="text-lead font-semibold wrap-anywhere">{feature.name}</h3>
        {summary && <p className="line-clamp-3 text-meta text-muted-foreground">{summary}</p>}
      </div>

      <div className="grid gap-3 px-4 py-3">
        <QuickPeekCheckStrip
          subject={subject}
          sessions={sessions}
          targetName={checkTarget}
          contextIssue={checkIssue}
          onOpen={() => onOpen(feature.id)}
        />

        <dl className="grid divide-y border-y text-meta">
          <div className="flex items-baseline justify-between gap-3 py-2">
            <dt className="shrink-0 text-muted-foreground">Being worked on</dt>
            <dd className="min-w-0 text-right">
              {primaryActive ? (
                <button
                  type="button"
                  className={cn(
                    "font-medium hover:underline",
                    primaryActive.state === "Waiting on you"
                      ? "text-warning"
                      : primaryActive.state === "Failed"
                        ? "text-destructive"
                        : "text-info",
                  )}
                  onClick={() => onOpenChange(feature.id, primaryActive.change.id)}
                >
                  {shortId(map, primaryActive.change)} · {primaryActive.state}
                </button>
              ) : (
                <span className="text-muted-foreground">None</span>
              )}
            </dd>
          </div>

          {(primaryUpstream || primaryBlocker || work.waitingDownstream.length > 0) && (
            <div className="flex items-baseline justify-between gap-3 py-2">
              <dt className="shrink-0 text-muted-foreground">
                {work.waitingDownstream.length > 0 ? "Blocking" : "Related work"}
              </dt>
              <dd className="min-w-0 text-right">
                {work.waitingDownstream.length > 0 ? (
                  <span className="text-foreground-2">
                    {work.waitingDownstream.length} downstream{" "}
                    {work.waitingDownstream.length === 1 ? "feature" : "features"}
                  </span>
                ) : primaryBlocker ? (
                  <span className="text-foreground-2">Queued after {primaryBlocker.changeId}</span>
                ) : primaryUpstream ? (
                  <button
                    type="button"
                    className="truncate text-info hover:underline"
                    onClick={() => onPeek(primaryUpstream.feature.id)}
                  >
                    {primaryUpstream.changeId} on {primaryUpstream.feature.name}
                  </button>
                ) : null}
              </dd>
            </div>
          )}

          <div className="flex items-baseline justify-between gap-3 py-2">
            <dt className="shrink-0 text-muted-foreground">Issues and bugs</dt>
            <dd className="min-w-0 text-right">
              {primaryBug ? (
                <button
                  type="button"
                  className="text-info hover:underline"
                  onClick={() => onOpenBug(primaryBug.id)}
                >
                  {shortId(map, primaryBug)} · {bugState(primaryBug, changes)}
                  {totalIssues > 1 ? ` (+${totalIssues - 1})` : ""}
                </button>
              ) : primaryExternal ? (
                primaryExternal.url ? (
                  <a
                    href={primaryExternal.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-info hover:underline"
                  >
                    {primaryExternal.key}
                    {externalIssues.length > 1 ? ` (+${externalIssues.length - 1})` : ""}
                  </a>
                ) : (
                  <span className="text-foreground-2">
                    {primaryExternal.key}
                    {externalIssues.length > 1 ? ` (+${externalIssues.length - 1})` : ""}
                  </span>
                )
              ) : (
                <span className="text-muted-foreground">No open bugs</span>
              )}
            </dd>
          </div>

          <div className="flex items-baseline justify-between gap-3 py-2">
            <dt className="shrink-0 text-muted-foreground">Last live check</dt>
            <dd className="min-w-0 text-right text-muted-foreground">
              {lastCheck ? (
                <span>
                  {lastCheck.review?.verdict ?? "Recorded"} · {date(lastCheck.at)}
                </span>
              ) : (
                "Not run"
              )}
            </dd>
          </div>

          {[
            [
              runtimeLabel ? "Runtime" : "Services",
              runtimeLabel ? [runtimeLabel, ...services].join(" · ") : services.join(", "),
            ] as const,
            ["Repositories", repositories.join(", ")] as const,
            ["Related projects", relatedProjects.join(", ")] as const,
          ].map(([label, words]) =>
            words === "" ? null : (
              <div key={label} className="flex items-baseline justify-between gap-3 py-2">
                <dt className="shrink-0 text-muted-foreground">{label}</dt>
                <dd title={words} className="min-w-0 truncate font-mono text-2xs text-foreground-2">
                  {words}
                </dd>
              </div>
            ),
          )}

          {map.catalogue && <CatalogueRow projectId={projectId} featureId={feature.id} />}

          {specs.length > 0 && (
            <div className="flex items-baseline justify-between gap-3 py-2">
              <dt className="shrink-0 text-muted-foreground">Spec</dt>
              <dd className="min-w-0 truncate text-right text-foreground-2">
                {specs[0]?.title}
                {specs.length > 1 ? ` (+${specs.length - 1})` : ""}
              </dd>
            </div>
          )}
        </dl>

        {(requires.length > 0 || work.downstreamFeatures.length > 0) && (
          <div className="grid gap-1.5 text-meta">
            {requires.length > 0 && (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-muted-foreground">Requires</span>
                {requires.map((f) => {
                  const hasWork = work.upstreamActive.some((u) => u.feature.id === f.id);
                  return (
                    <button
                      type="button"
                      key={f.id}
                      className="text-left text-info hover:underline"
                      onClick={() => onPeek(f.id)}
                    >
                      {f.name}
                      {hasWork ? " (active)" : ""}
                    </button>
                  );
                })}
              </div>
            )}
            {work.downstreamFeatures.length > 0 && (
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-muted-foreground">Used by</span>
                {work.downstreamFeatures.map((f) => (
                  <button
                    type="button"
                    key={f.id}
                    className="text-left text-info hover:underline"
                    onClick={() => onPeek(f.id)}
                  >
                    {f.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-2 border-t bg-muted/40 px-4 py-2.5">
        <span className="text-2xs text-muted-foreground">Double-click a feature to open it</span>
        <Button size="sm" onClick={() => onOpen(feature.id)}>
          Open feature
          <ArrowRightIcon className="size-3.5" />
        </Button>
      </div>
    </aside>
  );
}
