import { busyTarget, deletePlan, slotsFor } from "@mend/domain/feature-map-model";
import { isUnstartedPlan, type FeatureMapSnapshot, type MapChange } from "@mend/domain/workbench";
import { useRouter } from "expo-router";

import { useAsk } from "@/components/ask";
import { EvButton } from "@/components/button";
import { Actions } from "@/components/feature-map/controls";
import type { Edit } from "@/components/feature-map/editor";
import { Panel, PanelRow } from "@/components/panel";
import { BodyText, MonoText, UiText } from "@/components/typography";
import {
  hasLogin,
  startWorkflow,
  type Activity,
  type ChangeProgress,
  type MapActions,
} from "@/data/feature-map";
import type { HarnessModelCatalogDto } from "@/data/live";
import { usePairing } from "@/data/pairing-scope";

export function Execution({
  snapshot,
  activity,
  p,
  actions,
  viewer,
  edit,
}: {
  snapshot: FeatureMapSnapshot;
  activity: Activity;
  p: ChangeProgress;
  actions: MapActions;
  viewer: string | null;
  edit: (r: Edit) => void;
}) {
  const ask = useAsk();
  const router = useRouter();
  const { machine } = usePairing();
  const { map } = snapshot;
  const c = p.change;
  const blocked = busyTarget(c, activity.all, activity.rows);
  const save = async (change: MapChange) => {
    await actions.save(snapshot, {
      ...map,
      changes: map.changes.map((v) => (v.id === c.id ? change : v)),
    });
  };
  const current = c.attempts.findLast((a) => a.step === p.index && a.slot === p.slot);
  const idle = p.linked.some((r) => r.id === current?.session && r.status.lump === "idle");
  const waitingFor = map.changes.find((ch) => ch.id === c.waitFor);
  const cancel = { text: "Cancel", style: "cancel" as const };
  function launch(queue?: { after: string | null }) {
    if (!viewer) return;
    const submit = () =>
      actions.run(async () => {
        const accounts = await actions.accounts();
        const catalog = await machine.read<readonly HarnessModelCatalogDto[]>("/harnesses/models");
        for (const a of c.steps.slice(p.index).flatMap((s) => s.sessions)) {
          if (!hasLogin(accounts, a.harness))
            throw new Error("Connect " + a.harness + " before starting.");
          const model = a.model || c.model || map.defaultModel;
          if (
            model &&
            !catalog.find((h) => h.harness === a.harness)?.models.some((m) => m.id === model)
          )
            throw new Error("Choose an available model for " + a.name + ".");
        }
        await save(startWorkflow(p, viewer, map.defaultModel ?? "", queue));
      });
    const slots = slotsFor(c, p.index, p.slot);
    ask(
      queue || waitingFor ? "Queue this change?" : "Start this workflow?",
      slots.map((s) => s.agent.name + " · " + s.agent.harness).join("\n") +
        (slots.length > 1 ? "\nThese sessions share one worktree." : ""),
      [cancel, { text: queue || waitingFor ? "Queue" : "Start", onPress: submit }],
    );
  }
  function start() {
    if (!blocked) return launch();
    ask("Worktree busy", blocked.title + " is using " + (blocked.target ?? "this worktree") + ".", [
      cancel,
      { text: "Queue after it", onPress: () => launch(blocked) },
      ...(!c.worktree ? [{ text: "Start separately", onPress: () => launch() }] : []),
    ]);
  }
  function stop() {
    const queued = p.state === "Queued";
    ask(
      queued ? "Remove this change from the queue?" : "Stop the sessions for this change?",
      c.title,
      [
        cancel,
        {
          text: queued ? "Remove" : "Stop",
          style: "destructive",
          onPress: () =>
            actions.run(async () => {
              if (c.run) return save({ ...c, run: { ...c.run, cancel: true } });
              for (const r of p.linked)
                if (
                  ["run", "wait", "idle"].includes(r.status.lump) &&
                  c.attempts.some((a) => a.session === r.id)
                )
                  await machine.write("POST", "/sessions/" + r.id + "/stop");
            }),
        },
      ],
    );
  }
  const planned = isUnstartedPlan(c);
  return (
    <>
      {c.steps.length ? (
        <Panel>
          {c.steps.map((s, i) => (
            <PanelRow first={i === 0} key={s.id} style={{ gap: 4 }}>
              <UiText weight="semibold" tone={i === p.index ? "accent" : "ink"}>
                {i + 1} · {s.name}
              </UiText>
              <UiText>
                {s.gate === "automatic"
                  ? "Automatic"
                  : s.gate === "check"
                    ? "Requires a live check"
                    : "Manual"}
              </UiText>
              {s.sessions.map((a) => (
                <MonoText key={a.id}>
                  {[a.name, a.harness, a.model || c.model || map.defaultModel]
                    .filter(Boolean)
                    .join(" · ")}
                </MonoText>
              ))}
            </PanelRow>
          ))}
        </Panel>
      ) : null}
      {waitingFor || c.run?.waitForIdle ? (
        <BodyText>Waiting for {waitingFor?.title ?? "the worktree to be idle"}.</BodyText>
      ) : null}
      {c.launchError ? <BodyText tone="danger">{c.launchError}</BodyText> : null}
      {viewer ? (
        <Actions>
          {!c.run &&
          c.steps[p.index]?.sessions[p.slot] &&
          ["Planned", "Ready to continue", "Failed", "Stopped"].includes(p.state) ? (
            <EvButton
              disabled={actions.busy}
              label={
                p.state === "Failed"
                  ? "Retry"
                  : p.state === "Stopped"
                    ? "Resume"
                    : waitingFor
                      ? "Queue workflow"
                      : p.state === "Planned"
                        ? "Start workflow"
                        : "Continue workflow"
              }
              onPress={start}
            />
          ) : null}
          {!c.run && idle && p.state === "Waiting on you" ? (
            <EvButton
              disabled={actions.busy}
              label="Accept result"
              onPress={() =>
                actions.run(() =>
                  save({
                    ...c,
                    updatedAt: Date.now(),
                    attempts: c.attempts.map((a) => (a === current ? { ...a, accepted: true } : a)),
                  }),
                )
              }
            />
          ) : null}
          {(c.run ? c.run.owner === viewer : p.active && c.attempts.length > 0) ? (
            <EvButton
              disabled={actions.busy || !!c.run?.cancel}
              label={p.state === "Queued" ? "Remove from queue" : "Stop"}
              variant="outline"
              onPress={stop}
            />
          ) : null}
          {planned ? (
            <EvButton
              label="Edit plan"
              variant="outline"
              onPress={() => edit({ kind: "plan", plan: c })}
            />
          ) : null}
          <EvButton
            label="Edit change links"
            variant="outline"
            onPress={() => edit({ kind: "links", plan: c })}
          />
          {planned ? (
            <EvButton
              label="Delete plan"
              variant="ghost"
              disabled={actions.busy}
              onPress={() =>
                ask(
                  "Delete plan?",
                  c.title + " will be removed. Linked bugs and their history will remain.",
                  [
                    cancel,
                    {
                      text: "Delete plan",
                      style: "destructive",
                      onPress: () =>
                        actions.run(async () => {
                          await actions.save(snapshot, deletePlan(map, c.id));
                          router.back();
                        }),
                    },
                  ],
                )
              }
            />
          ) : null}
        </Actions>
      ) : null}
    </>
  );
}
