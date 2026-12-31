import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { answerGit } from "#/api/routes.ts";
import { projectsQuery } from "#/lib/queries.ts";
import { failureWords, type Words } from "#/lib/words.ts";

/** A refused answer, in words: a server that keeps no logins says so, and waiting won't help. */
export const consentWords = (f: Parameters<typeof failureWords>[0]): Words => {
  if (f.kind === "refused" && f.code === "no_logins") return { title: "This server keeps no logins.", detail: "Its operator started it without the key that seals them (--store-key-file), so no Git login can be used. Ask whoever runs this server." };
  return { ...failureWords(f, "Sending the answer"), title: "Your answer wasn't sent." };
};

/**
 * The question a session waits on when its owner has a Git login for its repositories' host and the
 * project is someone else's (`git_consent`, docs/blood-git-logins.md): may their login be used for
 * the project's repositories? Shown to the owner alone, where the prompt waits, with every
 * repository by its URL; anyone else reads only that the session waits. The answer is kept for
 * these repositories at these URLs, and the session goes on.
 */
export function GitConsent({ projectId }: { readonly projectId: string }) {
  const projects = useQuery(projectsQuery());
  const repositories = projects.data?.projects.find((p) => p.id === projectId)?.repositories ?? [];
  const [pending, setPending] = useState<"allow" | "without" | null>(null);
  const [done, setDone] = useState<"allow" | "without" | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const answer = async (choice: "allow" | "without") => {
    setPending(choice);
    setFailure(null);
    const r = await answerGit(projectId, { answer: choice });
    setPending(null);
    if (r.ok) {
      setDone(choice);
      return;
    }
    setFailure(consentWords(r.failure));
  };
  return (
    <section aria-label="May your Git login be used?" className="grid gap-3 rounded-xl border bg-card px-4 py-3 shadow-card">
      <div>
        <p className="text-row font-semibold text-foreground">May your Git login be used for this project's repositories?</p>
        <p className="mt-1 text-row text-foreground-2">
          Someone else made this project, and everyone who sees it reads what this session holds. So Mend asks before your login reads these for the session:
        </p>
        <ul className="mt-2 grid gap-1">
          {repositories.map((r) => (
            <li key={r} className="font-mono text-sm break-all text-foreground">
              {r}
            </li>
          ))}
        </ul>
      </div>
      {failure === null ? null : (
        <InlineAlert title={failure.title} role="alert">
          {failure.detail}
        </InlineAlert>
      )}
      {done !== null ? (
        <p role="status" className="text-row text-foreground-2">
          {done === "allow" ? "Allowed. The session goes on with your login." : "The session goes on, cloning them with no login."}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer("allow")}>
            {pending === "allow" ? "Allowing…" : "Allow"}
          </Button>
          <Button variant="outline" className="max-lg:h-11" disabled={pending !== null} onClick={() => void answer("without")}>
            {pending === "without" ? "Sending…" : "Clone without my login"}
          </Button>
        </div>
      )}
    </section>
  );
}
