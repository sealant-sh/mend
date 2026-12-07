import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginAgentPanelProps, useAgent, useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useSyncExternalStore } from "react";
import { AppState, Pressable, Text, View } from "react-native";

import { mendStatusRpc, type PanelAnswer } from "../shared/status";
import mendMark from "./mend-mark.svg";
import {
  type LastRead,
  lastReadAfter,
  type LinkRow,
  type Notice,
  panelViewOf,
  refreshEveryOf,
  type SessionView,
  type Tone,
} from "./view";

/** One read, with the last session read kept beside it for a later read that fails. */
interface Reading {
  readonly answer: PanelAnswer;
  readonly last: LastRead | null;
}

/** A time as the panel says it: `13:02`, in the viewer's own clock. */
const clockTime = (at: number): string =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const subscribeAppState = (onChange: () => void) => {
  const subscription = AppState.addEventListener("change", onChange);
  return () => subscription.remove();
};
const appIsActive = () => AppState.currentState !== "background";

type Styles = ReturnType<typeof stylesOf>;

/** Opens a URL in a browser tab of the workspace; only the desktop app has one. */
type OpenBrowser = NonNullable<PluginAgentPanelProps["navigation"]>["openBrowser"];

const stylesOf = (theme: PluginTheme, compact: boolean) => {
  const gap = compact ? 12 : 16;
  return {
    screen: { flex: 1, backgroundColor: theme.colors.surface0 },
    content: { padding: compact ? 16 : 24, gap },
    header: { flexDirection: "row" as const, alignItems: "center" as const, gap: 10 },
    headerText: { flex: 1, gap: 2 },
    title: {
      color: theme.colors.foreground,
      fontSize: compact ? 16 : 18,
      fontWeight: "600" as const,
    },
    muted: { color: theme.colors.foregroundMuted, fontSize: 13 },
    body: { color: theme.colors.foreground, fontSize: 14, lineHeight: 20 },
    code: {
      color: theme.colors.foreground,
      fontFamily: "monospace",
      fontSize: 13,
      backgroundColor: theme.colors.surface2,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: 6,
      alignSelf: "flex-start" as const,
    },
    card: {
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 10,
      padding: compact ? 12 : 14,
      gap: 8,
    },
    sectionTitle: {
      color: theme.colors.foregroundMuted,
      fontSize: 12,
      fontWeight: "600" as const,
      textTransform: "uppercase" as const,
      letterSpacing: 0.4,
    },
    row: {
      flexDirection: compact ? ("column" as const) : ("row" as const),
      alignItems: compact ? ("flex-start" as const) : ("center" as const),
      gap: compact ? 2 : 12,
    },
    rowName: { color: theme.colors.foreground, fontSize: 14, flexShrink: 1 },
    rowState: { color: theme.colors.foregroundMuted, fontSize: 13, flex: 1 },
    button: {
      backgroundColor: theme.colors.accent,
      borderRadius: 8,
      paddingVertical: 10,
      paddingHorizontal: 14,
      alignSelf: compact ? ("stretch" as const) : ("flex-start" as const),
    },
    buttonText: {
      color: theme.colors.accentForeground,
      fontSize: 14,
      fontWeight: "600" as const,
      textAlign: "center" as const,
    },
    linkText: { color: theme.colors.accent, fontSize: 14 },
    tone: {
      muted: theme.colors.foregroundMuted,
      success: theme.colors.statusSuccess,
      warning: theme.colors.statusWarning,
      danger: theme.colors.statusDanger,
      accent: theme.colors.accent,
    } satisfies Record<Tone, string>,
  };
};

function OpenLink({
  url,
  label,
  styles,
  openBrowser,
  workspaceId,
}: {
  readonly url: string;
  readonly label: string;
  readonly styles: Styles;
  readonly openBrowser: OpenBrowser;
  readonly workspaceId: string;
}) {
  // On the desktop app a preview opens in a browser tab of this workspace; elsewhere in the
  // system browser, which holds the person's Mend sign-in.
  if (openBrowser !== undefined)
    return (
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={label}
        onPress={() => openBrowser({ url, workspaceId })}
      >
        <Text style={styles.linkText}>{label}</Text>
      </Pressable>
    );
  return (
    <ExternalLink href={url} accessibilityLabel={label}>
      <Text style={styles.linkText}>{label}</Text>
    </ExternalLink>
  );
}

function LinkRows(props: {
  readonly title: string;
  readonly rows: readonly LinkRow[];
  readonly empty: string;
  readonly styles: Styles;
  readonly openBrowser: OpenBrowser;
  readonly workspaceId: string;
}) {
  const { title, rows, empty, styles } = props;
  return (
    <View style={styles.card}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {rows.length === 0 ? <Text style={styles.muted}>{empty}</Text> : null}
      {rows.map((row) => (
        <View key={`${row.name}:${row.url ?? ""}`} style={styles.row}>
          <Text style={styles.rowName} numberOfLines={1}>
            {row.name}
          </Text>
          <Text style={styles.rowState} numberOfLines={1}>
            {row.state ?? ""}
          </Text>
          {row.connect === null ? null : (
            <Text style={styles.code}>{`needs a tunnel: ${row.connect}`}</Text>
          )}
          {row.url === null ? null : (
            <OpenLink
              url={row.url}
              label={`Open ${row.name}`}
              styles={styles}
              openBrowser={props.openBrowser}
              workspaceId={props.workspaceId}
            />
          )}
        </View>
      ))}
    </View>
  );
}

