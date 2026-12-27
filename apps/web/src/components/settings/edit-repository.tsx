import { repositoryNameIssue } from "@mend/domain/workbench";
import { InlineAlert } from "@mend/ui/components/banner";
import { Segmented } from "@mend/ui/components/segmented";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useId, useState } from "react";

import type { ProjectRepositoryDto } from "#/lib/api";
import { usePhone } from "#/lib/phone";
import { changeOf, GIT_ACCESS_NAMES, type RepositoryDraft } from "#/lib/project-repositories";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";

import { Overlay } from "../projects/overlay.tsx";
import { NameField } from "./add-repository.tsx";

/**
 * Edit repository…: its directory name, default branch, Git access and install command, saved
 * together. The form starts from the saved values each time it opens.
 */
export function EditRepository({
  open,
  repository,
  repositories,
  onClose,
  finalFocus,
}: {
  readonly open: boolean;
  readonly repository: ProjectRepositoryDto;
  readonly repositories: ReadonlyArray<ProjectRepositoryDto>;
  readonly onClose: () => void;
  readonly finalFocus: RefObject<HTMLElement | null>;
}) {
  const form = useId();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const size = phone ? "touch" : "default";
  const update = useMutation(
    trpc.projects.updateRepository.mutationOptions({
      onSuccess: async (saved) => {
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.projects.repositories.queryFilter({ id: saved.projectId }),
          ),
          // The first repository's settings are the project's too.
          queryClient.invalidateQueries(trpc.projects.detail.queryFilter({ id: saved.projectId })),
        ]);
        toast.add({ description: `${saved.name} was saved.` });
        onClose();
      },
    }),
  );
  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (next || update.isPending) return;
        update.reset();
        onClose();
      }}
      title={`Edit ${repository.name}`}
      size="md"
      finalFocus={finalFocus}
      footer={
        <>
          <Button
            variant="secondary"
            size={size}
            disabled={update.isPending}
            onClick={() => {
              update.reset();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={form} size={size} disabled={update.isPending}>
            {update.isPending ? "Saving…" : "Save"}
          </Button>
        </>
      }
    >
      <EditForm
        form={form}
        repository={repository}
        taken={repositories.filter(({ id }) => id !== repository.id).map(({ name }) => name)}
        phone={phone}
        onSave={(draft) => {
          const change = changeOf(repository, draft);
          if (change === null) onClose();
          else update.mutate({ id: repository.projectId, repositoryId: repository.id, change });
        }}
      />
      {update.isError ? (
        <InlineAlert size={size} title={`${repository.name} wasn't saved.`}>
          {failureWords(update.error, "Mend didn't answer. Try again.")}
        </InlineAlert>
      ) : null}
    </Overlay>
  );
}

function EditForm({
  form,
  repository,
  taken,
  phone,
  onSave,
}: {
  readonly form: string;
  readonly repository: ProjectRepositoryDto;
  readonly taken: ReadonlyArray<string>;
  readonly phone: boolean;
  readonly onSave: (draft: RepositoryDraft) => void;
}) {
  const ids = useId();
  const trpc = useTRPC();
  const branches = useQuery(
    trpc.projects.repositoryBranches.queryOptions({
      id: repository.projectId,
      repositoryId: repository.id,
    }),
  );
  const [draft, setDraft] = useState<RepositoryDraft>({
    name: repository.name,
    defaultBranch: repository.defaultBranch,
    gitAuthMode: repository.gitAuthMode,
    installCommand: repository.installCommand ?? "",
  });
  const nameProblem = repositoryNameIssue(draft.name.trim(), taken);
  // The branch it has now is always a choice, read or not.
  const names = new Set([
    repository.defaultBranch,
    ...(branches.isPending || branches.isError ? [] : branches.data.map(({ name }) => name)),
  ]);
  return (
    <form
      id={form}
      noValidate
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (nameProblem === null) onSave(draft);
      }}
    >
      <NameField
        value={draft.name}
        onChange={(name) => setDraft({ ...draft, name })}
        problem={nameProblem}
        phone={phone}
      />
      <Field>
        <FieldLabel htmlFor={`${ids}-branch`}>Default branch</FieldLabel>
        <NativeSelect
          id={`${ids}-branch`}
          size="field"
          className="w-full [&_select]:font-mono"
          value={draft.defaultBranch}
          onChange={(event) => setDraft({ ...draft, defaultBranch: event.target.value })}
        >
          {[...names].map((name) => (
            <NativeSelectOption key={name} value={name}>
              {name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <FieldDescription>
          {branches.isPending
            ? "Reading its branches…"
            : branches.isError
              ? failureWords(branches.error, "Mend couldn't read its branches.")
              : "New worktrees start from this branch."}
        </FieldDescription>
      </Field>
      <Field>
        <FieldLabel id={`${ids}-access`}>Git access</FieldLabel>
        <Segmented
          aria-label="Git access"
          size={phone ? "touch" : "default"}
          value={draft.gitAuthMode}
          onValueChange={(gitAuthMode) => setDraft({ ...draft, gitAuthMode })}
          options={[
            { value: "mend-key", label: GIT_ACCESS_NAMES["mend-key"] },
            { value: "bridge", label: GIT_ACCESS_NAMES.bridge },
          ]}
          className="max-lg:w-full max-lg:*:flex-1"
        />
      </Field>
      <Field>
        <FieldLabel htmlFor={`${ids}-install`}>Install command</FieldLabel>
        <Input
          id={`${ids}-install`}
          value={draft.installCommand}
          autoComplete="off"
          spellCheck={false}
          placeholder={repository.detectedInstallCommand ?? ""}
          className={cn("font-mono", phone && "h-11")}
          onChange={(event) => setDraft({ ...draft, installCommand: event.target.value })}
        />
        <FieldDescription>
          {repository.detectedInstallCommand === null
            ? "Mend found no lockfile it knows, so it installs nothing unless you give a command."
            : `Leave it empty to run ${repository.detectedInstallCommand}, from the lockfile.`}
        </FieldDescription>
      </Field>
    </form>
  );
}
