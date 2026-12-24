import type { LinearProjectMapping } from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Spinner } from "@mend/ui/components/ui/spinner";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import type { ProjectDto } from "#/lib/api";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { SettingRow, SettingSection } from "./setting-row.tsx";
import { settingsLink } from "./settings-links.tsx";

/**
 * Settings → a project → General → Linear: maps one Mend project to a Linear team (and optional
 * Linear project) using the organization's Linear connection.
 */
export function ProjectLinearSection({
  project,
  canChange,
}: {
  readonly project: ProjectDto;
  readonly canChange: boolean;
}) {
  const trpc = useTRPC();
  const { organizationName } = useViewer();
  const mappingQuery = useQuery(trpc.linear.projectMapping.queryOptions({ projectId: project.id }));

  if (mappingQuery.isPending) {
    return (
      <SettingSection title="Linear">
        <SettingRow
          layout="stack"
          label="Linear team"
          description="Loading Linear connection…"
          control={<span className="text-row text-muted-foreground">Loading…</span>}
        />
      </SettingSection>
    );
  }

  if (mappingQuery.isError) {
    return (
      <SettingSection title="Linear">
        <SettingRow
          layout="stack"
          label="Linear team"
          description={failureWords(
            mappingQuery.error,
            "Mend couldn't read this project's Linear connection.",
          )}
          control={
            <Button type="button" variant="outline" onClick={() => void mappingQuery.refetch()}>
              Try again
            </Button>
          }
        />
      </SettingSection>
    );
  }

  const { connected, workspaceName, mapping } = mappingQuery.data;

  if (!connected) {
    return (
      <SettingSection title="Linear">
        <SettingRow
          layout="stack"
          label="Linear team"
          description={
            <>
              {organizationName} hasn't connected Linear yet. Connect a Linear API key in{" "}
              <Link {...settingsLink("o-integrations")} className="underline underline-offset-2">
                Organization → Integrations
              </Link>{" "}
              to pull live issues into {project.name}'s Feature Map.
            </>
          }
          control={<span className="text-row text-muted-foreground">Not connected</span>}
        />
      </SettingSection>
    );
  }

  if (!canChange) {
    const label = mapping
      ? mapping.linearProjectName
        ? `${mapping.teamName} (${mapping.teamKey}) · ${mapping.linearProjectName}`
        : `${mapping.teamName} (${mapping.teamKey})`
      : "None";
    return (
      <SettingSection title="Linear">
        <SettingRow
          layout="stack"
          label="Linear team"
          description={
            workspaceName
              ? `Connected to ${workspaceName}. Issues from this team appear in ${project.name}'s Feature Map.`
              : `Issues from this team appear in ${project.name}'s Feature Map.`
          }
          control={<span className="text-row text-foreground">{label}</span>}
        />
      </SettingSection>
    );
  }

  return (
    <EditableProjectLinear
      key={`${project.id}:${mapping?.teamId ?? ""}:${mapping?.linearProjectId ?? ""}`}
      project={project}
      workspaceName={workspaceName}
      mapping={mapping}
    />
  );
}

