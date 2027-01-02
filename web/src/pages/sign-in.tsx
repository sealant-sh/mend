import { InlineAlert } from "@mend/ui/components/banner";
import { Button } from "@mend/ui/components/ui/button";
import { FieldGroup } from "@mend/ui/components/ui/field";
import { type FormEvent, useEffect, useState } from "react";

import type { Failure } from "#/api/client.ts";
import { firstRun, signIn } from "#/api/routes.ts";
import { PasswordField, TextField } from "#/components/auth-fields.tsx";
import { SetupActions, SetupFrame, TOUCH } from "#/components/setup-frame.tsx";
import { safeNext } from "#/lib/next.ts";
import { failureWords, waitWords, type Words } from "#/lib/words.ts";

/** Where a person goes who forgot their password: Mend sends no email, so a person hands the link. */
const FORGOT = "Forgot your password? Ask an owner of your organization for a reset link.";
const NO_ACCOUNT = "No account? Ask an owner of your organization for an invitation.";
/** On a server nobody has a password on yet: where its first sign-in link comes from. */
const FIRST_TIME = (
  <>
    First time here? Run <code className="font-mono text-meta">mend server status</code> on the machine Mend runs on: it prints your sign-in link.
  </>
);

/** How many times a sign-in the server was too busy to check is sent again, a second apart. */
const BUSY_TRIES = 4;

/** Why a page sent the person here, when it says. */
export type Reason = "reset" | "ended" | "deleted_account" | "deleted_org";

/** What a refused sign-in says, by the server's code. */
export const signInWords = (failure: Failure): Words => {
  if (failure.kind === "refused") {
    if (failure.code === "wrong") return { title: "Wrong login or password.", detail: "Check both and try again." };
    if (failure.code === "slowed") {
      const wait = failure.retryAfter === null ? "a few minutes" : waitWords(failure.retryAfter);
      return {
        title: "Too many failed sign-ins.",
        detail: `After five wrong passwords, Mend makes each try for this login wait longer. Try again in ${wait}. A browser you signed in with before isn't slowed.`,
      };
    }
    if (failure.code === "no_organization") {
      return {
        title: "Your account isn't in an organization.",
        detail: "You left, or an owner removed you. To get back in, ask an owner for a new invitation, and accept it with this login and password.",
      };
    }
  }
  return failureWords(failure, "Signing in");
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function SignInPage({ reason, next }: { readonly reason: Reason | undefined; readonly next: string | undefined }) {
  // Whether nobody has a password here yet: then the note says where the first sign-in link comes from.
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    let live = true;
    void firstRun().then((r) => {
      if (live && r.ok) setWaiting(r.data.result === "waiting");
    });
    return () => {
      live = false;
    };
  }, []);
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setFailure(null);
    for (let attempt = 1; ; attempt += 1) {
      const r = await signIn({ login: login.trim(), password });
      if (r.ok) {
        // A full load, so the page that opens reads as the person just signed in.
        window.location.assign(safeNext(next));
        return;
      }
      const busy = r.failure.kind === "refused" && r.failure.code === "busy";
      if (busy && attempt < BUSY_TRIES) {
        await sleep(Math.max(1, r.failure.kind === "refused" ? (r.failure.retryAfter ?? 1) : 1) * 1000);
        continue;
      }
      setPending(false);
      setFailure(r.failure);
      return;
    }
  };

  const words = failure === null ? null : signInWords(failure);
  return (
    <SetupFrame title="Sign in">
      {reason === "reset" ? (
        <InlineAlert tone="success" title="Password changed." className="mb-6 max-lg:text-sm">
          Sign in with your new password. Mend signed you out in every other browser.
        </InlineAlert>
      ) : reason === "ended" ? (
        <InlineAlert tone="info" title="You were signed out." className="mb-6 max-lg:text-sm">
          You signed out in another tab, or the sign-in ended: after 7 days unused, when its password changes, or when an owner removes you. Sign in again to go on.
        </InlineAlert>
      ) : reason === "deleted_account" ? (
        <InlineAlert tone="info" title="Your account was deleted." className="mb-6 max-lg:text-sm">
          Your personal data, private projects, and keys are gone. Sign in with another account if you have one.
        </InlineAlert>
      ) : reason === "deleted_org" ? (
        <InlineAlert tone="info" title="The organization was deleted." className="mb-6 max-lg:text-sm">
          Your browser sign-in to it ended. Sign in again to open another organization you belong to.
        </InlineAlert>
      ) : null}
      <form aria-label="Sign in" onSubmit={(event) => void submit(event)}>
        <FieldGroup>
          <TextField id="sign-in-login" label="Login" value={login} onChange={setLogin} autoComplete="username" />
          <PasswordField
            id="sign-in-password"
            label="Password"
            value={password}
            onChange={setPassword}
            autoComplete="current-password"
            hint={FORGOT}
            shown={shown}
            onToggle={() => setShown(!shown)}
          />
        </FieldGroup>
        {words === null ? null : (
          <div className="mt-6">
            <InlineAlert title={words.title} className="max-lg:text-sm">
              {words.detail}
            </InlineAlert>
          </div>
        )}
        <SetupActions note={waiting ? FIRST_TIME : NO_ACCOUNT}>
          <Button type="submit" disabled={pending} className={TOUCH}>
            {pending ? "Signing in…" : failure?.kind === "unreachable" ? "Try again" : "Sign in"}
          </Button>
        </SetupActions>
      </form>
    </SetupFrame>
  );
}
