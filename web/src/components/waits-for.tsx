import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { sessionMachines } from "#/api/routes.ts";
import { read } from "#/lib/queries.ts";
import { sentence } from "#/lib/words.ts";

/**
 * Why a session waits for a machine (`GET /sessions/{id}/machines`): the server's line, then each
 * machine the person may use, with why it doesn't take the session. The server lists only those:
 * another member's machine is no answer to "why isn't mine running?".
 */

const fitsQuery = (session: string) => queryOptions({ queryKey: ["session-machines", session], queryFn: () => read(sessionMachines(session)), retry: false, refetchInterval: 30_000 });

export function WaitsFor({ session }: { readonly session: string }) {
  const fits = useQuery(fitsQuery(session));
  if (fits.data === undefined) return null;
  const machines = fits.data.machines;
  return (
    <section aria-label="Where it could run" className="grid gap-1 rounded-xl border px-4 py-3">
      <p className="text-row text-foreground">{sentence(fits.data.said)}</p>
      {machines.length === 0 ? (
        <p className="text-meta text-foreground-2">
          You have no machine it may run on.{" "}
          <Link to="/m" className="text-foreground underline underline-offset-2">
            Add a machine
          </Link>
        </p>
      ) : (
        <ul className="grid gap-0.5 text-meta text-foreground-2">
          {machines.map((m) => (
            <li key={m.id}>
              {m.name}: {m.here === true ? "it runs here." : (m.why_not ?? "") === "" ? "it can take it." : sentence(m.why_not ?? "")}
            </li>
          ))}
        </ul>
      )}
      {machines.length === 0 ? null : (
        <Link to="/m" className="text-meta text-foreground underline underline-offset-2">
          See your machines
        </Link>
      )}
    </section>
  );
}
