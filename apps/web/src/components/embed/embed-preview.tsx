import { WorktreeId } from "@mend/domain";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";

import { QueryError } from "#/components/route-screens";
import type { ViewPlace } from "#/components/workspace/views";
import type { ServiceRecipeDto } from "#/lib/api";
import { useWorktreePreviews } from "#/lib/previews";
import { failureWords } from "#/lib/refusal";
import { useTRPC, useTRPCClient } from "#/lib/trpc";
import { useSecond } from "#/lib/use-second";
import {
  fileRecipes,
  portText,
  previewLines,
  readPreviews,
  serviceOpen,
  type WorkspaceService,
  workspaceServices,
} from "#/lib/workspace-services";

/**
 * The Preview tab inside another tool's frame (docs/adr/0031). The running app can't show here:
 * it would be a frame inside this frame, under another site, where its sign-in never reaches it.
 * So the tab says what each Service is doing, in the words every surface uses, opens each preview
 * in the browser, and starts, restarts and stops the session's Services under the usual rules.
 */
export function EmbedPreview({ place }: { readonly place: ViewPlace }) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const queryClient = useQueryClient();
  const now = useSecond();
  const list = useQuery(trpc.services.list.queryOptions({ all: true }));
  const recipes = useQuery(trpc.sessions.recipes.queryOptions({ id: place.sessionId }));
  const previewsRead = useWorktreePreviews(WorktreeId.make(place.worktreeId));

  const settle = () =>
    Promise.all([
      queryClient.invalidateQueries(trpc.services.list.pathFilter()),
      queryClient.invalidateQueries(trpc.worktrees.previews.pathFilter()),
    ]);
  const start = useMutation({
    mutationFn: (recipe: ServiceRecipeDto) =>
      client.sessions.runServiceRecipe.mutate({ id: place.sessionId, name: recipe.name }),
    onSettled: settle,
  });
  const restart = useMutation({
    mutationFn: (service: WorkspaceService) =>
      client.services.restart.mutate({ id: service.view.service.id }),
    onSettled: settle,
  });
  const stop = useMutation({
    mutationFn: (service: WorkspaceService) =>
      client.services.stop.mutate({ id: service.view.service.id }),
    onSettled: settle,
  });

  if (list.isError)
    return (
      <div className="p-4">
        <QueryError
          error={list.error}
          retry={() => void list.refetch()}
          retrying={list.isFetching}
        />
      </div>
    );
  if (list.isPending)
    return (
      <p role="status" className="p-4 text-row text-muted-foreground">
        Reading the session's Services…
      </p>
    );

  const services = workspaceServices(list.data, new Set([place.sessionId]));
  const offered = recipes.isPending || recipes.isError ? [] : fileRecipes(recipes.data, services);
  const previews = readPreviews(
    previewsRead,
    place.sessionId,
    services,
    offered.map((recipe) => recipe.name),
  );
  const failure = start.isError
    ? failureWords(start.error, "The Service didn't start. Try again.")
    : restart.isError
      ? failureWords(restart.error, "The Service didn't restart. Try again.")
      : stop.isError
        ? failureWords(stop.error, "The Service didn't stop. Try again.")
        : null;

  if (services.length === 0 && offered.length === 0)
    return (
      <p className="p-4 text-row text-muted-foreground">
        This session has no Services yet. A Service the agent starts, or one in .mend/mend.toml,
        shows here.
      </p>
    );

  return (
    <div className="grid content-start gap-0 overflow-y-auto">
      <p className="border-b px-4 py-3 text-meta text-muted-foreground">
        A preview opens in your browser, where you're signed in to Mend.
      </p>
      {failure === null ? null : (
        <p role="alert" className="border-b px-4 py-3 text-meta text-destructive">
          {failure}
        </p>
      )}
      <ul className="grid">
        {services.map((service) => {
          const open = serviceOpen(service, previews, false);
          const lines = previewLines(previews, service, now);
          return (
            <li key={service.id} className="grid gap-1.5 border-b px-4 py-3">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-row font-medium">{service.name}</span>
                <span className="font-mono text-2xs text-muted-foreground">
                  {portText(service.port, service.udp)}
                </span>
                <span className="text-meta text-muted-foreground">{service.state.word}</span>
              </div>
              {service.command === null ? null : (
                <p className="truncate font-mono text-2xs text-muted-foreground">
                  {service.command}
                </p>
              )}
              {lines.map((line) => (
                <p key={line} className="font-mono text-2xs text-muted-foreground">
                  {line}
                </p>
              ))}
              <div className="flex flex-wrap gap-2 pt-1">
                {open._tag === "Open" ? (
                  // A plain link: the tool decides where it opens (bb sends it to the browser).
                  <a
                    href={open.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={buttonVariants({ variant: "outline", size: "sm" })}
                  >
                    Open preview
                    <ArrowUpRightIcon aria-hidden data-icon="inline-end" />
                  </a>
                ) : null}
                {service.live ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={restart.isPending}
                      onClick={() => restart.mutate(service)}
                    >
                      {restart.isPending && restart.variables.id === service.id
                        ? "Restarting…"
                        : "Restart"}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={stop.isPending}
                      onClick={() => stop.mutate(service)}
                    >
                      {stop.isPending && stop.variables.id === service.id ? "Stopping…" : "Stop"}
                    </Button>
                  </>
                ) : null}
              </div>
              {open._tag === "None" && open.why !== null ? (
                <p className="text-meta text-muted-foreground">{open.why}</p>
              ) : null}
            </li>
          );
        })}
        {offered.map((recipe) => (
          <li key={recipe.name} className="flex flex-wrap items-center gap-2 border-b px-4 py-3">
            <span className="text-row font-medium">{recipe.name}</span>
            <span className="text-meta text-muted-foreground">Not started</span>
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              disabled={start.isPending}
              onClick={() => start.mutate(recipe)}
            >
              {start.isPending && start.variables.name === recipe.name ? "Starting…" : "Start"}
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
