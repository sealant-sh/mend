import { queryOptions } from "@tanstack/react-query";

import type { Failure } from "#/api/client.ts";
import { me } from "#/api/routes.ts";
import type { Me } from "#/api/generated.ts";

/** A failed read, carried by the error a query throws, so a page can show it in its own words. */
export class ApiFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.kind === "refused" ? `refused ${failure.status} ${failure.code}` : failure.kind);
    this.name = "ApiFailure";
  }
}

/** Who this browser is signed in as: `null` for nobody. Any other failure is thrown. */
export const meQuery = () =>
  queryOptions({
    queryKey: ["me"],
    queryFn: async ({ signal }): Promise<Me> => {
      const r = await me(signal);
      if (!r.ok) throw new ApiFailure(r.failure);
      return r.data;
    },
    staleTime: 60_000,
    retry: false,
  });

/** Whether `error` is the server's word that nobody is signed in here. */
export const isSignedOut = (error: unknown): boolean => error instanceof ApiFailure && error.failure.kind === "refused" && error.failure.status === 401;
