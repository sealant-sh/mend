import {
  SENTRY_PROJECTS_MAX,
  type SentryProjectMapping,
  type SentryProjectMappingInput,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@mend/ui/components/ui/combobox";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { Switch } from "@mend/ui/components/ui/switch";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { useId } from "react";

import type { ProjectDto } from "#/lib/api";
import { usePhone } from "#/lib/phone";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { SettingRow, SettingSection } from "./setting-row.tsx";
import { settingsLink } from "./settings-links.tsx";

const NOT_MAPPED: SentryProjectMappingInput = {
  sentryProjectSlugs: [],
  environment: null,
  runtimeHealthEnabled: true,
};

const DESCRIPTION =
  "Which Sentry projects this project's sessions start from when they use the sentry MCP server.";

/**
 * Settings → a project → General → Sentry (Doop "S3"): the Sentry projects that report on this
 * project's code, their environment, and whether its Feature map shows their health. This is those
 * settings' one home (docs/adr/0025). Each change saves at once.
 */
export function ProjectSentrySection({
  project,
  canChange,
}: {
  readonly project: ProjectDto;
  readonly canChange: boolean;
}) {
  const trpc = useTRPC();
  const { organizationName } = useViewer();
  const saved = useQuery(trpc.sentry.projectMapping.queryOptions({ projectId: project.id }));

  if (saved.isPending) {
    return (
      <SettingSection title="Sentry" description={DESCRIPTION}>
        <SettingRow
          label="Sentry projects"
          control={<span className="text-row text-muted-foreground">Loading…</span>}
        />
      </SettingSection>
    );
  }
  if (saved.isError) {
    return (
      <SettingSection title="Sentry" description={DESCRIPTION}>
        <SettingRow
          label="Sentry projects"
          description={failureWords(
            saved.error,
            "Mend couldn't read this project's Sentry settings.",
          )}
          control={
            <Button type="button" variant="outline" onClick={() => void saved.refetch()}>
              Try again
            </Button>
          }
        />
      </SettingSection>
    );
  }
  const { connection, mapping } = saved.data;
  if (connection === null) {
    return (
      <SettingSection title="Sentry" description={DESCRIPTION}>
        <SettingRow
          label="Sentry projects"
          description={
            <>
              {organizationName} hasn't connected Sentry yet. An owner connects it in{" "}
              <Link {...settingsLink("o-integrations")} className="underline underline-offset-2">
                Organization → Integrations
              </Link>
              .
            </>
          }
          control={<span className="text-row text-muted-foreground">Not connected</span>}
        />
      </SettingSection>
    );
  }
  return (
    <SettingSection title="Sentry" description={DESCRIPTION}>
      {canChange ? (
        <EditableRows project={project} mapping={mapping} />
      ) : (
        <ReadOnlyRows mapping={mapping ?? NOT_MAPPED} />
      )}
    </SettingSection>
  );
}

const PROJECTS_LINE = "The Sentry projects that report errors and traces for this code.";
const ENVIRONMENT_LINE = "The environment sessions start from.";
const HEALTH_LINE =
  "Show unresolved issues, failing routes and slow queries beside features, endpoints and queries. The Feature map starts reading Sentry in a later release.";

function ReadOnlyRows({ mapping }: { readonly mapping: SentryProjectMappingInput }) {
  const none = mapping.sentryProjectSlugs.length === 0;
  return (
    <>
      <SettingRow
        layout="stack"
        label="Sentry projects"
        description={PROJECTS_LINE}
        control={
          <span className="font-mono text-sm break-all">
            {none ? (
              <span className="font-sans text-muted-foreground">None</span>
            ) : (
              mapping.sentryProjectSlugs.join(", ")
            )}
          </span>
        }
      />
      <SettingRow
        layout="stack"
        label="Environment"
        description={ENVIRONMENT_LINE}
        control={<span className="text-row">{mapping.environment ?? "All environments"}</span>}
      />
      <SettingRow
        label="Runtime health on the Feature map"
        description={HEALTH_LINE}
        control={
          <span className="text-row">{mapping.runtimeHealthEnabled && !none ? "On" : "Off"}</span>
        }
      />
    </>
  );
}

function EditableRows({
  project,
  mapping,
}: {
  readonly project: ProjectDto;
  readonly mapping: SentryProjectMapping | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const id = useId();
  const projects = useQuery({ ...trpc.sentry.projects.queryOptions(), retry: false });
  const environments = useQuery({ ...trpc.sentry.environments.queryOptions(), retry: false });
  const save = useMutation(
    trpc.sentry.saveProjectMapping.mutationOptions({
      onSuccess: () =>
        Promise.all([
          queryClient.invalidateQueries(
            trpc.sentry.projectMapping.queryFilter({ projectId: project.id }),
          ),
          queryClient.invalidateQueries(trpc.organization.audit.pathFilter()),
        ]),
    }),
  );
  // A change shows as chosen while it saves; a failed one goes back to what is saved.
  const shown: SentryProjectMappingInput = save.isPending
    ? save.variables
    : (mapping ?? NOT_MAPPED);
  const slugs = shown.sentryProjectSlugs;
  const change = (part: Partial<SentryProjectMappingInput>) =>
    save.mutate({
      projectId: project.id,
      sentryProjectSlugs: slugs,
      environment: shown.environment,
      runtimeHealthEnabled: shown.runtimeHealthEnabled,
      ...part,
    });

  // What is chosen stays offered even when Sentry no longer lists it, so it can be taken away.
  const offered = [
    ...new Set([
      ...(projects.status === "success" ? projects.data.projects.map(({ slug }) => slug) : []),
      ...slugs,
    ]),
  ];
  const environmentNames = [
    ...new Set([
      ...(environments.status === "success" ? environments.data.environments : []),
      ...(shown.environment === null ? [] : [shown.environment]),
    ]),
  ];
  const full = slugs.length >= SENTRY_PROJECTS_MAX;

  return (
    <>
      <SettingRow
        layout="stack"
        label="Sentry projects"
        description={PROJECTS_LINE}
        note={
          projects.isError ? (
            <Unread
              words={failureWords(projects.error, "Mend couldn't list the Sentry projects.")}
              onRetry={() => void projects.refetch()}
            />
          ) : null
        }
        control={
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5 max-lg:justify-start">
            {slugs.map((slug) => (
              <span
                key={slug}
                className="flex min-w-0 items-center gap-1 rounded-md bg-muted py-0.5 pr-0.5 pl-2 font-mono text-meta"
              >
                <span className="min-w-0 break-all">{slug}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size={phone ? "icon-touch" : "icon-xs"}
                  aria-label={`Remove ${slug}`}
                  disabled={save.isPending}
                  onClick={() => change({ sentryProjectSlugs: slugs.filter((s) => s !== slug) })}
                >
                  <XIcon aria-hidden />
                </Button>
              </span>
            ))}
            <Combobox
              multiple
              items={offered}
              value={[...slugs]}
              onValueChange={(next: ReadonlyArray<string>) => change({ sentryProjectSlugs: next })}
            >
              <ComboboxTrigger
                aria-label="Add a Sentry project"
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size={phone ? "touch" : "sm"}
                    disabled={save.isPending || projects.status !== "success"}
                  />
                }
              >
                {projects.isPending ? "Loading projects…" : "Add project…"}
              </ComboboxTrigger>
              <ComboboxContent align="end" className="w-72">
                <ComboboxInput
                  showTrigger={false}
                  aria-label="Find a Sentry project"
                  placeholder="Find a project"
                />
                <ComboboxEmpty>No Sentry project matches</ComboboxEmpty>
                <ComboboxList>
                  {(slug: string) => (
                    <ComboboxItem
                      key={slug}
                      value={slug}
                      disabled={full && !slugs.includes(slug)}
                      className="font-mono max-lg:min-h-11"
                    >
                      {slug}
                    </ComboboxItem>
                  )}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
          </div>
        }
      />
      <SettingRow
        layout="stack"
        label="Environment"
        labelFor={`${id}-environment`}
        description={ENVIRONMENT_LINE}
        note={
          environments.isError ? (
            <Unread
              words={failureWords(
                environments.error,
                "Mend couldn't list the Sentry environments.",
              )}
              onRetry={() => void environments.refetch()}
            />
          ) : null
        }
        control={
          <NativeSelect
            id={`${id}-environment`}
            size="field"
            className="max-w-full"
            value={shown.environment ?? ""}
            disabled={save.isPending || environments.isPending}
            onChange={(event) =>
              change({ environment: event.target.value === "" ? null : event.target.value })
            }
          >
            <NativeSelectOption value="">All environments</NativeSelectOption>
            {environmentNames.map((name) => (
              <NativeSelectOption key={name} value={name}>
                {name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        }
      />
      <SettingRow
        label="Runtime health on the Feature map"
        labelFor={`${id}-health`}
        description={
          slugs.length === 0 ? `${HEALTH_LINE} Add a Sentry project first.` : HEALTH_LINE
        }
        control={
          <Switch
            id={`${id}-health`}
            checked={slugs.length > 0 && shown.runtimeHealthEnabled}
            disabled={save.isPending || slugs.length === 0}
            onCheckedChange={(runtimeHealthEnabled) => change({ runtimeHealthEnabled })}
          />
        }
      />
      {save.isError ? (
        <p role="alert" className="py-2 text-row text-destructive max-lg:px-4">
          {failureWords(save.error, "Mend couldn't save this project's Sentry settings.")}
        </p>
      ) : null}
    </>
  );
}

function Unread({ words, onRetry }: { readonly words: string; readonly onRetry: () => void }) {
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span role="alert" className="text-destructive">
        {words}
      </span>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </span>
  );
}
