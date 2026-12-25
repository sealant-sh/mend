import { changeLinks, createsCycle, isOpen, shortId } from "@mend/domain/feature-map-model";
import {
  FEATURE_MAP_HARNESSES,
  isUnstartedPlan,
  type FeatureMap,
  type FeatureMapSnapshot,
  type MapBug,
  type MapChange,
  type MapFeature,
  type MapFile,
  type MapStep,
  type MapAssignment,
} from "@mend/domain/workbench";
import { useState } from "react";
import { View } from "react-native";

import { EvButton } from "@/components/button";
import { Actions, Choice, Field, Links, Options } from "@/components/feature-map/controls";
import { Panel, PanelRow } from "@/components/panel";
import { Screen, ScreenHeader, SectionLabel } from "@/components/screen";
import { BodyText, UiText } from "@/components/typography";
import { AGENT_NAMES, type MapActions } from "@/data/feature-map";
import { chooseFromLibrary, prepareImage } from "@/data/image-attach";
import { useHarnessModels, type ProjectDetailDto } from "@/data/live";
import { uuidV4 } from "@/data/random";

export type Edit =
  | { kind: "feature"; feature?: MapFeature }
  | { kind: "plan"; plan?: MapChange; feature?: MapFeature; bug?: MapBug }
  | { kind: "bug"; bug?: MapBug; feature?: MapFeature }
  | { kind: "resolve"; bug: MapBug }
  | { kind: "links"; plan: MapChange };

export type Destination = { kind: "feature" | "change" | "bug" | "evidence"; item: string };

const assignment = (name: string): MapAssignment => ({
  id: uuidV4(),
  name,
  harness: "codex",
  model: "",
  prompt: "",
});
const step = (name: string): MapStep => ({ id: uuidV4(), name, sessions: [assignment(name)] });
const presets = ["Single session", "Build", "Quick fix"] as const;
const workflow = (preset: MapFeature["preset"]) =>
  (preset === "Build"
    ? ["Alignment", "Implementation", "Review"]
    : preset === "Quick fix"
      ? ["Reproduce", "Fix", "Verify"]
      : ["Session"]
  ).map(step);

function Steps({
  steps,
  change,
}: {
  steps: readonly MapStep[];
  change: (steps: readonly MapStep[]) => void;
}) {
  const models = useHarnessModels();
  return (
    <>
      <SectionLabel>Workflow</SectionLabel>
      <Actions>
        {presets.map((p) => (
          <EvButton key={p} variant="outline" label={p} onPress={() => change(workflow(p))} />
        ))}
      </Actions>
      {steps.map((s, i) => {
        const patch = (update: Partial<MapStep>) =>
          change(steps.map((v) => (v.id === s.id ? { ...v, ...update } : v)));
        return (
          <Panel key={s.id}>
            <PanelRow first style={{ gap: 12 }}>
              <Field label={"Step " + (i + 1)} value={s.name} change={(name) => patch({ name })} />
              <Options
                label="Continue after"
                values={["Accept result", "Automatically", "Live check"] as const}
                value={
                  s.gate === "automatic"
                    ? "Automatically"
                    : s.gate === "check"
                      ? "Live check"
                      : "Accept result"
                }
                change={(v) =>
                  patch({
                    gate:
                      v === "Automatically" ? "automatic" : v === "Live check" ? "check" : "manual",
                  })
                }
              />
              {s.sessions.map((a, j) => {
                const edit = (update: Partial<MapAssignment>) =>
                  patch({
                    sessions: s.sessions.map((v) => (v.id === a.id ? { ...v, ...update } : v)),
                  });
                const choices = models.data?.find((m) => m.harness === a.harness)?.models ?? [];
                return (
                  <View key={a.id} style={{ gap: 8 }}>
                    <Field
                      label={"Session " + (j + 1)}
                      value={a.name}
                      change={(name) => edit({ name })}
                    />
                    <Options
                      label="Agent"
                      values={FEATURE_MAP_HARNESSES}
                      value={a.harness}
                      change={(harness) => edit({ harness, model: "" })}
                      labelOf={(harness) => AGENT_NAMES[harness]}
                    />
                    <Field
                      label="Model (optional)"
                      value={a.model}
                      change={(model) => edit({ model })}
                    />
                    {choices.length ? (
                      <ModelChoices choices={choices} choose={(model) => edit({ model })} />
                    ) : null}
                    <Field
                      label="Instructions (optional)"
                      value={a.prompt}
                      multiline
                      limit={24000}
                      change={(prompt) => edit({ prompt })}
                    />
                    {s.sessions.length > 1 ? (
                      <EvButton
                        variant="ghost"
                        label="Remove session"
                        onPress={() => patch({ sessions: s.sessions.filter((v) => v.id !== a.id) })}
                      />
                    ) : null}
                  </View>
                );
              })}
              <Actions>
                {s.sessions.length < 12 ? (
                  <EvButton
                    label="Add session"
                    variant="outline"
                    onPress={() => patch({ sessions: [...s.sessions, assignment("Support")] })}
                  />
                ) : null}
                {steps.length > 1 ? (
                  <EvButton
                    label="Remove step"
                    variant="ghost"
                    onPress={() => change(steps.filter((v) => v.id !== s.id))}
                  />
                ) : null}
              </Actions>
            </PanelRow>
          </Panel>
        );
      })}
      <EvButton
        variant="outline"
        label="Add step"
        onPress={() => change([...steps, step("Step " + (steps.length + 1))])}
      />
    </>
  );
}

