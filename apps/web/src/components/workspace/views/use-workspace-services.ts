import { WorktreeId } from "@mend/domain";
import { isLoopbackHostname } from "@mend/domain/workbench";
import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { useWorktreePreviews } from "#/lib/previews";
import { useTRPC } from "#/lib/trpc";
import {
  fileRecipes,
  readPreviews,
  shownService,
  workspaceServices,
  type WorkspaceService,
} from "#/lib/workspace-services";
import { workspaceRuns } from "#/lib/workspace-shells";

import type { ViewPlace } from "../views.tsx";
import { useWorkspaceShells } from "./use-workspace-shells.ts";

/**
 * The workspace's Services, the recipes its `.mend/mend.toml` declares, and its previews. Each read
 * is a cached query: the workbench events read the list and the previews again when a Service's
 * process starts, binds its port, is observed answering or ends, so the tab, its "+" item and the
 * view share them.
 */
export const useWorkspaceServices = (place: ViewPlace) => {
  const trpc = useTRPC();
  const workspace = useWorkspaceShells(place);
  const sessionIds = new Set(workspace.sessions.map((session) => session.id));
  const list = useQuery(trpc.services.list.queryOptions({ all: true }));
  const recipes = useQuery(trpc.sessions.recipes.queryOptions({ id: place.sessionId }));
  const previews = useWorktreePreviews(WorktreeId.make(place.worktreeId));
  const services = list.isPending || list.isError ? [] : workspaceServices(list.data, sessionIds);
  const offered = recipes.isPending || recipes.isError ? [] : fileRecipes(recipes.data, services);
  return {
    ...workspace,
    runs: workspaceRuns(workspace.sessions),
    list,
    services,
    recipes,
    offered,
    previewsRead: previews,
    previews: readPreviews(
      previews,
      place.sessionId,
      services,
      offered.map((recipe) => recipe.name),
    ),
  };
};

/**
 * The Service each workspace's Preview shows, by name, so its tab's port and its view agree. Kept
 * while the page is open; a new page shows the first web page that runs.
 */
const picks = new Map<string, string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const usePickedService = (worktreeId: string) => {
  const picked = useSyncExternalStore(
    subscribe,
    () => picks.get(worktreeId) ?? null,
    () => null,
  );
  const pick = (name: string) => {
    picks.set(worktreeId, name);
    for (const listener of listeners) listener();
  };
  return [picked, pick] as const;
};

/** The Service the place's Preview shows now. */
export const useShownService = (
  place: ViewPlace,
  services: ReadonlyArray<WorkspaceService>,
): WorkspaceService | null => shownService(services, usePickedService(place.worktreeId)[0]);

const noSubscription = () => () => {};

/**
 * Whether this page runs on the Mend host, where a loopback endpoint answers. The page's own
 * host says so; the server render keeps today's answer (yes) and the client corrects it.
 */
export const useOnMendHost = (): boolean =>
  useSyncExternalStore(
    noSubscription,
    () => isLoopbackHostname(window.location.hostname),
    () => true,
  );
