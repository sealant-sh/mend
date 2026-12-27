import { InlineAlert } from "@mend/ui/components/banner";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@mend/ui/components/ui/dropdown-menu";
import { toast } from "@mend/ui/components/ui/toast";
import { cn } from "@mend/ui/lib/utils";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { EllipsisIcon, PencilIcon, Trash2Icon } from "lucide-react";
import { useRef, useState } from "react";

import type { ProjectRepositoryDto } from "#/lib/api";
import { usePhone } from "#/lib/phone";
import {
  addFailure,
  GIT_ACCESS_NAMES,
  originWords,
  type RepositoryRequest,
  whereSessionsWork,
} from "#/lib/project-repositories";
import { readOnlyLine } from "#/lib/project-settings";
import { useTRPC } from "#/lib/trpc";
import { useProjectSettings } from "#/lib/use-project-settings";

import { AddRepository } from "./add-repository.tsx";
import { EditRepository } from "./edit-repository.tsx";
import { RemoveRepository } from "./remove-repository.tsx";
import { SettingsPage } from "./settings-page.tsx";

/**
 * Settings → a project → Repositories (Doop "Flow 1a · Repositories page"): the Git repositories
 * the project owns, one hairline row each. Whoever manages the project adds and edits them;
 * removing one asks what removing the project does, since it deletes everyone's worktrees of it.
 */
export function ProjectRepositoriesPage({ projectId }: { readonly projectId: string }) {
  const { detail, people } = useProjectSettings(projectId);
  const { project, capabilities } = detail;
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const repositories = useSuspenseQuery(
    trpc.projects.repositories.queryOptions({ id: projectId }),
  ).data;
  const [adding, setAdding] = useState(false);
  // Here rather than in the dialog, so a long clone goes on, and is told of, once it is closed.
  const add = useMutation(
    trpc.projects.addRepository.mutationOptions({
      onSuccess: async (added) => {
        await queryClient.invalidateQueries(
          trpc.projects.repositories.queryFilter({ id: projectId }),
        );
        setAdding(false);
        toast.add({ description: `${added.name} was added to ${project.name}.` });
      },
    }),
  );
  const start = (repository: RepositoryRequest) =>
    add.mutate({ id: projectId, repository: { ...repository } });
  const where = whereSessionsWork(project.name, repositories);
  return (
    <SettingsPage
      page="p-repositories"
      project={{ id: project.id, name: project.name }}
      intro={capabilities.manage ? where : `${where} ${readOnlyLine(people)}`}
    >
      <ul aria-label="Repositories" className="border-t border-border">
        {repositories.map((repository) => (
          <RepositoryRow
            key={repository.id}
            repository={repository}
            repositories={repositories}
            canEdit={capabilities.manage}
            canRemove={capabilities.remove}
            viewerId={people.viewerUserId}
          />
        ))}
      </ul>
      {capabilities.manage ? (
        <div className="mt-4.5 flex flex-col items-start gap-3 max-lg:px-4">
          <Button
            variant="secondary"
            size={phone ? "touch" : "sm"}
            className="max-lg:w-full"
            onClick={() => {
              if (!add.isPending) add.reset();
              setAdding(true);
            }}
          >
            {add.isPending ? "Adding a repository…" : "Add repository…"}
          </Button>
          {add.isError && !adding ? (
            <InlineAlert title="The repository wasn't added.">{addFailure(add.error)}</InlineAlert>
          ) : null}
        </div>
      ) : null}
      <AddRepository
        open={adding}
        onOpenChange={setAdding}
        project={project}
        repositories={repositories}
        add={add}
        onAdd={start}
      />
    </SettingsPage>
  );
}

function RepositoryRow({
  repository,
  repositories,
  canEdit,
  canRemove,
  viewerId,
}: {
  readonly repository: ProjectRepositoryDto;
  readonly repositories: ReadonlyArray<ProjectRepositoryDto>;
  readonly canEdit: boolean;
  readonly canRemove: boolean;
  readonly viewerId: string;
}) {
  const phone = usePhone();
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<"edit" | "remove" | null>(null);
  const only = repositories.length === 1;
  const install = repository.installCommand ?? repository.detectedInstallCommand;
  const close = () => setOpen(null);
  return (
    <li className="flex items-start gap-4 border-b border-border py-3 max-lg:px-4">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-baseline gap-x-2.5">
          <span className="font-medium">{repository.name}</span>
          <span
            className={cn(
              "min-w-0 text-meta break-all text-muted-foreground",
              repository.originUrl !== null && "font-mono",
            )}
          >
            {originWords(repository)}
          </span>
        </p>
        <p className="mt-0.5 text-row text-muted-foreground">
          Default branch <span className="font-mono text-meta">{repository.defaultBranch}</span>
          {" · "}
          {GIT_ACCESS_NAMES[repository.gitAuthMode]}
          {" · "}
          {install === null ? (
            "No install command"
          ) : (
            <span className="font-mono text-meta">{install}</span>
          )}
        </p>
      </div>
      {canEdit ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            ref={trigger}
            aria-label={`${repository.name}, actions`}
            className={cn(
              buttonVariants({ variant: "ghost", size: phone ? "icon-touch" : "icon-sm" }),
              "text-muted-foreground",
            )}
          >
            <EllipsisIcon aria-hidden />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" width="md">
            <DropdownMenuItem onClick={() => setOpen("edit")}>
              <PencilIcon aria-hidden />
              Edit repository…
            </DropdownMenuItem>
            {canRemove ? (
              <DropdownMenuItem
                variant="destructive"
                disabled={only}
                onClick={() => setOpen("remove")}
              >
                <Trash2Icon aria-hidden />
                <span className="flex min-w-0 flex-col">
                  Remove repository…
                  {only ? (
                    <span className="text-meta text-muted-foreground">
                      It is the only one. Remove the project instead.
                    </span>
                  ) : null}
                </span>
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      <EditRepository
        open={open === "edit"}
        repository={repository}
        repositories={repositories}
        onClose={close}
        finalFocus={trigger}
      />
      <RemoveRepository
        open={open === "remove"}
        repository={repository}
        repositories={repositories}
        viewerId={viewerId}
        onClose={close}
        finalFocus={trigger}
      />
    </li>
  );
}