function EditableProjectLinear({
  project,
  workspaceName,
  mapping,
}: {
  readonly project: ProjectDto;
  readonly workspaceName: string | null;
  readonly mapping: LinearProjectMapping | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [teamId, setTeamId] = useState(mapping?.teamId ?? "");
  const [linearProjectId, setLinearProjectId] = useState(mapping?.linearProjectId ?? "");
  const teamsQuery = useQuery(trpc.linear.teams.queryOptions());
  const teamProjectsQuery = useQuery({
    ...trpc.linear.teamProjects.queryOptions({ teamId }),
    enabled: teamId !== "",
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries(
        trpc.linear.projectMapping.queryFilter({ projectId: project.id }),
      ),
      queryClient.invalidateQueries(
        trpc.linear.projectIssues.queryFilter({ projectId: project.id }),
      ),
    ]);

  const save = useMutation(
    trpc.linear.saveProjectMapping.mutationOptions({
      onSuccess: async (saved) => {
        toast.add({
          description: saved.linearProjectName
            ? `Linked ${project.name} to ${saved.teamKey} · ${saved.linearProjectName}.`
            : `Linked ${project.name} to Linear team ${saved.teamKey}.`,
        });
        await refresh();
      },
    }),
  );

  const remove = useMutation(
    trpc.linear.removeProjectMapping.mutationOptions({
      onSuccess: async () => {
        setTeamId("");
        setLinearProjectId("");
        toast.add({ description: `Removed Linear mapping from ${project.name}.` });
        await refresh();
      },
    }),
  );

  const teams = teamsQuery.status === "success" ? teamsQuery.data.teams : [];
  const linearProjects =
    teamProjectsQuery.status === "success" ? teamProjectsQuery.data.projects : [];
  const selectedTeam = teams.find((team) => team.id === teamId);
  const selectedLinearProject = linearProjects.find((item) => item.id === linearProjectId);

  const changed =
    teamId !== (mapping?.teamId ?? "") || linearProjectId !== (mapping?.linearProjectId ?? "");
  const busy = save.isPending || remove.isPending;

  const submit = () => {
    if (!selectedTeam) return;
    save.mutate({
      projectId: project.id,
      teamId: selectedTeam.id,
      teamKey: selectedTeam.key,
      teamName: selectedTeam.name,
      linearProjectId: selectedLinearProject?.id ?? null,
      linearProjectName: selectedLinearProject?.name ?? null,
    });
  };

  return (
    <SettingSection title="Linear">
      <SettingRow
        layout="stack"
        label="Linear team"
        description={
          workspaceName
            ? `Pull live issues from a team in ${workspaceName} into ${project.name}'s Feature Map.`
            : `Pull live issues from a Linear team into ${project.name}'s Feature Map.`
        }
        control={
          <div className="grid w-full max-w-md gap-3">
            {teamsQuery.isPending ? (
              <p className="text-row text-muted-foreground">Loading Linear teams…</p>
            ) : teamsQuery.isError ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-row text-destructive">
                  {failureWords(teamsQuery.error, "Mend couldn't load Linear teams.")}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void teamsQuery.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : (
              <>
                <NativeSelect
                  aria-label="Linear team"
                  size="field"
                  className="w-full"
                  value={teamId}
                  disabled={busy}
                  onChange={(event) => {
                    setTeamId(event.target.value);
                    setLinearProjectId("");
                  }}
                >
                  <NativeSelectOption value="">No team selected</NativeSelectOption>
                  {teams.map((team) => (
                    <NativeSelectOption key={team.id} value={team.id}>
                      {team.name} ({team.key})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>

                {teamId !== "" ? (
                  teamProjectsQuery.isPending ? (
                    <p className="text-meta text-muted-foreground">Loading Linear projects…</p>
                  ) : teamProjectsQuery.isError ? (
                    <p role="alert" className="text-meta text-destructive">
                      {failureWords(
                        teamProjectsQuery.error,
                        "Couldn't load Linear projects for this team.",
                      )}
                    </p>
                  ) : (
                    <NativeSelect
                      aria-label="Linear project"
                      size="field"
                      className="w-full"
                      value={linearProjectId}
                      disabled={busy}
                      onChange={(event) => setLinearProjectId(event.target.value)}
                    >
                      <NativeSelectOption value="">
                        All projects in {selectedTeam?.name ?? mapping?.teamName ?? "this team"}
                      </NativeSelectOption>
                      {linearProjects.map((item) => (
                        <NativeSelectOption key={item.id} value={item.id}>
                          {item.name}
                          {item.state ? ` · ${item.state}` : ""}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    disabled={busy || !selectedTeam || !changed}
                    onClick={submit}
                  >
                    {save.isPending ? <Spinner aria-hidden /> : null}
                    {save.isPending ? "Saving…" : "Save Linear team"}
                  </Button>
                  {mapping !== null ? (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => remove.mutate({ projectId: project.id })}
                    >
                      {remove.isPending ? <Spinner aria-hidden /> : null}
                      {remove.isPending ? "Removing…" : "Disconnect project"}
                    </Button>
                  ) : null}
                </div>
              </>
            )}

            {save.isError ? (
              <p role="alert" className="text-row text-destructive">
                {failureWords(save.error, "Mend couldn't save the Linear team.")}
              </p>
            ) : null}
            {remove.isError ? (
              <p role="alert" className="text-row text-destructive">
                {failureWords(remove.error, "Mend couldn't disconnect Linear from this project.")}
              </p>
            ) : null}
          </div>
        }
      />
    </SettingSection>
  );
}
