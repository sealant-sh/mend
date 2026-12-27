import { repositoryNameIssue, repositoryNameOf } from "@mend/domain/workbench";
import { InlineAlert } from "@mend/ui/components/banner";
import { Segmented } from "@mend/ui/components/segmented";
import { Button } from "@mend/ui/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@mend/ui/components/ui/field";
import { Input } from "@mend/ui/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@mend/ui/components/ui/native-select";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { adoptionProgressOptions } from "#/lib/adoptions";
import type { ProjectDto, ProjectRepositoryDto } from "#/lib/api";
import { cloneWords } from "#/lib/clone-state";
import { usePhone } from "#/lib/phone";
import { addFailure, type RepositoryRequest, inUseWords } from "#/lib/project-repositories";
import { sourceIssue } from "#/lib/projects";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";
import { useViewer } from "#/lib/use-viewer";

import { Overlay } from "../projects/overlay.tsx";
import { RepositoryAddressField } from "../projects/repository-address.tsx";

type Source = "url" | "project";

/** The add as the page runs it: what it was asked for, and how it stands. */
interface Adding {
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly error: unknown;
  readonly variables:
    | { readonly repository: { readonly adoptionId?: string | undefined } }
    | undefined;
}

/**
 * Add repository… (Doop "Flow 1b · Add repository from a URL", "Flow 1c · Add repository from
 * another project"). Closing it while Mend clones leaves the clone running on the page. The
 * directory name follows the source until someone types one.
 */
export function AddRepository({
  open,
  onOpenChange,
  project,
  repositories,
  add,
  onAdd,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly project: ProjectDto;
  readonly repositories: ReadonlyArray<ProjectRepositoryDto>;
  readonly add: Adding;
  readonly onAdd: (repository: RepositoryRequest) => void;
}) {
  const form = useId();
  const phone = usePhone();
  const { organizationName } = useViewer();
  const [source, setSource] = useState<Source>("url");
  const size = phone ? "touch" : "default";
  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      title="Add repository"
      description={
        source === "url"
          ? `Mend clones the repository and keeps it with ${project.name}.`
          : `Copy a repository from a project you can already see in ${organizationName}.`
      }
      size="md"
      footer={
        <>
          <Button variant="secondary" size={size} onClick={() => onOpenChange(false)}>
            {add.isPending ? "Close" : "Cancel"}
          </Button>
          <Button type="submit" form={form} size={size} disabled={add.isPending}>
            {add.isPending ? "Adding…" : "Add repository"}
          </Button>
        </>
      }
    >
      <Segmented
        aria-label="Where the repository comes from"
        size={size}
        value={source}
        disabled={add.isPending}
        onValueChange={setSource}
        options={[
          { value: "url", label: "From a URL" },
          { value: "project", label: "From another project" },
        ]}
        // Each choice is as wide as its words, which differ in length.
        className="*:flex-auto max-lg:w-full"
      />
      {source === "url" ? (
        <FromUrl
          form={form}
          project={project}
          taken={repositories.map(({ name }) => name)}
          first={repositories[0]?.name}
          onAdd={onAdd}
          phone={phone}
        />
      ) : (
        <FromProject
          form={form}
          project={project}
          taken={repositories.map(({ name }) => name)}
          organizationName={organizationName}
          onAdd={onAdd}
          phone={phone}
        />
      )}
      {add.isPending ? <CloneProgress id={add.variables?.repository.adoptionId ?? null} /> : null}
      {add.isError ? (
        <InlineAlert size={size} title="The repository wasn't added.">
          {addFailure(add.error)}
        </InlineAlert>
      ) : null}
    </Overlay>
  );
}

/** How far the clone got, in git's own steps; a copy inside the store has none to show. */
function CloneProgress({ id }: { readonly id: string | null }) {
  const trpc = useTRPC();
  const progress = useQuery({
    ...adoptionProgressOptions(trpc, id ?? ""),
    // The first read can reach the server before the clone does.
    retry: 3,
    retryDelay: 1_000,
    enabled: id !== null,
  });
  const words =
    id === null
      ? "Copying the repository"
      : cloneWords(progress.isPending || progress.isError ? null : progress.data);
  return (
    <p role="status" className="text-row text-muted-foreground">
      {words}…
    </p>
  );
}

function FromUrl({
  form,
  project,
  taken,
  first,
  onAdd,
  phone,
}: {
  readonly form: string;
  readonly project: ProjectDto;
  readonly taken: ReadonlyArray<string>;
  readonly first: string | undefined;
  readonly onAdd: (repository: RepositoryRequest) => void;
  readonly phone: boolean;
}) {
  const [address, setAddress] = useState("");
  const [typed, setTyped] = useState<string | null>(null);
  // A problem shows once the field looks finished: after a blur, or a try to add.
  const [touched, setTouched] = useState(false);
  const url = address.trim();
  const issue = url === "" ? "Paste the repository's URL." : sourceIssue(url);
  const name = typed ?? (issue === null ? repositoryNameOf(url, project.name) : "");
  const nameProblem = repositoryNameIssue(name.trim(), taken);
  return (
    <form
      id={form}
      noValidate
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        setTouched(true);
        if (issue !== null || nameProblem !== null) return;
        onAdd({
          source: { from: "url", url },
          name: name.trim(),
          adoptionId: crypto.randomUUID(),
        });
      }}
    >
      <RepositoryAddressField
        label="Repository URL"
        value={address}
        onChange={setAddress}
        onBlur={() => setTouched(url !== "")}
        issue={issue}
        showIssue={touched}
        touch={phone}
      />
      <NameField
        value={name}
        onChange={setTyped}
        problem={typed !== null || (touched && issue === null) ? nameProblem : null}
        phone={phone}
      />
      {first === undefined ? null : (
        <InlineAlert tone="info" size={phone ? "touch" : "default"}>
          Every new worktree in {project.name} gets a checkout of it beside {first}. A worktree you
          have now gets one the next time a session starts in it.
        </InlineAlert>
      )}
    </form>
  );
}

