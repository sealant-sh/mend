import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { toast } from "@mend/ui/components/ui/toast";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RefObject } from "react";

import type { ProjectRepositoryDto } from "#/lib/api";
import { usePhone } from "#/lib/phone";
import {
  forceWords,
  removalWords,
  removedWords,
  repositoryRefusalOf,
} from "#/lib/project-repositories";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";

import { Overlay } from "../projects/overlay.tsx";

/**
 * Remove repository…: asks first, saying what goes with it. A refusal turns the dialog into "Not
 * removed" with one line per running session and unlanded change, by worktree, and offers to drop
 * the changes only when the server says force lifts every one.
 */
export function RemoveRepository({
  open,
  repository,
  repositories,
  viewerId,
  onClose,
  finalFocus,
}: {
  readonly open: boolean;
  readonly repository: ProjectRepositoryDto;
  readonly repositories: ReadonlyArray<ProjectRepositoryDto>;
  readonly viewerId: string;
  readonly onClose: () => void;
  readonly finalFocus: RefObject<HTMLElement | null>;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const phone = usePhone();
  const size = phone ? "touch" : "default";
  const remove = useMutation(
    trpc.projects.removeRepository.mutationOptions({
      onSuccess: async (report) => {
        toast.add({ description: removedWords(report) });
        // Its worktrees and their sessions went with it, wherever they are listed.
        await Promise.all([
          queryClient.invalidateQueries(trpc.projects.pathFilter()),
          queryClient.invalidateQueries(trpc.worktrees.pathFilter()),
          queryClient.invalidateQueries(trpc.sessions.pathFilter()),
        ]);
      },
    }),
  );
  const refusal = remove.isError ? repositoryRefusalOf(remove.error, viewerId) : null;
  const close = () => {
    if (remove.isPending) return;
    remove.reset();
    onClose();
  };
  const run = (force: boolean) =>
    remove.mutate(
      { id: repository.projectId, repositoryId: repository.id, force },
      { onSuccess: onClose },
    );
  if (refusal !== null)
    return (
      <Overlay
        open={open}
        onOpenChange={(next) => {
          if (!next) close();
        }}
        title="Not removed"
        description={
          refusal.forceable
            ? `${repository.name} is still in the project. These changes would be lost with it:`
            : `${repository.name} is still in the project, because work in its worktrees isn't finished:`
        }
        size="md"
        finalFocus={finalFocus}
        footer={
          <>
            <Button variant="secondary" size={size} onClick={close}>
              {/* Short beside the longer button, so both fit a phone. */}
              {phone && refusal.forceable ? "Keep" : "Keep repository"}
            </Button>
            {refusal.forceable ? (
              <Button variant="destructive" size={size} onClick={() => run(true)}>
                {forceWords(refusal.dropped)}
              </Button>
            ) : null}
          </>
        }
      >
        <ul aria-label="What keeps it" className="min-h-0 overflow-y-auto border-y">
          {refusal.blockers.map((blocker) => (
            <li key={blocker.key} className="border-b py-2.5 last:border-b-0">
              {blocker.worktree === null ? null : (
                <p className="font-mono text-meta">{blocker.worktree}</p>
              )}
              <p className="text-row text-pretty break-words text-muted-foreground">
                {blocker.line}
              </p>
            </li>
          ))}
        </ul>
      </Overlay>
    );
  return (
    <Overlay
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={`Remove ${repository.name}?`}
      description={removalWords(repository, repositories)}
      size="sm"
      finalFocus={finalFocus}
      footer={
        <>
          <Button variant="secondary" size={size} disabled={remove.isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            size={size}
            disabled={remove.isPending}
            onClick={() => run(false)}
          >
            {remove.isPending ? "Removing…" : "Remove repository"}
          </Button>
        </>
      }
    >
      {remove.isError ? (
        <InlineAlert size={size} title={`${repository.name} wasn't removed.`}>
          {failureWords(remove.error, "Mend didn't answer. Try again.")}
        </InlineAlert>
      ) : null}
    </Overlay>
  );
}
