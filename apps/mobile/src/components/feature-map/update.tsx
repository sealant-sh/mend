import type { FeatureUpdateAnswer, FeatureUpdateRequest } from "@mend/api-contracts";
import { INFERENCE_LOGIN_NAMES } from "@mend/domain";
import {
  date,
  featureRecords,
  lastReply,
  latestCheckSubject,
  recordText,
  type RecordFact,
  type Source,
} from "@mend/domain/feature-map-model";
import {
  featureUpdateLogin,
  type FeatureMapSnapshot,
  type MapFeature,
} from "@mend/domain/workbench";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Linking, View } from "react-native";

import { EvButton } from "@/components/button";
import { Field, Row } from "@/components/feature-map/controls";
import type { Destination } from "@/components/feature-map/editor";
import { Panel, PanelRow } from "@/components/panel";
import { SectionLabel } from "@/components/screen";
import { BodyText, MonoText, UiText } from "@/components/typography";
import { useCheck } from "@/data/feature-check";
import { hasLogin, type Activity, type MapActions } from "@/data/feature-map";
import type { ProjectDetailDto } from "@/data/live";
import { usePairing } from "@/data/pairing-scope";

interface Message {
  text: string;
  at: number;
  agent: string;
  citations: Source[];
}
interface Thread {
  update?: Message & { stamp: string };
  turns: readonly (Message & { question: string })[];
  earlier: number;
  draft: string;
  error: string;
  pending: { question: string | null } | null;
}
const empty: Thread = { turns: [], earlier: 0, draft: "", error: "", pending: null };

function citedMessage(
  part: FeatureUpdateAnswer["update"],
  records: readonly RecordFact[],
  agent: string,
): Message {
  const citations = [...new Set(part.sources)].map((n) => {
    const source = records[n - 1];
    if (!source || !Number.isInteger(n))
      throw new Error("The agent cited an unknown record. Try again.");
    return { label: source.label, target: source.target };
  });
  if (!citations.length || !part.text.trim())
    throw new Error("The agent didn’t cite an answer. Try again.");
  return { text: part.text, at: Date.now(), agent, citations };
}

function Answer({ message, follow }: { message: Message; follow: (source: Source) => void }) {
  return (
    <View style={{ gap: 6 }}>
      <MonoText tone="muted">
        {message.agent} · {date(message.at)}
      </MonoText>
      <BodyText>{message.text}</BodyText>
      {message.citations.map((source, i) => (
        <Row
          key={i}
          title={source.label}
          meta={source.target.kind === "pr" ? "Pull request" : source.target.kind}
          open={() => follow(source)}
        />
      ))}
    </View>
  );
}

