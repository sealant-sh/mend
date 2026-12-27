import { cancelDiscovery } from "@mend/domain/feature-interview";
import {
  applyDiscovery,
  beginDiscovery,
  discoveryIssue,
  discoveryReply,
  evidenceLines,
  codePlace,
  githubFileUrl,
  type ReadAt,
  readingWords,
  reviewDiscovery,
  FEATURE_MAP_HARNESSES,
  type FeatureMapHarness,
  type FeatureMapSnapshot,
  type FeatureMap,
} from "@mend/domain/workbench";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Linking } from "react-native";

import { useAsk } from "@/components/ask";
import { EvButton } from "@/components/button";
import { Choice, Options } from "@/components/feature-map/controls";
import { Panel, PanelRow } from "@/components/panel";
import { Screen, ScreenHeader } from "@/components/screen";
import { BodyText } from "@/components/typography";
import { AGENT_NAMES, hasLogin, type MapActions, useMapRepositories } from "@/data/feature-map";
import type { ProjectDetailDto, ProjectDto } from "@/data/live";
import { usePairing } from "@/data/pairing-scope";
import { uuidV4 } from "@/data/random";

export function Discovery({
  detail,
  viewer,
  snapshot,
  actions,
  close,
  open,
}: {
  detail: ProjectDetailDto;
  viewer: string;
  snapshot: FeatureMapSnapshot;
  actions: MapActions;
  close: () => void;
  open: (id: string) => void;
}) {
  const { machine } = usePairing();
  const ask = useAsk();
  const { project } = detail;
  const { map } = snapshot;
  const scan = map.discovery;
  const [agent, choose] = useState<FeatureMapHarness>("codex");
  const session = detail.sessions.find((s) => s.id === scan?.session);
  const branch = scan?.branch ?? project.defaultBranch;
  const repositories = useMapRepositories(project);
  const several = repositories.length > 1;
  const worktree = useQuery({
    queryKey: ["feature-discovery-worktree", project.id, session?.worktreeId],
    enabled: several && !!session?.worktreeId,
    queryFn: () =>
      machine.read<Pick<ReadAt, "commits">>(
        "/worktrees/" + encodeURIComponent(session?.worktreeId ?? ""),
      ),
  });
  // What the session read: its worktree's base in each repository.
  const at: ReadAt | null = !session
    ? null
    : !several
      ? { commit: session.baseSha }
      : worktree.isSuccess
        ? {
            commit: session.baseSha,
            ...(worktree.data.commits ? { commits: worktree.data.commits } : {}),
          }
        : null;
  const history = useQuery({
    queryKey: ["feature-discovery", project.id, session?.id],
    enabled: !!session,
    retry: false,
    refetchInterval: (q) =>
      q.state.data && reviewDiscovery(map, q.state.data).rows ? false : 5000,
    queryFn: async () => {
      const prefix = "/sessions/" + encodeURIComponent(session?.id ?? "") + "/history/";
      const { turns } = await machine.read<{ turns: Parameters<typeof discoveryReply>[0] }>(
        prefix + "turns?limit=1",
      );
      return discoveryReply(turns, () => machine.read(prefix + "items?limit=12"));
    },
  });
  const reply = history.data;
  const result = reply ? reviewDiscovery(map, reply) : null;
  function launch() {
    actions.run(async () => {
      const request = scan ?? {
        key: uuidV4(),
        owner: viewer,
        harness: agent,
        branch,
        session: null,
      };
      if (!hasLogin(await actions.accounts(), request.harness))
        throw new Error("Connect " + AGENT_NAMES[request.harness] + " before starting discovery.");
      await beginDiscovery(
        snapshot,
        request,
        {
          save: actions.save,
          read: actions.read,
          start: (prompt) =>
            machine.write<{ id: string }>("POST", "/session-starts", {
              key: request.key,
              target: {
                _tag: "Project",
                projectId: project.id,
                session: {
                  harness: request.harness,
                  mode: "protocol",
                  label: "Discover features",
                  name: null,
                  // Each of several repositories starts from its own default branch.
                  base: several ? null : branch,
                  autoLand: false,
                },
              },
              launch: { mode: "protocol", prompt },
            }),
        },
        {
          repositories: repositories.map(({ id, name, defaultBranch }) => ({
            id,
            name,
            branch: defaultBranch,
            commit: null,
          })),
        },
      );
    });
  }
  function finish(data: FeatureMap) {
    actions.run(async () => {
      await actions.save(snapshot, data);
      close();
    });
  }
  return (
    <Screen>
      <ScreenHeader
        eyebrow={project.name}
        title={
          scan ? "Review discovery" : map.features.length ? "Refresh features" : "Discover features"
        }
        meta={branch}
      />
      {actions.error || actions.query.error ? (
        <BodyText tone="danger">{actions.error ?? actions.query.error?.message}</BodyText>
      ) : null}
      {map.reviewedCommit ? (
        <BodyText>
          Compare with the last review at{" "}
          {readingWords({
            commit: map.reviewedCommit,
            ...(map.reviewedCommits ? { commits: map.reviewedCommits } : {}),
          })}
          .
        </BodyText>
      ) : null}
      {!scan ? (
        <>
          <BodyText>
            Start a session with your agent login in a new worktree. Mend asks the agent to read the
            code without editing it. Automatic landing is off.
          </BodyText>
          <BodyText>
            Review additions, updates and archives before sharing them with the project.
          </BodyText>
          <Options
            label="Agent"
            values={FEATURE_MAP_HARNESSES}
            value={agent}
            change={choose}
            labelOf={(harness) => AGENT_NAMES[harness]}
          />
        </>
      ) : !scan.session ? (
        <BodyText>
          {actions.busy
            ? "Starting the session…"
            : scan.owner === viewer
              ? "Resume the original start if the connection closed."
              : "Another project member started discovery. Waiting for the session."}
        </BodyText>
      ) : !session ? (
        <BodyText>
          Waiting for the project to list this session. If it was removed, discard the review to
          start again.
        </BodyText>
      ) : (
        <>
          <EvButton
            variant="outline"
            label={"Open session · " + session.status + " · " + session.baseSha.slice(0, 10)}
            onPress={() => open(session.id)}
          />
          {history.isError ? (
            <>
              <BodyText tone="danger">{history.error.message}</BodyText>
              <EvButton label="Retry" onPress={() => void history.refetch()} />
            </>
          ) : history.isPending ? (
            <BodyText>Reading the session…</BodyText>
          ) : !reply ? (
            <BodyText>
              No suggestions yet. Open the session to check progress or answer a question.
            </BodyText>
          ) : result?.error ? (
            <BodyText tone="danger">{result.error}</BodyText>
          ) : worktree.isError ? (
            <BodyText tone="danger">{worktree.error.message}</BodyText>
          ) : result?.rows && at ? (
            <Suggestions
              key={JSON.stringify([snapshot.revision, reply])}
              map={map}
              project={project}
              at={at}
              rows={result.rows}
              skipped={result.skipped}
              busy={actions.busy}
              apply={(selected) => finish(applyDiscovery(map, reply, selected, at, uuidV4))}
            />
          ) : null}
        </>
      )}
      {!scan?.session && (!scan || scan.owner === viewer) ? (
        <EvButton
          disabled={actions.busy}
          label={actions.busy ? "Starting…" : scan ? "Resume start" : "Start discovery"}
          onPress={launch}
        />
      ) : null}
      <EvButton variant="outline" label="Back to map" onPress={close} />
      {scan ? (
        <EvButton
          variant="ghost"
          disabled={actions.busy}
          label="Discard review"
          onPress={() =>
            ask(
              "Discard this review?",
              "The session stays in the project and any running turn continues.",
              [
                { text: "Cancel", style: "cancel" },
                { text: "Discard review", onPress: () => finish(cancelDiscovery(map)) },
              ],
            )
          }
        />
      ) : null}
    </Screen>
  );
}

