import { queryOptions, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { sessionMachines } from "#/api/routes.ts";
import { read } from "#/lib/queries.ts";
import { sentence } from "#/lib/words.ts";

/**
 * Why a session waits for a machine (`GET /sessions/{id}/machines`): the server's line, then each
 * machine the person may use, with why it doesn't take the session. The server lists only those:
 * another member's machine is no answer to "why isn't mine running?". Its sentence is the one live
 * region the wait has, said once to a screen reader as the prompt starts to wait: until the read
 * answers, or when it fails, the session's own waiting words (`waiting`) stand in its place.
 */

const fitsQuery = (session: string) => queryOptions({ queryKey: ["session-machines", session], queryFn: () => read(sessionMachines(session)), retry: false, refetchInterval: 30_000 });

export function WaitsFor({ session, waiting }: { readonly session: string; readonly waiting: string }) {
  const fits = useQuery(fitsQuery(session));
  if (fits.data === undefined) {
    return waiting === "" ? null : (
      <p role="status" className="text-meta text-foreground-2">
        {waiting}
      </p>
    );
  }
  const machines = fits.data.machines;
  if (machines.length === 0) {
    // None the person may use: one sentence and the way to one. The server's words name the CLI's
    // command, which the Machines page gives with the rest of pairing.
    return (
      <section aria-label="Where it could run" className="rounded-xl border px-4 py-3">
        <p role="status" className="text-row text-foreground">
          No machine can run it yet.{" "}
          <Link to="/m" className="underline underline-offset-2">
            Add a machine
          </Link>
        </p>
      </section>
    );
  }
  return (
    <section aria-label="Where it could run" className="grid gap-1 rounded-xl border px-4 py-3">
      <p role="status" className="text-row text-foreground">
        {sentence(fits.data.said)}
      </p>
      <ul className="grid gap-0.5 text-meta text-foreground-2">
        {machines.map((m) => (
          <li key={m.id}>
            {m.name}: {m.here === true ? "it runs here." : (m.why_not ?? "") === "" ? "it can take it." : sentence(m.why_not ?? "")}
          </li>
        ))}
      </ul>
      <Link to="/m" className="text-meta text-foreground underline underline-offset-2">
        See your machines
      </Link>
    </section>
  );
}
