import { bugState, date, isOpen, shortId } from "@mend/domain/feature-map-model";
import {
  evidenceLines,
  featureHref,
  type FeatureMapSnapshot,
  type MapBug,
  type MapFeature,
  readingWords,
} from "@mend/domain/workbench";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";

import { useAsk } from "@/components/ask";
import { EvButton } from "@/components/button";
import { Attachment } from "@/components/feature-map/attachments";
import { Actions, Field, Options, Row } from "@/components/feature-map/controls";
import { Discovery, SourceFiles } from "@/components/feature-map/discovery";
import { Editor, type Destination, type Edit } from "@/components/feature-map/editor";
import { Evidence } from "@/components/feature-map/evidence";
import { Execution } from "@/components/feature-map/execution";
import { FeatureUpdate } from "@/components/feature-map/update";
import { MendMarkdown } from "@/components/markdown";
import { Panel, PanelRow } from "@/components/panel";
import { Screen, ScreenHeader, SectionLabel } from "@/components/screen";
import { BodyText, UiText } from "@/components/typography";
import { projectActivity, useFeatureMap, type ChangeProgress } from "@/data/feature-map";
import { useOrganizationMembers, useProjectSessions, useViewerId } from "@/data/live";

export default function FeatureMapScreen() {
  const { id, kind, item } = useLocalSearchParams<{ id: string; kind?: string; item?: string }>();
  const router = useRouter();
  const ask = useAsk();
  const project = useProjectSessions(id);
  const viewer = useViewerId();
  const members = useOrganizationMembers().data;
  const by = members?.find((m) => m.userId === viewer)?.name || "Project member";
  const actions = useFeatureMap(id);
  const { query } = actions;
  const [discovering, discover] = useState(false);
  const [editor, setEditor] = useState<{ request: Edit; base: FeatureMapSnapshot } | null>(null);
  const [search, find] = useState("");
  const [filter, show] = useState<"Features" | "Changes" | "Bugs" | "Archived">("Features");
  const detail = project.data;
  const snapshot = query.data;
  if (!detail || !snapshot)
    return (
      <Screen>
        {query.isError || project.isError ? (
          <>
            <BodyText tone="danger">
              Couldn’t load the feature map. {query.error?.message ?? project.error?.message}
            </BodyText>
            <EvButton
              label="Try again"
              onPress={() => {
                void query.refetch();
                void project.refetch();
              }}
            />
          </>
        ) : (
          <BodyText>Reading the feature map…</BodyText>
        )}
      </Screen>
    );
  const { map } = snapshot;
  const activity = projectActivity(detail, map, actions.inbox);
  const { all } = activity;
  const manager = detail.capabilities?.manage ? viewer : null;
  const go = (to: Destination) =>
    router.push({ pathname: "/features/[id]", params: { id, ...to } });
  const session = (sessionId: string) =>
    router.push({ pathname: "/session/[id]", params: { id: sessionId } });
  const edit = (request: Edit) => {
    if (manager && !actions.busy) {
      actions.reset();
      setEditor({ request, base: snapshot });
    }
  };
  if (discovering && manager)
    return (
      <Discovery
        detail={detail}
        viewer={manager}
        snapshot={snapshot}
        actions={actions}
        close={() => {
          actions.reset();
          discover(false);
        }}
        open={session}
      />
    );
  if (editor && manager)
    return (
      <Editor
        {...editor}
        actions={actions}
        detail={detail}
        by={by}
        close={(to) => {
          actions.reset();
          setEditor(null);
          if (to && (to.kind !== kind || to.item !== item)) go(to);
        }}
      />
    );
  const feature = map.features.find((f) => f.id === item);
  const current = all.find((p) => p.change.id === item);
  const bug = map.bugs.find((b) => b.id === item);
  const error = actions.error ?? query.error?.message ?? project.error?.message;
  const notice = error ? <BodyText tone="danger">{error}</BodyText> : null;
  const featureRow = (f: MapFeature) => {
    const changes = all.filter((p) => p.change.features.includes(f.id));
    const bugs = map.bugs.filter((b) => b.features.includes(f.id) && isOpen(b));
    return (
      <Row
        key={f.id}
        title={f.name}
        meta={[
          f.archived ? "Archived" : (changes[0]?.state ?? "No changes"),
          bugs.length ? bugs.length + " open " + (bugs.length === 1 ? "bug" : "bugs") : "",
          f.release,
        ]
          .filter(Boolean)
          .join(" · ")}
        open={() => go({ kind: "feature", item: f.id })}
      />
    );
  };
  const changeRow = (p: ChangeProgress) => (
    <Row
      key={p.change.id}
      title={shortId(map, p.change) + " · " + p.change.title}
      meta={p.state + " · " + date(p.updatedAt)}
      open={() => go({ kind: "change", item: p.change.id })}
    />
  );
  const bugRow = (b: MapBug) => (
    <Row
      key={b.id}
      title={shortId(map, b) + " · " + b.title}
      meta={bugState(b, all) + " · " + b.severity}
      open={() => go({ kind: "bug", item: b.id })}
    />
  );
  const related = (ids: readonly string[]) =>
    ids.length ? (
      <>
        <SectionLabel>Features</SectionLabel>
        <Panel>{map.features.filter((f) => ids.includes(f.id)).map(featureRow)}</Panel>
      </>
    ) : null;
  const evidence = { snapshot, detail, activity, actions, by: manager ? by : null };
  const create = (f?: MapFeature) =>
    manager ? (
      <Actions>
        {!f ? <EvButton label="New feature" onPress={() => edit({ kind: "feature" })} /> : null}
        <EvButton
          label="New change"
          variant={f ? "primary" : "outline"}
          onPress={() => edit({ kind: "plan", ...(f ? { feature: f } : {}) })}
        />
        <EvButton
          label="Report bug"
          variant="outline"
          onPress={() => edit({ kind: "bug", ...(f ? { feature: f } : {}) })}
        />
      </Actions>
    ) : null;
  if (kind === "bug" && bug) {
    const cause = all.find((p) => p.change.id === bug.cause);
    const fixes = all.filter((p) => bug.fixes.includes(p.change.id));
    return (
      <Screen>
        <ScreenHeader
          eyebrow={shortId(map, bug) + " · " + bugState(bug, all)}
          title={bug.title}
          meta={bug.severity + " severity"}
        />
        {notice}
        <BodyText>{bug.description}</BodyText>
        {bug.target ? <BodyText>Target · {bug.target}</BodyText> : null}
        {bug.reproduction ? (
          <>
            <SectionLabel>Steps to reproduce</SectionLabel>
            <BodyText>{bug.reproduction}</BodyText>
          </>
        ) : null}
        {bug.files?.map((file) => (
          <Attachment key={file.id} file={file} route={actions.route} />
        ))}
        {manager ? (
          <Actions>
            {isOpen(bug) ? (
              <EvButton label="Plan a fix" onPress={() => edit({ kind: "plan", bug })} />
            ) : null}
            <EvButton
              label="Edit bug"
              variant="outline"
              onPress={() => edit({ kind: "bug", bug })}
            />
            <EvButton
              label={isOpen(bug) ? "Resolve bug" : "Reopen bug"}
              variant="outline"
              onPress={() => edit({ kind: "resolve", bug })}
            />
          </Actions>
        ) : null}
        {related(bug.features)}
        {bug.session ? (
          <EvButton
            label="Open reported session"
            variant="outline"
            onPress={() => session(bug.session ?? "")}
          />
        ) : null}
        {cause ? (
          <>
            <SectionLabel>Caused by</SectionLabel>
            <Panel>{changeRow(cause)}</Panel>
          </>
        ) : null}
        {fixes.length ? (
          <>
            <SectionLabel>Fixes</SectionLabel>
            <Panel>{fixes.map(changeRow)}</Panel>
          </>
        ) : null}
        <SectionLabel>History</SectionLabel>
        <Panel>
          {bug.history.toReversed().map((h, i) => (
            <PanelRow key={i} first={i === 0} style={{ gap: 6 }}>
              <UiText weight="semibold">{h.state}</UiText>
              <UiText tone="muted">
                {date(h.at)} · {h.by}
              </UiText>
              {h.note ? <BodyText>{h.note}</BodyText> : null}
              {map.bugs.filter((b) => b.id === h.duplicate).map(bugRow)}
            </PanelRow>
          ))}
        </Panel>
      </Screen>
    );
  }
  if (kind === "change" && current) {
    const c = current.change;
    const bugs = map.bugs.filter((b) => b.fixes.includes(c.id));
    return (
      <Screen>
        <ScreenHeader eyebrow={shortId(map, c) + " · " + current.state} title={c.title} />
        {notice}
        <BodyText>{c.goal}</BodyText>
        {c.files?.map((file) => (
          <Attachment key={file.id} file={file} route={actions.route} />
        ))}
        <Execution {...evidence} p={current} viewer={manager} edit={edit} />
        {current.linked.length ? (
          <>
            <SectionLabel>Sessions</SectionLabel>
            <Panel>
              {current.linked.map((r) => (
                <Row
                  key={r.id}
                  title={r.title}
                  meta={r.status.word + " · " + r.worktree}
                  open={() => session(r.id)}
                />
              ))}
            </Panel>
          </>
        ) : null}
        {current.linked[0]?.changeId ? (
          <EvButton
            variant="outline"
            label="Review change"
            onPress={() =>
              router.push({
                pathname: "/review/[id]",
                params: { id: current.linked[0]?.changeId ?? "" },
              })
            }
          />
        ) : null}
        <Evidence {...evidence} key={c.checks?.at(-1)?.key ?? c.id} subject={c} />
        {related(c.features)}
        {bugs.length ? (
          <>
            <SectionLabel>Linked bugs</SectionLabel>
            <Panel>{bugs.map(bugRow)}</Panel>
          </>
        ) : null}
      </Screen>
    );
  }
  if (kind === "evidence" && feature)
    return (
      <Screen>
        <ScreenHeader eyebrow="Live checks" title={feature.name} />
        {notice}
        <Evidence {...evidence} subject={feature} />
      </Screen>
    );
  if (kind === "feature" && feature) {
    const changes = all.filter((p) => p.change.features.includes(feature.id));
    const bugs = map.bugs.filter((b) => b.features.includes(feature.id));
    const requires = map.features.filter((f) => feature.requires.includes(f.id));
    const dependents = map.features.filter((f) => f.requires.includes(feature.id));
    return (
      <Screen>
        <ScreenHeader
          eyebrow={
            feature.archived
              ? "Archived"
              : (map.areas.find((a) => a.id === feature.area)?.name ?? detail.project.name)
          }
          title={feature.name}
          meta={feature.release || detail.project.defaultBranch}
        />
        {notice}
        {feature.description ? (
          <MendMarkdown
            resolve={(href) =>
              featureHref(
                feature.relatedProjects?.length && !feature.evidence
                  ? null
                  : (detail.project.originUrl ?? null),
                detail.project.defaultBranch,
                href,
              )
            }
          >
            {feature.description}
          </MendMarkdown>
        ) : null}
        {feature.evidence ? (
          <>
            <SectionLabel>
              Code and verification · {readingWords(feature.evidence, feature.repositories)}
            </SectionLabel>
            <SourceFiles
              project={detail.project}
              at={feature.evidence}
              files={feature.evidence.files}
            />
            {evidenceLines(feature.evidence, false).map((line) => (
              <BodyText key={line}>{line}</BodyText>
            ))}
            <EvButton
              variant="outline"
              label="Open discovery session"
              onPress={() => {
                if (feature.evidence) session(feature.evidence.session);
              }}
            />
          </>
        ) : null}
        {!feature.archived ? create(feature) : null}
        {viewer ? <FeatureUpdate {...evidence} feature={feature} viewer={viewer} go={go} /> : null}
        <SectionLabel>Changes</SectionLabel>
        {changes.length ? (
          <Panel>{changes.map(changeRow)}</Panel>
        ) : (
          <BodyText tone="muted">No changes yet.</BodyText>
        )}
        <SectionLabel>Bugs</SectionLabel>
        {bugs.length ? (
          <Panel>{bugs.map(bugRow)}</Panel>
        ) : (
          <BodyText tone="muted">No bugs reported.</BodyText>
        )}
        <Evidence {...evidence} key={feature.checks?.at(-1)?.key ?? feature.id} subject={feature} />
        {requires.length ? (
          <>
            <SectionLabel>Requires</SectionLabel>
            <Panel>{requires.map(featureRow)}</Panel>
          </>
        ) : null}
        {dependents.length ? (
          <>
            <SectionLabel>Required by</SectionLabel>
            <Panel>{dependents.map(featureRow)}</Panel>
          </>
        ) : null}
        {manager ? (
          <Actions>
            {!feature.archived ? (
              <EvButton
                variant="outline"
                label="Edit feature"
                onPress={() => edit({ kind: "feature", feature })}
              />
            ) : null}
            <EvButton
              variant="ghost"
              label={feature.archived ? "Restore feature" : "Archive feature"}
              disabled={actions.busy}
              onPress={() =>
                ask(feature.archived ? "Restore feature?" : "Archive feature?", feature.name, [
                  { text: "Cancel", style: "cancel" },
                  {
                    text: feature.archived ? "Restore" : "Archive",
                    onPress: () =>
                      actions.run(async () => {
                        await actions.save(snapshot, {
                          ...map,
                          features: map.features.map((f) =>
                            f.id === feature.id
                              ? { ...f, archived: !f.archived, updatedAt: Date.now() }
                              : f,
                          ),
                        });
                      }),
                  },
                ])
              }
            />
          </Actions>
        ) : null}
      </Screen>
    );
  }
  if (kind)
    return (
      <Screen>
        <BodyText>This record is no longer available.</BodyText>
        <EvButton
          label="Back to map"
          onPress={() => router.replace({ pathname: "/features/[id]", params: { id } })}
        />
      </Screen>
    );
  const matches = (s: string) => s.toLowerCase().includes(search.trim().toLowerCase());
  const features = map.features.filter(
    (f) =>
      !!f.archived === (filter === "Archived") &&
      matches(
        f.name + " " + f.description + " " + (map.areas.find((a) => a.id === f.area)?.name ?? ""),
      ),
  );
  const changes = all.filter((p) =>
    matches(shortId(map, p.change) + " " + p.change.title + " " + p.change.goal),
  );
  const bugs = map.bugs
    .filter((b) => matches(shortId(map, b) + " " + b.title + " " + b.description))
    .toSorted((a, b) => Number(isOpen(b)) - Number(isOpen(a)));
  return (
    <Screen>
      <ScreenHeader eyebrow="Feature map" title={detail.project.name} />
      {notice}
      {manager ? (
        <EvButton
          variant="outline"
          label={
            map.discovery
              ? "Review discovery"
              : map.features.length
                ? "Refresh features"
                : "Discover features"
          }
          onPress={() => {
            actions.reset();
            discover(true);
          }}
        />
      ) : null}
      {create()}
      <Field label="Search the map" value={search} change={find} />
      <Options
        label="Show"
        values={["Features", "Changes", "Bugs", "Archived"] as const}
        value={filter}
        change={show}
      />
      {filter === "Changes" ? (
        changes.length ? (
          <Panel>{changes.map(changeRow)}</Panel>
        ) : (
          <BodyText>No changes found.</BodyText>
        )
      ) : filter === "Bugs" ? (
        bugs.length ? (
          <Panel>{bugs.map(bugRow)}</Panel>
        ) : (
          <BodyText>No bugs found.</BodyText>
        )
      ) : features.length ? (
        [...map.areas, { id: null, name: "Other features" }].map((a) => {
          const group = features.filter((f) => f.area === a.id);
          return group.length ? (
            <Panel key={a.id ?? "none"}>
              <PanelRow first>
                <UiText weight="semibold">
                  {a.id === null && !map.areas.length ? "Features" : a.name}
                </UiText>
              </PanelRow>
              {group.map(featureRow)}
            </Panel>
          ) : null;
        })
      ) : (
        <BodyText tone="muted">
          {!map.features.length ? "No features yet." : "No matching features."}
        </BodyText>
      )}
    </Screen>
  );
}
