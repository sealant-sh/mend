import type { FeatureMap, MapBug } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect } from "@mend/ui/components/ui/native-select";
import { Link } from "@tanstack/react-router";
import { BugIcon, ChevronRightIcon, GitBranchIcon } from "lucide-react";
import { useState } from "react";

import { Overlay } from "#/components/projects/overlay";
import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { sessionLink } from "#/lib/session-sheet";

import { Attachments } from "./attachments.tsx";
import type { Destination, FormRequest } from "./editor.tsx";
import { SessionLine } from "./evidence.tsx";
import {
  bugDate,
  bugState,
  changePullRequests,
  date,
  isOpen,
  pullRequestName,
  shortId,
  type Progress,
} from "./model.ts";

export function RecordLine({
  title,
  subtitle,
  kind,
  state,
  open,
  at,
}: {
  title: string;
  subtitle?: string | undefined;
  kind: "bug" | "change";
  state: string;
  open: () => void;
  at?: number;
}) {
  const Icon = kind === "bug" ? BugIcon : GitBranchIcon;
  return (
    <button
      type="button"
      className="flex min-h-11 w-full items-center gap-3 border-t py-2 text-left hover:bg-muted"
      onClick={open}
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="grid min-w-0 flex-1">
        <span className="break-words font-medium">{title}</span>
        {subtitle && <span className="truncate text-meta text-muted-foreground">{subtitle}</span>}
        {at && <span className="text-meta text-muted-foreground">{date(at)}</span>}
      </span>
      <span className="w-28 shrink-0 text-right text-meta text-muted-foreground">{state}</span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

interface Flow {
  map: FeatureMap;
  all: readonly Progress[];
  go: (d: Destination) => void;
  edit: (r: FormRequest) => void;
  editable: boolean;
}
export function Activity({
  map,
  all,
  go,
  edit,
  editable,
  rows,
  detail,
  scope,
}: { rows: readonly ProjectSessionRow[]; detail: ProjectDetailDto; scope: string } & Flow) {
  const [query, search] = useState("");
  const [kind, pick] = useState("");
  const [state, filter] = useState("");
  const [feature, select] = useState(scope);
  const matches = (s: string) => s.toLowerCase().includes(query.toLowerCase());
  const records = [
    ...map.bugs.map((b) => ({
      at: bugDate(b),
      record: b,
      kind: "bug" as const,
      state: bugState(b, all) ?? "",
      detail: b.description,
    })),
    ...all.map((p) => ({
      at: p.updatedAt,
      record: p.change,
      kind: "change" as const,
      state: p.state,
      detail: [
        p.change.goal,
        ...p.linked.flatMap((r) => [
          r.title,
          ...changePullRequests(detail, r.worktreeId).map(pullRequestName),
        ]),
      ].join(" "),
    })),
  ].toSorted((a, b) => b.at - a.at);
  const shown = records.filter(
    (r) =>
      (!kind || r.kind === kind) &&
      (!state || r.state === state) &&
      (!feature ||
        (feature === "none" ? !r.record.features.length : r.record.features.includes(feature))) &&
      matches(shortId(map, r.record) + " " + r.record.title + " " + r.detail),
  );
  const unlinked =
    (feature && feature !== "none") || kind || state
      ? []
      : rows.filter(
          (r) =>
            !map.changes.some((c) => c.worktree === r.worktreeId) &&
            matches(r.worktree + " " + r.title),
        );
  return (
    <div className="grid min-w-0 gap-4">
      <h2 className="text-title font-semibold">{scope ? "History" : "Project activity"}</h2>
      <div className="flex flex-wrap gap-2">
        <Input
          type="search"
          className="min-w-36 flex-1"
          placeholder="Search reports, changes, sessions or PRs"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <NativeSelect aria-label="Type" value={kind} onChange={(e) => pick(e.target.value)}>
          <option value="">All types</option>
          <option value="bug">Bugs</option>
          <option value="change">Changes</option>
        </NativeSelect>
        <NativeSelect aria-label="State" value={state} onChange={(e) => filter(e.target.value)}>
          <option value="">All states</option>
          {[...new Set(records.map((r) => r.state))].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </NativeSelect>
        <NativeSelect
          className="max-w-full"
          aria-label="Feature"
          value={feature}
          onChange={(e) => select(e.target.value)}
        >
          <option value="">All features</option>
          <option value="none">No feature</option>
          {map.features.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div>
        {shown.map((r) => (
          <RecordLine
            key={r.record.id}
            kind={r.kind}
            state={r.state}
            at={r.at}
            title={shortId(map, r.record) + " · " + r.record.title}
            open={() =>
              go(r.kind === "bug" ? { bug: r.record.id } : { change: r.record.id, full: true })
            }
          />
        ))}
        {!shown.length && !unlinked.length && <p>No matching activity.</p>}
      </div>
      {!!unlinked.length && (
        <section>
          <h3 className="mb-2 font-semibold">Sessions outside the map</h3>
          {unlinked.map((r) => (
            <div key={r.id} className="grid items-center gap-2 lg:grid-cols-[1fr_auto]">
              <SessionLine row={r} />
              {editable && (
                <Button
                  variant="outline"
                  onClick={() => edit({ mode: "Link worktree", worktree: r.worktreeId })}
                >
                  Link worktree
                </Button>
              )}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

export function Report({
  project,
  map,
  all,
  go,
  edit,
  editable,
  bug,
  reopen,
  unlink,
}: { unlink: (change: string) => void; project: string; bug: MapBug; reopen: () => void } & Flow) {
  const [removing, remove] = useState("");
  const selected = map.changes.find((c) => c.id === removing && bug.fixes.includes(c.id));
  const cause = map.changes.find((c) => c.id === bug.cause);
  return (
    <article className="mx-auto grid max-w-3xl gap-5">
      <header>
        <p className="mb-2 text-muted-foreground">
          {shortId(map, bug)} · {bugState(bug, all)} · {bug.severity} priority
        </p>
        <h2 className="text-title font-semibold">{bug.title}</h2>
        <div className="flex flex-wrap gap-2">
          {map.features
            .filter((f) => bug.features.includes(f.id))
            .map((f) => (
              <Button variant="link" key={f.id} onClick={() => go({ feature: f.id })}>
                {f.name}
              </Button>
            ))}
        </div>
      </header>
      <p className="whitespace-pre-wrap">{bug.description}</p>
      <Attachments files={bug.files} project={project} />
      {bug.session && (
        <Link className="text-primary" target="_blank" {...sessionLink(bug.session)}>
          Open reported session
        </Link>
      )}
      {bug.target && <p>Affects {bug.target}</p>}
      {bug.reproduction && (
        <section>
          <h3 className="font-semibold">Reproduction</h3>
          <p className="whitespace-pre-wrap">{bug.reproduction}</p>
        </section>
      )}
      {cause && (
        <section>
          Suspected cause{" "}
          <Button variant="link" onClick={() => go({ change: cause.id, full: true })}>
            {cause.title}
          </Button>
        </section>
      )}
      <section>
        <h3 className="mb-2 font-semibold">Fix attempts</h3>
        {all
          .filter((p) => bug.fixes.includes(p.change.id))
          .map((p) => (
            <div className="flex items-center gap-2" key={p.change.id}>
              <RecordLine
                kind="change"
                title={p.change.title}
                state={p.state}
                open={() => go({ change: p.change.id, full: true })}
              />
              {editable && (
                <Button
                  variant="ghost"
                  aria-label={"Unlink " + p.change.title}
                  onClick={() => remove(p.change.id)}
                >
                  Unlink
                </Button>
              )}
            </div>
          ))}
        {selected && (
          <Overlay
            open
            showCloseButton={false}
            title="Unlink"
            size="sm"
            onOpenChange={() => remove("")}
            footer={
              <>
                <Button variant="outline" onClick={() => remove("")}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    unlink(selected.id);
                    remove("");
                  }}
                >
                  Remove link
                </Button>
              </>
            }
          >
            Unlink “{selected.title}” from “{bug.title}”? Both records and their history will
            remain.
          </Overlay>
        )}
        {editable && (
          <div className="flex flex-wrap gap-2 py-3">
            <Button variant="outline" onClick={() => edit({ mode: "Edit bug", bug: bug.id })}>
              Edit bug
            </Button>
            {isOpen(bug) ? (
              <>
                <Button onClick={() => edit({ mode: "New change", bug: bug.id })}>Fix bug</Button>
                <Button
                  variant="outline"
                  onClick={() => edit({ mode: "Link existing change", bug: bug.id })}
                >
                  Link existing change
                </Button>
                <Button
                  variant="outline"
                  onClick={() => edit({ mode: "Resolve bug", bug: bug.id })}
                >
                  Resolve bug
                </Button>
              </>
            ) : (
              <Button onClick={reopen}>Reopen</Button>
            )}
          </div>
        )}
      </section>
      <section>
        <h3 className="mb-2 font-semibold">History</h3>
        {bug.history.map((event) => (
          <div className="border-t py-3" key={event.at}>
            {event.state} · {event.by} · {date(event.at)}
            {event.duplicate && (
              <Button variant="link" onClick={() => go({ bug: event.duplicate ?? "" })}>
                Original report
              </Button>
            )}
            <p className="whitespace-pre-wrap">{event.note}</p>
          </div>
        ))}
      </section>
    </article>
  );
}