function FromProject({
  form,
  project,
  taken,
  organizationName,
  onAdd,
  phone,
}: {
  readonly form: string;
  readonly project: ProjectDto;
  readonly taken: ReadonlyArray<string>;
  readonly organizationName: string;
  readonly onAdd: (repository: RepositoryRequest) => void;
  readonly phone: boolean;
}) {
  const ids = useId();
  const trpc = useTRPC();
  const projects = useQuery(trpc.projects.list.queryOptions());
  const [picked, setPicked] = useState<string | null>(null);
  const [pickedRepository, setPickedRepository] = useState<string | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const others =
    projects.isPending || projects.isError
      ? []
      : projects.data.filter((other) => other.id !== project.id);
  const from = others.find((other) => other.id === picked) ?? null;
  const theirs = useQuery({
    ...trpc.projects.repositories.queryOptions({ id: from?.id ?? "" }),
    enabled: from !== null,
  });
  const choices = theirs.isPending || theirs.isError ? [] : theirs.data;
  const repository =
    choices.find((choice) => choice.id === pickedRepository) ??
    (choices.length === 1 ? choices[0] : undefined);
  const name = typed ?? repository?.name ?? "";
  const nameProblem = repository === undefined ? null : repositoryNameIssue(name.trim(), taken);
  // The copy takes its source's name, so the field is only there when that name can't be used.
  const asksName =
    repository !== undefined &&
    (typed !== null || repositoryNameIssue(repository.name, taken) !== null);
  const missing =
    from === null
      ? "Choose a project."
      : repository === undefined && choices.length > 1
        ? "Choose one of its repositories."
        : null;
  if (projects.isError)
    return (
      <InlineAlert
        actions={
          <Button variant="secondary" size="sm" onClick={() => void projects.refetch()}>
            Try again
          </Button>
        }
      >
        {failureWords(projects.error, "Mend couldn't read your projects.")}
      </InlineAlert>
    );
  if (projects.isPending)
    return (
      <p role="status" className="text-row text-muted-foreground">
        Reading your projects…
      </p>
    );
  if (others.length === 0)
    return (
      <p className="text-row text-muted-foreground">
        You can see no other project in {organizationName}. Add the repository from its URL instead.
      </p>
    );
  return (
    <form
      id={form}
      noValidate
      className="flex min-w-0 flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        setTried(true);
        if (from === null || repository === undefined || nameProblem !== null) return;
        onAdd({
          source: { from: "project", projectId: from.id, repositoryId: repository.id },
          name: name.trim(),
        });
      }}
    >
      <Field data-invalid={tried && from === null ? true : undefined}>
        <FieldLabel htmlFor={`${ids}-project`}>Project</FieldLabel>
        <NativeSelect
          id={`${ids}-project`}
          size="field"
          className="w-full"
          value={picked ?? ""}
          onChange={(event) => {
            setPicked(event.target.value);
            setPickedRepository(null);
            setTyped(null);
          }}
        >
          <NativeSelectOption value="" disabled>
            Choose a project
          </NativeSelectOption>
          {others.map((other) => (
            <NativeSelectOption key={other.id} value={other.id}>
              {other.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        {tried && from === null ? (
          <FieldError>{missing}</FieldError>
        ) : from === null ? null : (
          <FieldDescription>
            {theirs.isPending
              ? "Reading the project…"
              : theirs.isError
                ? failureWords(theirs.error, "Mend couldn't read its repositories.")
                : inUseWords(theirs.data)}
          </FieldDescription>
        )}
      </Field>
      {choices.length > 1 ? (
        <Field data-invalid={tried && repository === undefined ? true : undefined}>
          <FieldLabel htmlFor={`${ids}-repository`}>Repository</FieldLabel>
          <NativeSelect
            id={`${ids}-repository`}
            size="field"
            className="w-full"
            value={pickedRepository ?? ""}
            onChange={(event) => {
              setPickedRepository(event.target.value);
              setTyped(null);
            }}
          >
            <NativeSelectOption value="" disabled>
              Choose a repository
            </NativeSelectOption>
            {choices.map((choice) => (
              <NativeSelectOption key={choice.id} value={choice.id}>
                {choice.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          {tried && repository === undefined ? <FieldError>{missing}</FieldError> : null}
        </Field>
      ) : null}
      {asksName ? (
        <NameField value={name} onChange={setTyped} problem={nameProblem} phone={phone} />
      ) : null}
      {from === null ? null : (
        <InlineAlert tone="info" size={phone ? "touch" : "default"}>
          {from.name} keeps its sessions, worktrees and settings. Open changes there stay there.
          Remove the project yourself when you no longer need it.
          {from.visibility === "private" && project.visibility === "shared"
            ? ` Everyone in ${organizationName} can read the copy, because ${project.name} is shared.`
            : null}
        </InlineAlert>
      )}
    </form>
  );
}

/** The repository's directory in a workspace: its name in the project. */
export function NameField({
  value,
  onChange,
  problem,
  phone,
}: {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly problem: string | null;
  readonly phone: boolean;
}) {
  const id = useId();
  return (
    <Field data-invalid={problem === null ? undefined : true}>
      <FieldLabel htmlFor={id}>Directory name</FieldLabel>
      <Input
        id={id}
        value={value}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={problem === null ? undefined : true}
        className={cn("font-mono", phone && "h-11")}
        onChange={(event) => onChange(event.target.value)}
      />
      {problem === null ? null : <FieldError>{problem}</FieldError>}
    </Field>
  );
}