export function FeatureUpdate({
  feature,
  snapshot,
  detail,
  activity,
  actions,
  viewer,
  go,
}: {
  feature: MapFeature;
  snapshot: FeatureMapSnapshot;
  detail: ProjectDetailDto;
  activity: Activity;
  actions: MapActions;
  viewer: string;
  go: (d: Destination) => void;
}) {
  const { machine } = usePairing();
  const client = useQueryClient();
  const router = useRouter();
  const [collapsed, toggle] = useState(false);
  const linked = activity.all.filter((p) => p.change.features.includes(feature.id));
  const rows = activity.rows.filter((r) => linked.some((p) => p.linked.includes(r)));
  const check = useCheck(latestCheckSubject(feature, linked), snapshot, detail, activity);
  const records = featureRecords(
    snapshot.map,
    feature,
    linked,
    rows,
    detail.worktreeAnnotations ?? [],
    check.fact,
  );
  const stamp = JSON.stringify(records);
  // A pairing owns its QueryClient. Private turns never enter the map or device storage.
  const queryKey = ["feature-conversation", viewer, detail.project.id, feature.id];
  const { data: thread } = useQuery({
    queryKey,
    enabled: false,
    queryFn: () => empty,
    initialData: empty,
    gcTime: 30 * 60_000,
  });
  function change(patch: Partial<Thread>) {
    client.setQueryData<Thread>(queryKey, (t) => ({ ...(t ?? empty), ...patch }));
  }
  const { update, turns, pending, draft } = thread;
  const stale = !!update && update.stamp !== stamp;
  function follow({ target }: Source) {
    if (target.kind === "session")
      router.push({ pathname: "/session/[id]", params: { id: target.id } });
    else if (target.kind === "pr") {
      if (/^https:\/\//i.test(target.url))
        void Linking.openURL(target.url).catch(() =>
          change({ error: "Couldn’t open this pull request." }),
        );
    } else if (target.kind === "change" || target.kind === "bug")
      go({ kind: target.kind, item: target.id });
    else go({ kind: target.kind === "check" ? "evidence" : "feature", item: feature.id });
  }
  async function ask(question: string | null) {
    if (client.getQueryData<Thread>(queryKey)?.pending || check.pending) return;
    change({ pending: { question }, error: "" });
    try {
      const { accounts, inferenceAntigravity = false } = await actions.identity();
      const provider = featureUpdateLogin(
        (login) => hasLogin(accounts, login),
        inferenceAntigravity,
      );
      if (!provider)
        throw new Error(
          inferenceAntigravity
            ? "Connect Codex, Claude or Antigravity to ask about this feature."
            : "Connect Codex or Claude to ask about this feature.",
        );
      const recent = records.filter((r) => r.target.kind === "session").slice(0, 3);
      const facts = await Promise.all(
        records.map(async (record) => {
          const text = recordText(record);
          if (record.target.kind !== "session" || !recent.includes(record)) return text;
          const page = await machine
            .read<{
              items: readonly {
                kind: string;
                status: string;
                text: string | null;
                createdAt: string;
              }[];
            }>("/sessions/" + record.target.id + "/history/items?limit=16")
            .catch(() => null);
          const reply =
            page && lastReply(page.items.map((i) => ({ ...i, createdAt: new Date(i.createdAt) })));
          return (
            text + (reply ? " · Agent said: " + reply : " · No recent reply available.")
          ).slice(0, 900);
        }),
      );
      const body: FeatureUpdateRequest = {
        feature: feature.id,
        revision: snapshot.revision,
        provider,
        question,
        records: facts,
        previousUpdate: question ? (update?.text ?? null) : null,
        history: question
          ? turns.slice(-6).map((t) => ({ question: t.question, answer: t.text }))
          : [],
      };
      const { answer, failure } = await machine.write<{
        answer: FeatureUpdateAnswer | null;
        failure: "changed" | "unavailable" | null;
      }>("POST", actions.route + "/update", body, 120000);
      if (failure === "changed") {
        void actions.query.refetch();
        throw new Error("The feature map changed. Try again with the latest records.");
      }
      if (!answer || (question && !answer.reply))
        throw new Error("The agent didn’t return a usable update. Try again.");
      const agent = INFERENCE_LOGIN_NAMES[provider];
      change({
        update: { ...citedMessage(answer.update, records, agent), stamp },
        ...(stale ? { earlier: turns.length } : {}),
        ...(question && answer.reply
          ? {
              turns: [...turns, { question, ...citedMessage(answer.reply, records, agent) }],
              draft: "",
            }
          : {}),
      });
    } catch (error) {
      change({
        error: error instanceof Error ? error.message : "Couldn’t reach the agent. Try again.",
      });
    } finally {
      change({ pending: null });
    }
  }
  const busy = !!pending || check.pending;
  return (
    <>
      <SectionLabel>Feature update</SectionLabel>
      <Panel>
        <PanelRow first style={{ gap: 12 }}>
          <UiText tone="muted">
            Read-only. Your agent reads linked records and recent replies. It can’t edit the project
            or start a session. Only you see this conversation.
          </UiText>
          {stale ? <BodyText tone="warning">Outdated · Linked records changed.</BodyText> : null}
          {update ? <Answer message={update} follow={follow} /> : null}
          <EvButton
            variant="outline"
            disabled={busy}
            label={
              pending && !pending.question
                ? "Reading records…"
                : update
                  ? "Refresh update"
                  : "Get update"
            }
            onPress={() => void ask(null)}
          />
          {turns.length ? (
            <EvButton
              variant="ghost"
              label={collapsed ? "Show follow-ups" : "Hide follow-ups"}
              onPress={() => toggle(!collapsed)}
            />
          ) : null}
          {!collapsed
            ? turns.map((t, i) => (
                <View key={i} style={{ gap: 8 }}>
                  {thread.earlier > 0 && i === 0 ? (
                    <UiText tone="muted">Earlier records</UiText>
                  ) : null}
                  {thread.earlier > 0 && i === thread.earlier ? (
                    <UiText tone="muted">Latest records</UiText>
                  ) : null}
                  <UiText weight="semibold" size={15}>
                    {t.question}
                  </UiText>
                  <Answer message={t} follow={follow} />
                </View>
              ))
            : null}
          {thread.error ? <BodyText tone="danger">{thread.error}</BodyText> : null}
          {pending?.question ? (
            <BodyText>Asking about “{pending.question}”…</BodyText>
          ) : (
            <>
              <Field
                label={update ? "Ask a follow-up" : "Ask about this feature"}
                value={draft}
                change={(s) => change({ draft: s })}
                multiline
                limit={2000}
              />
              <EvButton
                label="Ask"
                variant="outline"
                disabled={busy || !draft.trim()}
                onPress={() => {
                  toggle(false);
                  void ask(draft.trim());
                }}
              />
            </>
          )}
        </PanelRow>
      </Panel>
    </>
  );
}
