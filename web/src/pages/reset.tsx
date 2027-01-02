import { InlineAlert } from "@mend/ui/components/banner";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { FieldGroup } from "@mend/ui/components/ui/field";
import { cn } from "@mend/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useRef, useState } from "react";

import { signIn, useResetLink } from "#/api/routes.ts";
import { PasswordField } from "#/components/auth-fields.tsx";
import { SetupActions, SetupFrame, TOUCH } from "#/components/setup-frame.tsx";
import { fixFieldsNote, newPasswordProblems } from "#/lib/accounts.ts";
import { useFragmentSecret } from "#/lib/fragment.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * `/reset#<token>`: a new password from a reset link an owner or the operator made and handed over.
 * Mend sends no email. The server checks the link only when the password is sent, so a spent or
 * expired link shows as such then. `/reset?first=<login>#<token>` is the link `mend server start`
 * prints for an install's first sign-in: "Choose your password", as whom, and signed in after.
 */
export function ResetPage() {
  const secret = useFragmentSecret();
  const first = firstLogin(window.location.search);
  if (secret === null || secret === "") return first === null ? <NoLink /> : <FirstSpent />;
  return <ResetForm token={secret} first={first} />;
}

/** The login a first sign-in link names (`?first=`), when it is one a login can be. */
export const firstLogin = (search: string): string | null => {
  const l = new URLSearchParams(search).get("first");
  return l !== null && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(l) ? l : null;
};

function FirstSpent({ replaced = false }: { readonly replaced?: boolean }) {
  return (
    <SetupFrame title="Choose your password">
      {replaced ? (
        <InlineAlert title="This link was replaced by a newer one." className="max-lg:text-sm">
          Run <code className="font-mono text-meta">mend server status</code> for it.
        </InlineAlert>
      ) : (
        <InlineAlert title="This sign-in link can't be used." className="max-lg:text-sm">
          It was already used, or it expired. A sign-in link works once, for a day.
        </InlineAlert>
      )}
      {replaced ? null : (
        <p className="mt-6 text-prose text-pretty text-foreground">
          Run <code className="font-mono text-meta">mend server status</code> on the machine Mend runs on: it prints a new link while no password is set.
        </p>
      )}
      <p className="mt-3 text-row text-pretty text-muted-foreground">If you already chose a password with this link, sign in with it.</p>
      <SignInLink />
    </SetupFrame>
  );
}

function SignInLink() {
  return (
    <SetupActions>
      <Link to="/sign-in" className={cn(buttonVariants({ variant: "outline" }), TOUCH)}>
        Sign in
      </Link>
    </SetupActions>
  );
}

function NoLink() {
  return (
    <SetupFrame title="Reset your password">
      <p className="text-prose text-pretty text-foreground">
        To set a new password, you need a reset link. Mend doesn't send email, so ask an owner of your organization to make one and send it to
        you. The operator of this server can make one too.
      </p>
      <p className="mt-3 text-row text-pretty text-muted-foreground">
        If you opened a link, check that it was copied whole. It ends with a long code after <code className="font-mono text-meta">/reset#</code>.
      </p>
      <SignInLink />
    </SetupFrame>
  );
}

function Spent({ replaced = false }: { readonly replaced?: boolean }) {
  return (
    <SetupFrame title="Set a new password">
      <InlineAlert title={replaced ? "A newer reset link replaced this one." : "This reset link can't be used."} className="max-lg:text-sm">
        {replaced ? "Only the newest link someone made for you works." : "It was already used, or it expired. A reset link works once, for 24 hours."}
      </InlineAlert>
      <p className="mt-6 text-prose text-pretty text-foreground">
        Ask an owner of your organization for a new link. The operator of this server can make one too. Mend doesn't send email, so they copy
        the link and send it to you.
      </p>
      <p className="mt-3 text-row text-pretty text-muted-foreground">If you already set a new password with this link, sign in with it.</p>
      <SignInLink />
    </SetupFrame>
  );
}

function ResetForm({ token, first }: { readonly token: string; readonly first: string | null }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [shown, setShown] = useState(false);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [spent, setSpent] = useState(false);
  // Replaced by a newer link: said apart, with where the newer one comes from.
  const [replaced, setReplaced] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const confirmInput = useRef<HTMLInputElement>(null);

  const problems = sent ? newPasswordProblems({ password, confirm }) : {};
  const count = Object.keys(problems).length;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setSent(true);
    const found = newPasswordProblems({ password, confirm });
    if (found.password !== undefined) return passwordInput.current?.focus();
    if (found.confirm !== undefined) return confirmInput.current?.focus();
    setPending(true);
    setFailure(null);
    const r = await useResetLink({ token, password });
    if (r.ok) {
      // A first sign-in goes on in: the login the link named, with the password just chosen.
      if (first !== null && (await signIn({ login: first, password })).ok) {
        window.location.assign("/");
        return;
      }
      window.location.assign("/sign-in?reason=reset");
      return;
    }
    setPending(false);
    const f = r.failure;
    if (f.kind === "refused" && (f.status === 404 || f.status === 410)) {
      setReplaced(f.code === "replaced");
      setSpent(true);
      return;
    }
    setFailure(f.kind === "refused" && f.status === 400 && f.message !== "" ? { title: "Mend didn't set the password.", detail: sentence(f.message) } : failureWords(f, "Setting the password"));
  };

  if (spent) return first === null ? <Spent replaced={replaced} /> : <FirstSpent replaced={replaced} />;
  const title = first === null ? "Set a new password" : "Choose your password";
  return (
    <SetupFrame title={title}>
      <p className="text-prose text-pretty text-muted-foreground">
        {first === null ? (
          "Choose a new password for your account. This reset link works once."
        ) : (
          <>
            You sign in to Mend as <span className="font-medium text-foreground">{first}</span>. Choose a password for it; this link works once.
          </>
        )}
      </p>
      <form aria-label={title} noValidate className="mt-6" onSubmit={(event) => void submit(event)}>
        <FieldGroup>
          <PasswordField
            id="reset-password"
            label={first === null ? "New password" : "Password"}
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
            hint="Use at least 10 characters."
            problem={problems.password}
            inputRef={passwordInput}
            shown={shown}
            onToggle={() => setShown(!shown)}
          />
          <PasswordField
            id="reset-confirm"
            label={first === null ? "Confirm new password" : "Confirm password"}
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
            problem={problems.confirm}
            inputRef={confirmInput}
            shown={shown}
            onToggle={() => setShown(!shown)}
          />
        </FieldGroup>
        {first === null ? (
          <p className="mt-6 text-row text-pretty text-muted-foreground max-lg:text-sm">
            Setting a password signs you out of Mend in every browser. Access keys, the mend command among them, keep working.
          </p>
        ) : null}
        {failure === null ? null : (
          <div className="mt-6">
            <InlineAlert title={failure.title} className="max-lg:text-sm">
              {failure.detail}
            </InlineAlert>
          </div>
        )}
        <SetupActions status={count === 0 ? null : fixFieldsNote(count)}>
          <Button type="submit" disabled={pending} className={TOUCH}>
            {pending ? "Setting password…" : "Set password"}
          </Button>
        </SetupActions>
      </form>
    </SetupFrame>
  );
}
