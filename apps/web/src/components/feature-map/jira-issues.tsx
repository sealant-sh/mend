import type { ProjectId } from "@mend/domain";
import type { FeatureMap, JiraIssue } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Spinner } from "@mend/ui/components/ui/spinner";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";

import { shortId, type Progress } from "./model.ts";

/**
 * Overlay showing live Jira issues for the project's mapped Jira project/space (and optional
 * epic), with actions to attach any issue to a feature or start a change pre-filled from the ticket.
 */
export function JiraIssuesDialog({
  open,
  projectId,
  map,
  changes,
  editable,
  busy,
  error,
  onClose,
  onAttachFeature,
  onStartChange,
  onOpenFeature,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly projectId: ProjectId;
  readonly map: FeatureMap;
  readonly changes: readonly Progress[];
  readonly editable: boolean;
  readonly busy: boolean;
  readonly error: string;
  readonly onClose: () => void;
  readonly onAttachFeature: (featureId: string, issue: JiraIssue) => void;
  readonly onStartChange: (issue: JiraIssue, linkedFeatureIds: readonly string[]) => void;
  readonly onOpenFeature: (featureId: string) => void;
  readonly onOpenChange: (changeId: string, featureId?: string) => void;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState("");
  const [includeCompleted, setIncludeCompleted] = useState(false);

  const issuesQuery = useQuery({
    ...trpc.jira.projectIssues.queryOptions({
      projectId,
      includeCompleted,
    }),
    enabled: open,
    staleTime: 30_000,
  });

  const activeFeatures = map.features
    .filter((feature) => !feature.archived)
    .toSorted((a, b) => a.name.localeCompare(b.name));

  const linkedFeaturesByKey = new Map<string, { id: string; name: string }[]>();
  for (const feature of activeFeatures) {
    for (const ref of feature.externalIssues ?? []) {
      if (ref.source !== "jira") continue;
      const key = ref.key.toUpperCase();
      const list = linkedFeaturesByKey.get(key) ?? [];
      list.push({ id: feature.id, name: feature.name });
      linkedFeaturesByKey.set(key, list);
    }
  }

  const linkedChangesByKey = new Map<string, Progress[]>();
  for (const item of changes) {
    for (const ref of item.change.externalIssues ?? []) {
      if (ref.source !== "jira") continue;
      const key = ref.key.toUpperCase();
      const list = linkedChangesByKey.get(key) ?? [];
      list.push(item);
      linkedChangesByKey.set(key, list);
    }
  }

  const mapping = issuesQuery.status === "success" ? issuesQuery.data.mapping : null;
  const allIssues = issuesQuery.status === "success" ? issuesQuery.data.issues : [];
  const needle = search.trim().toLowerCase();
  const visibleIssues =
    needle === ""
      ? allIssues
      : allIssues.filter(
          (item) =>
            item.key.toLowerCase().includes(needle) ||
            item.title.toLowerCase().includes(needle) ||
            (item.issueType?.toLowerCase().includes(needle) ?? false) ||
            (item.assigneeName?.toLowerCase().includes(needle) ?? false) ||
            (item.statusName?.toLowerCase().includes(needle) ?? false) ||
            (item.epicKey?.toLowerCase().includes(needle) ?? false) ||
            (item.epicSummary?.toLowerCase().includes(needle) ?? false) ||
            item.labels.some((label) => label.toLowerCase().includes(needle)) ||
            item.components.some((component) => component.toLowerCase().includes(needle)),
        );

  const scopeLabel = mapping
    ? mapping.jiraEpicKey
      ? `${mapping.jiraProjectName} (${mapping.jiraProjectKey}) · ${mapping.jiraEpicKey}${mapping.jiraEpicSummary ? ` ${mapping.jiraEpicSummary}` : ""}`
      : `${mapping.jiraProjectName} (${mapping.jiraProjectKey})`
    : null;

  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      size="lg"
      title="Jira issues"
      description={
        scopeLabel ? (
          <>
            Live issues from {scopeLabel}.{" "}
            <Link
              to="/projects/$projectId/settings/general"
              params={{ projectId }}
              className="underline underline-offset-2"
            >
              Change project
            </Link>
          </>
        ) : (
          "Live issues from your connected Jira project."
        )
      }
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span className="text-meta text-muted-foreground">
            {issuesQuery.status === "success"
              ? `${visibleIssues.length} of ${allIssues.length} issues`
              : ""}
          </span>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      <div className="grid gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="Filter Jira issues"
            placeholder="Filter by key, title, epic, assignee, or label…"
            className="min-w-48 flex-1"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <label className="flex items-center gap-2 text-meta text-muted-foreground">
            <input
              type="checkbox"
              checked={includeCompleted}
              onChange={(event) => setIncludeCompleted(event.target.checked)}
            />
            Include done
          </label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={issuesQuery.isFetching}
            onClick={() => void issuesQuery.refetch()}
          >
            <RefreshCwIcon className="size-3.5" aria-hidden />
            Refresh
          </Button>
        </div>

        {error ? (
          <p role="alert" className="text-row text-destructive">
            {error}
          </p>
        ) : null}

        {issuesQuery.isPending ? (
          <div role="status" className="flex items-center gap-2 py-8 text-muted-foreground">
            <Spinner aria-hidden />
            <span>Loading Jira issues…</span>
          </div>
        ) : issuesQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t py-6">
            <p role="alert" className="text-row text-destructive">
              {failureWords(issuesQuery.error, "Mend couldn't load Jira issues.")}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void issuesQuery.refetch()}
            >
              Try again
            </Button>
          </div>
        ) : !issuesQuery.data.connected ? (
          <p className="border-t py-6 text-muted-foreground">
            Jira isn't connected for this organization yet.
          </p>
        ) : !mapping ? (
          <p className="border-t py-6 text-muted-foreground">
            No Jira project is linked to this project yet. Pick one in{" "}
            <Link
              to="/projects/$projectId/settings/general"
              params={{ projectId }}
              className="underline underline-offset-2"
            >
              Project settings → General
            </Link>
            .
          </p>
        ) : visibleIssues.length === 0 ? (
          <p className="border-t py-6 text-muted-foreground">
            {allIssues.length === 0
              ? "No matching Jira issues in this project."
              : "No issues match your filter."}
          </p>
        ) : (
          <div className="max-h-[58dvh] overflow-y-auto border-t">
            {visibleIssues.map((item) => {
              const key = item.key.toUpperCase();
              const linkedFeatures = linkedFeaturesByKey.get(key) ?? [];
              const linkedChanges = linkedChangesByKey.get(key) ?? [];
              const linkedFeatureIds = linkedFeatures.map((f) => f.id);
              const attachableFeatures = activeFeatures.filter(
                (f) => !linkedFeatureIds.includes(f.id),
              );
              const meta = [
                item.issueType,
                item.statusName,
                item.priorityName,
                item.epicKey
                  ? item.epicSummary
                    ? `${item.epicKey} ${item.epicSummary}`
                    : item.epicKey
                  : null,
                item.assigneeName,
                ...item.components.slice(0, 2),
                ...item.labels.slice(0, 3),
              ].filter((part): part is string => Boolean(part));

              return (
                <div
                  key={item.id}
                  className="flex flex-wrap items-start justify-between gap-3 border-b py-3 last:border-b-0"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <a
                        href={item.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-mono text-meta font-medium text-foreground hover:underline"
                      >
                        {item.key}
                        <ExternalLinkIcon className="size-3 text-muted-foreground" aria-hidden />
                      </a>
                      <span className="break-words font-medium text-foreground">{item.title}</span>
                    </div>
                    {meta.length > 0 ? (
                      <p className="mt-1 text-meta text-muted-foreground">{meta.join(" · ")}</p>
                    ) : null}
                    {linkedFeatures.length > 0 || linkedChanges.length > 0 ? (
                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-meta">
                        {linkedFeatures.map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            className="rounded border px-1.5 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                            onClick={() => {
                              onClose();
                              onOpenFeature(f.id);
                            }}
                          >
                            {f.name}
                          </button>
                        ))}
                        {linkedChanges.map((p) => (
                          <button
                            key={p.change.id}
                            type="button"
                            className="rounded border px-1.5 py-0.5 font-mono text-muted-foreground hover:bg-muted hover:text-foreground"
                            onClick={() => {
                              onClose();
                              onOpenChange(p.change.id, p.change.features[0]);
                            }}
                          >
                            {shortId(map, p.change)} · {p.state}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  {editable ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {attachableFeatures.length > 0 ? (
                        <NativeSelect
                          aria-label={`Attach ${item.key} to a feature`}
                          className="max-w-44"
                          value=""
                          disabled={busy}
                          onChange={(event) => {
                            const targetId = event.target.value;
                            if (targetId) onAttachFeature(targetId, item);
                          }}
                        >
                          <NativeSelectOption value="">Attach to feature…</NativeSelectOption>
                          {attachableFeatures.map((f) => (
                            <NativeSelectOption key={f.id} value={f.id}>
                              {f.name}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      ) : null}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => {
                          onClose();
                          onStartChange(item, linkedFeatureIds);
                        }}
                      >
                        Start change…
                      </Button>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Overlay>
  );
}
