import { date } from "@mend/domain/feature-map-model";
import type { MapChange, MapFeature, MapReview, FeatureMapSnapshot } from "@mend/domain/workbench";
import { useRouter } from "expo-router";
import { useState } from "react";
import { View } from "react-native";

import { useAsk } from "@/components/ask";
import { EvButton } from "@/components/button";
import { ChangeProofArtifacts } from "@/components/change-proof-artifacts";
import { Choice, Field, Links, Options, Row } from "@/components/feature-map/controls";
import { Panel, PanelRow } from "@/components/panel";
import { reservePreviewBrowser } from "@/components/preview-browser";
import { PreviewServices } from "@/components/preview-services";
import { ProjectFixedPreview } from "@/components/project-fixed-preview";
import { SectionLabel } from "@/components/screen";
import { BodyText, MonoText, UiText } from "@/components/typography";
import { recordReview, useCheck } from "@/data/feature-check";
import type { Activity, MapActions } from "@/data/feature-map";
import type { ProjectDetailDto } from "@/data/live";
import { usePreviewOpen, useWorktreePreviews } from "@/data/preview-queries";
import { previewToOpen } from "@/data/previews";

export function Evidence({
  subject,
  snapshot,
  detail,
  activity,
  actions,
  by,
}: {
  subject: MapChange | MapFeature;
  snapshot: FeatureMapSnapshot;
  detail: ProjectDetailDto;
  activity: Activity;
  actions: MapActions;
  by: string | null;
}) {
  const ask = useAsk();
  const router = useRouter();
  const current = activity.all.find((p) => p.change.id === subject.id);
  const check = useCheck(subject, snapshot, detail, activity);
  const { row, request, target, latest, allowPass } = check;
  const tree = current?.change.worktree ?? row?.worktreeId ?? null;
  const previews = useWorktreePreviews(tree);
  const preview = previewToOpen(previews.data, row?.id ?? current?.linked[0]?.id ?? "");
  const opening = usePreviewOpen(preview, reservePreviewBrowser);
  const [service, choose] = useState<string[]>([]);
  const canRun = by && !current?.change.run && !("archived" in subject && subject.archived);
  const [note, write] = useState("");
  const [verdict, select] = useState<MapReview["verdict"]>("Incomplete");
  const [bugs, mark] = useState<string[]>([]);
  const [confirmed, confirm] = useState(false);
  const pass = verdict === "Passed";
  const eligible = check.bugs.filter(
    (b) => b.target && b.reproduction && request?.reports?.includes(b.id),
  );
  const open = (id: string) => router.push({ pathname: "/session/[id]", params: { id } });
  return (
    <>
      <SectionLabel>Preview and live checks</SectionLabel>
      {!current ? <ProjectFixedPreview projectId={detail.project.id} /> : null}
      <Panel>
        <PanelRow first style={{ gap: 10 }}>
          {tree ? (
            <>
              <PreviewServices read={previews.data} />
              {previews.isError ? <UiText tone="danger">Couldn’t load previews.</UiText> : null}
              {preview ? (
                <EvButton
                  label={"Open " + preview.serviceName}
                  variant="outline"
                  onPress={opening.open}
                  disabled={opening.pending}
                />
              ) : null}
              {opening.failure ? <UiText tone="danger">{opening.failure}</UiText> : null}
            </>
          ) : null}
          <MonoText>{target ?? "No worktree yet"}</MonoText>
          {request ? (
            <>
              <UiText>
                {date(request.at)} ·{" "}
                {row?.status.word ??
                  (request.session ? "Session unavailable" : "Start unconfirmed")}
              </UiText>
              <BodyText>
                {request.review
                  ? request.review.verdict + " · " + request.review.note + " · " + request.review.by
                  : "Unreviewed"}
              </BodyText>
              {row ? (
                <EvButton
                  variant="outline"
                  label="Open check session"
                  onPress={() => open(row.id)}
                />
              ) : null}
              <UiText>
                {check.pending
                  ? "Reading evidence…"
                  : latest
                    ? latest.label
                    : "No capture for this attempt."}
              </UiText>
              {check.matchedClosingCheckpoint && check.checkpoint ? (
                <UiText tone="muted">Files match checkpoint {check.checkpoint.ordinal}.</UiText>
              ) : null}
              {!check.pending && check.staleReason ? (
                <BodyText tone="warning">{check.staleReason}</BodyText>
              ) : null}
            </>
          ) : (
            <BodyText tone="muted">No live check yet.</BodyText>
          )}
          {canRun && target && !check.running ? (
            <>
              <Links
                label="Service (optional)"
                items={
                  previews.data?.previews.map((p) => ({
                    id: p.preview.serviceName,
                    name: p.preview.serviceName,
                  })) ?? []
                }
                selected={service}
                change={choose}
                single
              />
              <EvButton
                variant="outline"
                label={request ? "Retry live check" : "Run live check"}
                disabled={actions.busy}
                onPress={() =>
                  ask(
                    "Run a live check?",
                    "Your first connected agent (Codex, Claude Code, then Antigravity) checks " +
                      target +
                      " on your login.",
                    [
                      { text: "Cancel", style: "cancel" },
                      {
                        text: "Run check",
                        onPress: () => actions.run(() => check.start(actions, current, service[0])),
                      },
                    ],
                  )
                }
              />
            </>
          ) : null}
        </PanelRow>
        {subject.checks
          ?.slice(0, -1)
          .toReversed()
          .map((c) => (
            <Row
              key={c.key}
              title={c.review?.verdict ?? "Previous check"}
              meta={date(c.at) + " · " + (c.target ?? "Unknown target")}
              open={() => {
                if (c.session) open(c.session);
              }}
            />
          ))}
      </Panel>
      {row?.changeId ? <ChangeProofArtifacts changeId={row.changeId} sessionId={row.id} /> : null}
      {canRun && by && row && request && !request.review && !check.running ? (
        <View style={{ gap: 12 }}>
          <Options
            label="Review result"
            value={verdict}
            values={allowPass ? ["Incomplete", "Failed", "Passed"] : ["Incomplete", "Failed"]}
            change={select}
          />
          {!allowPass ? (
            <UiText tone="muted">
              A pass needs a completed check and proof on the current checkpoint.
            </UiText>
          ) : null}
          {pass ? (
            <>
              <Choice
                label="I checked every required scenario. The files, environment and check settings still match."
                selected={confirmed}
                toggle={() => confirm(!confirmed)}
              />
              <Links
                label="Reproduced and verified"
                items={eligible.map((b) => ({
                  id: b.id,
                  name: [b.title, b.target, b.reproduction, b.autoClose ? "Mark fixed" : ""]
                    .filter(Boolean)
                    .join(" · "),
                }))}
                selected={bugs}
                change={mark}
              />
            </>
          ) : null}
          <Field label="Check notes" value={note} change={write} />
          <EvButton
            label="Save result"
            disabled={actions.busy || !note.trim() || (pass && (!confirmed || !allowPass))}
            onPress={() =>
              actions.run(async () => {
                const review = {
                  session: row.id,
                  checkpoint: check.checkpoint?.id ?? "Unknown",
                  at: Date.now(),
                  step: current?.index ?? 0,
                  by,
                  note: note.trim(),
                  verdict,
                  bugs: pass ? eligible.filter((b) => bugs.includes(b.id)).map((b) => b.id) : [],
                };
                await actions.save(
                  snapshot,
                  recordReview(snapshot.map, subject.id, request.key, review, current),
                );
              })
            }
          />
        </View>
      ) : null}
    </>
  );
}