function ModelChoices({
  choices,
  choose,
}: {
  choices: readonly { id: string }[];
  choose: (model: string) => void;
}) {
  const [open, set] = useState(false);
  return (
    <>
      <EvButton
        label={open ? "Hide models" : "Choose model"}
        variant="ghost"
        onPress={() => set(!open)}
      />
      {open ? (
        <Actions>
          {choices.map((m) => (
            <EvButton
              key={m.id}
              label={m.id}
              variant="outline"
              onPress={() => {
                choose(m.id);
                set(false);
              }}
            />
          ))}
        </Actions>
      ) : null}
    </>
  );
}

function put<T extends { id: string }>(items: readonly T[], item: T) {
  return items.some((i) => i.id === item.id)
    ? items.map((i) => (i.id === item.id ? item : i))
    : [...items, item];
}

export function Editor({
  request,
  base,
  actions,
  by,
  detail,
  close,
}: {
  request: Edit;
  base: FeatureMapSnapshot;
  actions: MapActions;
  by: string;
  detail: ProjectDetailDto;
  close: (to?: Destination) => void;
}) {
  const { map } = base;
  const feature = "feature" in request ? request.feature : undefined;
  const plan = "plan" in request ? request.plan : undefined;
  const bug = "bug" in request ? request.bug : undefined;
  const kind = request.kind;
  const editing = kind === "feature" ? feature : kind === "bug" ? bug : plan;
  const [id] = useState(() => editing?.id ?? uuidV4());
  const [title, name] = useState(
    feature && kind === "feature"
      ? feature.name
      : (plan?.title ?? (bug && kind === "plan" ? "Fix " + bug.title : (bug?.title ?? ""))),
  );
  const [body, describe] = useState(
    kind === "feature"
      ? (feature?.description ?? "")
      : kind === "resolve"
        ? ""
        : (plan?.goal ??
          (bug && kind === "plan"
            ? [bug.description, bug.target, bug.reproduction].filter(Boolean).join("\n")
            : (bug?.description ?? ""))),
  );
  const [files, attach] = useState<readonly MapFile[]>(plan?.files ?? bug?.files ?? []);
  async function addImage() {
    const [image] = await chooseFromLibrary(1, files.length + 1);
    if (!image) return;
    const data = await prepareImage(image.uri);
    attach([
      ...files,
      {
        id: uuidV4(),
        name: image.name.trim().slice(0, 240).trim() || "Screenshot",
        type: "image/jpeg",
        data,
      },
    ]);
  }
  const [area, move] = useState(map.areas.find((a) => a.id === feature?.area)?.name ?? "");
  const [release, setRelease] = useState(feature?.release ?? "");
  const [preset, setPreset] = useState(feature?.preset ?? "Single session");
  const [features, link] = useState<readonly string[]>(
    kind === "feature"
      ? (feature?.requires ?? [])
      : (plan?.features ?? bug?.features ?? (feature ? [feature.id] : [])),
  );
  const [fixes, fix] = useState<readonly string[]>(
    plan ? map.bugs.filter((b) => b.fixes.includes(plan.id)).map((b) => b.id) : bug ? [bug.id] : [],
  );
  const [steps, setSteps] = useState<readonly MapStep[]>(
    () =>
      plan?.steps ??
      feature?.workflow?.map((s) => ({
        ...s,
        id: uuidV4(),
        sessions: s.sessions.map((a) => ({ ...a, id: uuidV4(), prompt: "" })),
      })) ??
      workflow(preset),
  );
  const [waitFor, queue] = useState(plan?.waitFor ?? null);
  const [expiry, expire] = useState(String(plan?.expiryHours ?? 0));
  const [model, setModel] = useState(plan?.model ?? "");
  const [remember, setRemember] = useState(false);
  const [tree, setTree] = useState<string | null>(null);
  const [severity, setSeverity] = useState(bug?.severity ?? "Normal");
  const [target, setTarget] = useState(bug?.target ?? "");
  const [reproduction, reproduce] = useState(bug?.reproduction ?? "");
  const [cause, setCause] = useState(bug?.cause ?? null);
  const [session, setSession] = useState(bug?.session ?? null);
  const [automatic, setAutomatic] = useState(bug?.autoClose ?? false);
  const [resolution, resolve] = useState<MapBug["history"][number]["state"]>(
    bug && !isOpen(bug) ? "Reopened" : "Fixed",
  );
  const [duplicate, mark] = useState<string | null>(null);
  const changes = map.changes
    .filter((c) => c.id !== id)
    .map((c) => ({ id: c.id, name: shortId(map, c) + " · " + c.title }));
  const bugs = map.bugs
    .filter((b) => b.id !== id)
    .map((b) => ({ id: b.id, name: shortId(map, b) + " · " + b.title }));
  const heading =
    kind === "resolve"
      ? resolution === "Reopened"
        ? "Reopen bug"
        : "Resolve bug"
      : kind === "links"
        ? "Edit change links"
        : kind === "plan"
          ? plan
            ? "Edit plan"
            : "New change"
          : kind === "bug"
            ? bug
              ? "Edit bug"
              : "Report bug"
            : feature
              ? "Edit feature"
              : "New feature";
  const submit = () =>
    actions.run(async () => {
      const save = async (next: FeatureMap, to: Destination) => {
        await actions.save(base, next, true);
        close(to);
      };
      const at = Date.now();
      if (kind === "resolve") {
        if (!body.trim() || (resolution === "Duplicate" && !duplicate))
          throw new Error("Add a note and choose the original for a duplicate.");
        const report = request.bug;
        return save(
          {
            ...map,
            bugs: put(map.bugs, {
              ...report,
              history: [
                ...report.history,
                {
                  state: resolution,
                  at,
                  by,
                  note: body.trim(),
                  duplicate: resolution === "Duplicate" ? duplicate : null,
                },
              ],
            }),
          },
          { kind: "bug", item: report.id },
        );
      }
      if (kind === "links")
        return save(changeLinks(map, id, features, fixes), { kind: "change", item: id });
      if (kind === "feature") {
        if (!title.trim()) throw new Error("Name the feature.");
        const areaName = area.trim();
        const group = map.areas.find((a) => a.name.toLowerCase() === areaName.toLowerCase()) ?? {
          id: uuidV4(),
          name: areaName,
        };
        const updated: MapFeature = {
          source: null,
          ...feature,
          id,
          name: title.trim(),
          description: body,
          release: release.trim(),
          preset,
          area: areaName ? group.id : null,
          requires: features,
          updatedAt: at,
          ...(preset !== feature?.preset ? { workflow: null } : {}),
        };
        return save(
          {
            ...map,
            areas: areaName ? put(map.areas, group) : map.areas,
            features: put(map.features, updated),
          },
          { kind: "feature", item: id },
        );
      }
      const label = title.trim() || body.trim().split("\n")[0]?.slice(0, 240).trim() || "";
      if (!body.trim())
        throw new Error(kind === "bug" ? "Describe the problem." : "Describe the goal.");
      if (kind === "bug") {
        if (automatic && (!target.trim() || !reproduction.trim()))
          throw new Error("Add a target and reproduction steps for automatic resolution.");
        const updated: MapBug = {
          fixes: [],
          history: [{ state: "Reported", at, by, note: "", duplicate: null }],
          ...bug,
          files,
          id,
          title: label,
          description: body.trim(),
          severity,
          features,
          target,
          reproduction,
          cause,
          session,
          autoClose: automatic,
          editedAt: at,
        };
        return save({ ...map, bugs: put(map.bugs, updated) }, { kind: "bug", item: id });
      }
      if (plan && !isUnstartedPlan(plan)) throw new Error("This change has started.");
      if (!Number.isSafeInteger(Number(expiry)) || Number(expiry) < 0)
        throw new Error("Set expiry in whole hours.");
      const updated: MapChange = {
        attempts: [],
        ...plan,
        files,
        id,
        title: label,
        goal: body.trim(),
        features,
        steps: tree ? [] : steps,
        worktree: tree,
        model: model.trim(),
        waitFor: tree ? null : waitFor,
        expiryHours: Number(expiry),
        updatedAt: at,
      };
      const next: FeatureMap = {
        ...map,
        changes: put(map.changes, updated),
        features:
          remember && !tree && features.length === 1
            ? map.features.map((f) =>
                f.id === features[0]
                  ? {
                      ...f,
                      workflow: steps.map((s) => ({
                        ...s,
                        sessions: s.sessions.map((a) => ({ ...a, prompt: "" })),
                      })),
                    }
                  : f,
              )
            : map.features,
      };
      return save(changeLinks(next, id, features, fixes), { kind: "change", item: id });
    });
  return (
    <Screen>
      <ScreenHeader eyebrow={detail.project.name} title={heading} />
      {kind !== "resolve" && kind !== "links" ? (
        <>
          <Field
            label={kind === "feature" ? "Feature name" : "Title (optional)"}
            value={title}
            change={name}
          />
          <Field
            label={kind === "plan" ? "Goal" : "Description"}
            value={body}
            change={describe}
            multiline
            limit={24000}
          />
        </>
      ) : null}
      {kind === "bug" || kind === "plan" ? (
        <>
          {files.map((file) => (
            <EvButton
              key={file.id}
              variant="ghost"
              label={"Remove " + file.name}
              disabled={actions.busy}
              onPress={() => attach(files.filter((v) => v.id !== file.id))}
            />
          ))}
          {files.length < 8 ? (
            <EvButton
              label="Attach image"
              variant="outline"
              disabled={actions.busy}
              onPress={() => actions.run(addImage)}
            />
          ) : null}
        </>
      ) : null}
      {kind === "feature" ? (
        <>
          <Field label="Area" value={area} change={move} />
          <Actions>
            {map.areas.map((a) => (
              <Choice
                key={a.id}
                label={a.name}
                selected={area === a.name}
                toggle={() => move(a.name)}
              />
            ))}
          </Actions>
          <Field label="Release branch (optional)" value={release} change={setRelease} />
          <Options label="Default workflow" values={presets} value={preset} change={setPreset} />
          {features.some((to) => createsCycle(map, id, to)) ? (
            <BodyText tone="warning">These dependencies form a cycle.</BodyText>
          ) : null}
        </>
      ) : null}
      {kind !== "resolve" ? (
        <Links
          label={kind === "feature" ? "Requires" : "Features"}
          items={map.features.filter(
            (f) => f.id !== id && (!f.archived || features.includes(f.id)),
          )}
          selected={features}
          change={link}
        />
      ) : null}
      {kind === "bug" ? (
        <>
          <Options
            label="Severity"
            values={["High", "Normal", "Low"] as const}
            value={severity}
            change={setSeverity}
          />
          <Field label="Target" value={target} change={setTarget} />
          <Field
            label="Steps to reproduce"
            value={reproduction}
            change={reproduce}
            multiline
            limit={24000}
          />
          <Choice
            label="Allow automatic resolution after review"
            selected={automatic}
            toggle={() => setAutomatic(!automatic)}
          />
          <Links
            label="Caused by"
            items={changes}
            selected={cause ? [cause] : []}
            change={(ids) => setCause(ids[0] ?? null)}
            single
          />
          <Links
            label="Reported in session"
            items={detail.sessions.map((s) => ({ id: s.id, name: s.label || s.branch }))}
            selected={session ? [session] : []}
            change={(ids) => setSession(ids[0] ?? null)}
            single
          />
        </>
      ) : null}
      {kind === "resolve" ? (
        <>
          <BodyText>{request.bug.title}</BodyText>
          {isOpen(request.bug) ? (
            <Options
              label="Resolution"
              values={["Fixed", "Dismissed", "Won’t fix", "Duplicate"] as const}
              value={resolution}
              change={resolve}
            />
          ) : null}
          {resolution === "Duplicate" ? (
            <Links
              label="Original bug"
              items={bugs.filter((b) => b.id !== request.bug.id)}
              selected={duplicate ? [duplicate] : []}
              change={(ids) => mark(ids[0] ?? null)}
              single
            />
          ) : null}
          <Field label="Note" value={body} change={describe} multiline limit={24000} />
        </>
      ) : null}
      {kind === "plan" || kind === "links" ? (
        <Links
          label="Fixes"
          items={bugs.filter((b) =>
            map.bugs.some((v) => v.id === b.id && (isOpen(v) || v.fixes.includes(id))),
          )}
          selected={fixes}
          change={fix}
        />
      ) : null}
      {kind === "plan" ? (
        <>
          {!plan ? (
            <Links
              label="Link an existing worktree (optional)"
              items={(detail.worktrees ?? [])
                .filter((t) => !map.changes.some((c) => c.worktree === t.id))
                .map((t) => ({ id: t.id, name: t.name || t.branch }))}
              selected={tree ? [tree] : []}
              change={(ids) => setTree(ids[0] ?? null)}
              single
            />
          ) : null}
          {!tree ? (
            <>
              <Links
                label="Queue after"
                items={changes}
                selected={waitFor ? [waitFor] : []}
                change={(ids) => queue(ids[0] ?? null)}
                single
              />
              <Field label="Default model (optional)" value={model} change={setModel} />
              <Field
                label="Review expires after this many hours (0 keeps it)"
                value={expiry}
                change={expire}
              />
              <Steps steps={steps} change={setSteps} />
              {features.length === 1 ? (
                <Choice
                  label="Reuse steps and models for this feature"
                  selected={remember}
                  toggle={() => setRemember(!remember)}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
      {actions.error ? <UiText tone="danger">{actions.error}</UiText> : null}
      <EvButton
        disabled={actions.busy}
        label={
          actions.busy
            ? "Saving…"
            : kind === "plan"
              ? tree
                ? "Link change"
                : "Save plan"
              : kind === "resolve"
                ? heading
                : kind === "bug"
                  ? "Save bug"
                  : kind === "links"
                    ? "Save links"
                    : "Save feature"
        }
        onPress={submit}
      />
      <EvButton disabled={actions.busy} variant="ghost" label="Cancel" onPress={() => close()} />
    </Screen>
  );
}