function Suggestions({
  project,
  at,
  map,
  rows,
  skipped,
  apply,
  busy,
}: {
  project: ProjectDto;
  at: ReadAt;
  map: FeatureMap;
  rows: NonNullable<ReturnType<typeof reviewDiscovery>["rows"]>;
  skipped: number;
  apply: (keys: string[]) => void;
  busy: boolean;
}) {
  const [selected, set] = useState<string[]>([]);
  const issue = discoveryIssue(map, rows, selected);
  const additions = rows.filter((r) => r.proposal._tag === "Add").map((r) => r.key);
  return (
    <>
      <BodyText>
        {rows.length
          ? "Select the changes to share. Links add prerequisites between features. Updates replace the description and code references. Archived features keep their history."
          : "No changes to review."}{" "}
        {skipped > 0 ? "Skipped " + skipped + " known, dismissed or unavailable entries." : ""}
      </BodyText>
      {additions.length > 1 ? (
        <EvButton
          variant="outline"
          label="Select all additions"
          onPress={() => set([...new Set([...selected, ...additions])])}
        />
      ) : null}
      {rows.length ? (
        <Panel>
          {rows.map(({ key, proposal: p, title, previous }) => (
            <PanelRow key={key}>
              <Choice
                label={p._tag + " · " + title}
                selected={selected.includes(key)}
                toggle={() =>
                  set(
                    selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key],
                  )
                }
              />
              {p._tag !== "Add" ? <BodyText>{p.reason}</BodyText> : null}
              {p._tag === "Link" ? <SourceFiles project={project} at={at} files={p.files} /> : null}
              {previous ? (
                <BodyText tone="muted">
                  Current · {previous.description || "No description"}
                  {previous.evidence ? " · " + evidenceLines(previous.evidence).join(" · ") : ""}
                </BodyText>
              ) : null}
              {"evidence" in p ? (
                <>
                  <BodyText>{p.description}</BodyText>
                  <SourceFiles project={project} at={at} files={p.evidence.files} />
                  {evidenceLines(p.evidence, false).map((line) => (
                    <BodyText tone="muted" key={line}>
                      {line}
                    </BodyText>
                  ))}
                </>
              ) : null}
            </PanelRow>
          ))}
        </Panel>
      ) : null}
      {issue ? <BodyText tone="danger">{issue}</BodyText> : null}
      <EvButton
        disabled={busy || !!issue || (!!rows.length && !selected.length)}
        label={rows.length ? "Apply selected (" + selected.length + ")" : "Mark as reviewed"}
        onPress={() => apply(selected)}
      />
    </>
  );
}

export function SourceFiles({
  project,
  at,
  files,
}: {
  project: ProjectDto;
  at: ReadAt;
  files: readonly string[];
}) {
  const repositories = useMapRepositories(project);
  return (
    <>
      {Array.from(new Set(files)).map((file) => {
        const { repository, ref, path, words } = codePlace(repositories, at, file);
        const url = githubFileUrl(repository?.originUrl ?? null, ref, path);
        return url ? (
          <EvButton
            key={file}
            variant="outline"
            label={words}
            onPress={() => void Linking.openURL(url).catch(() => undefined)}
          />
        ) : (
          <BodyText key={file}>Files · {words}</BodyText>
        );
      })}
    </>
  );
}
