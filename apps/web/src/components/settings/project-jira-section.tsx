import type { JiraProjectMapping } from "@mend/domain/workbench";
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
 * Settings → a project → General → Jira: maps one Mend project to a Jira project/space (and
 * optional Epic) using the organization's Jira Cloud connection.
 */
export function ProjectJiraSection({
  project,
  canChange,
}: {
  readonly project: ProjectDto;
  readonly canChange: boolean;
}) {
  const trpc = useTRPC();
  const { organizationName } = useViewer();
  const mappingQuery = useQuery(trpc.jira.projectMapping.queryOptions({ projectId: project.id }));

  if (mappingQuery.isPending) {
    return (
      <SettingSection title="Jira">
        <SettingRow
          layout="stack"
          label="Jira project"
          description="Loading Jira connection…"
          control={<span className="text-row text-muted-foreground">Loading…</span>}
        />
      </SettingSection>
    );
  }

  if (mappingQuery.isError) {
    return (
      <SettingSection title="Jira">
        <SettingRow
          layout="stack"
          label="Jira project"
          description={failureWords(
            mappingQuery.error,
            "Mend couldn't read this project's Jira connection.",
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

  const { connected, siteName, mapping } = mappingQuery.data;

  if (!connected) {
    return (
      <SettingSection title="Jira">
        <SettingRow
          layout="stack"
          label="Jira project"
          description={
            <>
              {organizationName} hasn't connected Jira yet. Connect Jira Cloud in{" "}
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
      ? mapping.jiraEpicKey
        ? `${mapping.jiraProjectName} (${mapping.jiraProjectKey}) · ${mapping.jiraEpicKey}${mapping.jiraEpicSummary ? ` ${mapping.jiraEpicSummary}` : ""}`
        : `${mapping.jiraProjectName} (${mapping.jiraProjectKey})`
      : "None";
    return (
      <SettingSection title="Jira">
        <SettingRow
          layout="stack"
          label="Jira project"
          description={
            siteName
              ? `Connected to ${siteName}. Issues from this Jira project appear in ${project.name}'s Feature Map.`
              : `Issues from this Jira project appear in ${project.name}'s Feature Map.`
          }
          control={<span className="text-row text-foreground">{label}</span>}
        />
      </SettingSection>
    );
  }

  return (
    <EditableProjectJira
      key={`${project.id}:${mapping?.jiraProjectKey ?? ""}:${mapping?.jiraEpicKey ?? ""}`}
      project={project}
      siteName={siteName}
      mapping={mapping}
    />
  );
}

function EditableProjectJira({
  project,
  siteName,
  mapping,
}: {
  readonly project: ProjectDto;
  readonly siteName: string | null;
  readonly mapping: JiraProjectMapping | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [jiraProjectKey, setJiraProjectKey] = useState(mapping?.jiraProjectKey ?? "");
  const [jiraEpicKey, setJiraEpicKey] = useState(mapping?.jiraEpicKey ?? "");
  const projectsQuery = useQuery(trpc.jira.projects.queryOptions());
  const epicsQuery = useQuery({
    ...trpc.jira.epics.queryOptions({ projectKey: jiraProjectKey }),
    enabled: jiraProjectKey !== "",
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries(
        trpc.jira.projectMapping.queryFilter({ projectId: project.id }),
      ),
      queryClient.invalidateQueries(trpc.jira.projectIssues.queryFilter({ projectId: project.id })),
    ]);

  const save = useMutation(
    trpc.jira.saveProjectMapping.mutationOptions({
      onSuccess: async (saved) => {
        toast.add({
          description: saved.jiraEpicKey
            ? `Linked ${project.name} to ${saved.jiraProjectKey} · ${saved.jiraEpicKey}.`
            : `Linked ${project.name} to Jira project ${saved.jiraProjectKey}.`,
        });
        await refresh();
      },
    }),
  );

  const remove = useMutation(
    trpc.jira.removeProjectMapping.mutationOptions({
      onSuccess: async () => {
        setJiraProjectKey("");
        setJiraEpicKey("");
        toast.add({ description: `Removed Jira mapping from ${project.name}.` });
        await refresh();
      },
    }),
  );

  const jiraProjects = projectsQuery.status === "success" ? projectsQuery.data.projects : [];
  const jiraEpics = epicsQuery.status === "success" ? epicsQuery.data.epics : [];
  const selectedProject = jiraProjects.find((item) => item.key === jiraProjectKey);
  const selectedEpic = jiraEpics.find((item) => item.key === jiraEpicKey);

  const changed =
    jiraProjectKey !== (mapping?.jiraProjectKey ?? "") ||
    jiraEpicKey !== (mapping?.jiraEpicKey ?? "");
  const busy = save.isPending || remove.isPending;

  const submit = () => {
    if (!selectedProject) return;
    save.mutate({
      projectId: project.id,
      jiraProjectId: selectedProject.id,
      jiraProjectKey: selectedProject.key,
      jiraProjectName: selectedProject.name,
      jiraEpicKey: selectedEpic?.key ?? null,
      jiraEpicSummary: selectedEpic?.summary ?? null,
    });
  };

  return (
    <SettingSection title="Jira">
      <SettingRow
        layout="stack"
        label="Jira project"
        description={
          siteName
            ? `Pull live issues and epics from a project on ${siteName} into ${project.name}'s Feature Map.`
            : `Pull live issues and epics from a Jira project into ${project.name}'s Feature Map.`
        }
        control={
          <div className="grid w-full max-w-md gap-3">
            {projectsQuery.isPending ? (
              <p className="text-row text-muted-foreground">Loading Jira projects…</p>
            ) : projectsQuery.isError ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-row text-destructive">
                  {failureWords(projectsQuery.error, "Mend couldn't load Jira projects.")}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void projectsQuery.refetch()}
                >
                  Try again
                </Button>
              </div>
            ) : (
              <>
                <NativeSelect
                  aria-label="Jira project"
                  size="field"
                  className="w-full"
                  value={jiraProjectKey}
                  disabled={busy}
                  onChange={(event) => {
                    setJiraProjectKey(event.target.value);
                    setJiraEpicKey("");
                  }}
                >
                  <NativeSelectOption value="">No project selected</NativeSelectOption>
                  {jiraProjects.map((item) => (
                    <NativeSelectOption key={item.id} value={item.key}>
                      {item.name} ({item.key})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>

                {jiraProjectKey !== "" ? (
                  epicsQuery.isPending ? (
                    <p className="text-meta text-muted-foreground">Loading Jira epics…</p>
                  ) : epicsQuery.isError ? (
                    <p role="alert" className="text-meta text-destructive">
                      {failureWords(epicsQuery.error, "Couldn't load epics for this Jira project.")}
                    </p>
                  ) : (
                    <NativeSelect
                      aria-label="Jira epic"
                      size="field"
                      className="w-full"
                      value={jiraEpicKey}
                      disabled={busy}
                      onChange={(event) => setJiraEpicKey(event.target.value)}
                    >
                      <NativeSelectOption value="">
                        All epics in{" "}
                        {selectedProject?.name ?? mapping?.jiraProjectName ?? "this project"}
                      </NativeSelectOption>
                      {jiraEpics.map((epic) => (
                        <NativeSelectOption key={epic.id} value={epic.key}>
                          {epic.key} · {epic.summary}
                          {epic.statusName ? ` · ${epic.statusName}` : ""}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    disabled={busy || !selectedProject || !changed}
                    onClick={submit}
                  >
                    {save.isPending ? <Spinner aria-hidden /> : null}
                    {save.isPending ? "Saving…" : "Save Jira project"}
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
                {failureWords(save.error, "Mend couldn't save the Jira project.")}
              </p>
            ) : null}
            {remove.isError ? (
              <p role="alert" className="text-row text-destructive">
                {failureWords(remove.error, "Mend couldn't disconnect Jira from this project.")}
              </p>
            ) : null}
          </div>
        }
      />
    </SettingSection>
  );
}
