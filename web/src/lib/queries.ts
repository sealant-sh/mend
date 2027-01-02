import { queryOptions } from "@tanstack/react-query";

import type { Failure, Result } from "#/api/client.ts";
import { agentModels, getOrg, listGitLogins, listLogins, listProjects } from "#/api/routes.ts";

import { ApiFailure } from "./session.ts";

/** A read of the API as a query: its data, or an `ApiFailure` the page shows in its own words. */
export const read = async <T>(p: Promise<Result<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new ApiFailure(r.failure);
  return r.data;
};

/** The failure a query threw, as the API's, or no answer at all. */
export const failureOf = (error: unknown): Failure => (error instanceof ApiFailure ? error.failure : { kind: "unreachable" });

export const loginsQuery = () => queryOptions({ queryKey: ["logins"], queryFn: () => read(listLogins()), retry: false });

/** The caller's newest list of an agent's models: what fills the pickers. */
export const agentModelsQuery = (agent: string) => queryOptions({ queryKey: ["agent-models", agent], queryFn: () => read(agentModels(agent)), retry: false, staleTime: 60_000 });

export const gitLoginsQuery = () => queryOptions({ queryKey: ["git-logins"], queryFn: () => read(listGitLogins()), retry: false });

/** The organization the person is signed in to, with its members: everyone in it reads it. */
export const orgQuery = () => queryOptions({ queryKey: ["org"], queryFn: () => read(getOrg()), retry: false });

export const projectsQuery = () => queryOptions({ queryKey: ["projects"], queryFn: () => read(listProjects()), retry: false });