function NoticeView({ notice, styles }: { readonly notice: Notice; readonly styles: Styles }) {
  return (
    <View style={styles.card}>
      <Text style={[styles.title, { color: styles.tone[notice.tone] }]}>{notice.title}</Text>
      <Text style={styles.body}>{notice.body}</Text>
      {notice.command === null ? null : <Text style={styles.code}>{notice.command}</Text>}
      {notice.link === null ? null : (
        <ExternalLink href={notice.link.href}>
          <Text style={styles.linkText}>{notice.link.label}</Text>
        </ExternalLink>
      )}
    </View>
  );
}

function SessionDetails(props: {
  readonly view: SessionView;
  readonly styles: Styles;
  readonly openBrowser: OpenBrowser;
  readonly workspaceId: string;
}) {
  const { view, styles } = props;
  return (
    <>
      <View style={styles.card}>
        <Text style={[styles.body, { color: styles.tone[view.status.tone], fontWeight: "600" }]}>
          {view.status.label}
        </Text>
        {view.asOf === null ? null : <Text style={styles.muted}>{`As of ${view.asOf}`}</Text>}
        {view.detail === null ? null : <Text style={styles.body}>{view.detail}</Text>}
        {view.ask === null ? null : (
          <>
            <Text style={styles.body}>{view.ask}</Text>
            <ExternalLink href={view.links.session} accessibilityLabel="Answer in Mend">
              <Text style={styles.linkText}>Answer in Mend</Text>
            </ExternalLink>
          </>
        )}
      </View>
      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Change</Text>
        <Text style={styles.body}>{view.change ?? "No change yet"}</Text>
        {view.comments === null ? null : <Text style={styles.body}>{view.comments}</Text>}
        {view.links.review === null ? null : (
          <ExternalLink href={view.links.review} accessibilityLabel="Review in Mend">
            <Text style={styles.linkText}>Review in Mend</Text>
          </ExternalLink>
        )}
      </View>
      <LinkRows
        title="Previews"
        rows={view.previews}
        empty={view.previewsNote ?? "No preview yet"}
        styles={styles}
        openBrowser={props.openBrowser}
        workspaceId={props.workspaceId}
      />
      <LinkRows
        title="Services"
        rows={view.services}
        empty="No Services running"
        styles={styles}
        openBrowser={props.openBrowser}
        workspaceId={props.workspaceId}
      />
      {view.linksNote === null ? null : <Text style={styles.muted}>{view.linksNote}</Text>}
      <ExternalLink href={view.links.session} accessibilityLabel="Open in Mend">
        <View style={styles.button}>
          <Text style={styles.buttonText}>Open in Mend</Text>
        </View>
      </ExternalLink>
    </>
  );
}

/** The Mend panel of an agent: the Mend session behind it, read from Mend through `mend`. */
export function MendPanel({
  theme,
  layout,
  params,
  navigation,
  workspaceId,
}: PluginAgentPanelProps) {
  const { agentId } = params;
  const readStatus = useRpc(mendStatusRpc);
  const queryClient = useQueryClient();
  const appActive = useSyncExternalStore(subscribeAppState, appIsActive, appIsActive);
  const agentBusy =
    useAgent(agentId, (agent) => agent.status === "running" || agent.status === "initializing") ??
    false;
  const key = ["mend", "status", agentId] as const;
  const query = useQuery({
    queryKey: key,
    queryFn: async (): Promise<Reading> => {
      const answer = await readStatus({ agentId });
      const previous = queryClient.getQueryData<Reading>(key);
      return { answer, last: lastReadAfter(answer, previous?.last ?? null, clockTime(Date.now())) };
    },
    refetchInterval: (current) =>
      refreshEveryOf({ appActive, agentBusy, answer: current.state.data?.answer }),
    refetchOnWindowFocus: true,
  });
  const styles = useMemo(() => stylesOf(theme, layout.compact), [theme, layout.compact]);
  const { view, stale } = panelViewOf({
    answer: query.data?.answer,
    // A failed RPC after a good read leaves that read cached: the failure still shows, beside it.
    error: query.isError && query.errorUpdatedAt >= query.dataUpdatedAt ? query.error : null,
    last: query.data?.last ?? null,
  });
  const openBrowser = navigation?.openBrowser;

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <Icon icon={{ svg: mendMark }} size={22} color={theme.colors.foreground} />
        <View style={styles.headerText}>
          <Text style={styles.title} numberOfLines={2}>
            {view.kind === "session" ? view.title : "Mend"}
          </Text>
          {view.kind === "session" ? <Text style={styles.muted}>{view.server}</Text> : null}
        </View>
      </View>
      {stale === null ? null : <NoticeView notice={stale} styles={styles} />}
      {view.kind === "loading" ? <Loading /> : null}
      {view.kind === "notice" ? <NoticeView notice={view} styles={styles} /> : null}
      {view.kind === "session" ? (
        <SessionDetails
          view={view}
          styles={styles}
          openBrowser={openBrowser}
          workspaceId={workspaceId}
        />
      ) : null}
    </ScrollView>
  );
}
