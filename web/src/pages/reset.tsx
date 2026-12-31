import { InlineAlert } from "@mend/ui/components/banner";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { FieldGroup } from "@mend/ui/components/ui/field";
import { cn } from "@mend/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useRef, useState } from "react";

import { useResetLink } from "#/api/routes.ts";
import { PasswordField } from "#/components/auth-fields.tsx";
import { SetupActions, SetupFrame, TOUCH } from "#/components/setup-frame.tsx";
import { fixFieldsNote, newPasswordProblems } from "#/lib/accounts.ts";
import { useFragmentSecret } from "#/lib/fragment.ts";
import { failureWords, sentence, type Words } from "#/lib/words.ts";

/**
 * `/reset#<token>`: a new password from a reset link an owner or the operator made and handed over.
 * Mend sends no email. The server checks the link only when the password is sent, so a spent or
 * expired link shows as such then.
 */
export function ResetPage() {
  const secret = useFragmentSecret();
  return secret === null || secret === "" ? <NoLink /> : <ResetForm token={secret} />;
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

function Spent() {
  return (
    <SetupFrame title="Set a new password">
      <InlineAlert title="This reset link can't be used." className="max-lg:text-sm">
        It was already used, a newer link replaced it, or it expired. A reset link works once, for 24 hours.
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

function ResetForm({ token }: { readonly token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [shown, setShown] = useState(false);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [spent, setSpent] = useState(false);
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
      window.location.assign("/sign-in?reason=reset");
      return;
    }
    setPending(false);
    const f = r.failure;
    if (f.kind === "refused" && f.status === 404) {
      setSpent(true);
      return;
    }
    setFailure(f.kind === "refused" && f.status === 400 && f.message !== "" ? { title: "Mend didn't set the password.", detail: sentence(f.message) } : failureWords(f, "Setting the password"));
  };

  if (spent) return <Spent />;
  return (
    <SetupFrame title="Set a new password">
      <p className="text-prose text-pretty text-muted-foreground">Choose a new password for your account. This reset link works once.</p>
      <form aria-label="Set a new password" noValidate className="mt-6" onSubmit={(event) => void submit(event)}>
        <FieldGroup>
          <PasswordField
            id="reset-password"
            label="New password"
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
            label="Confirm new password"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
            problem={problems.confirm}
            inputRef={confirmInput}
            shown={shown}
            onToggle={() => setShown(!shown)}
          />
        </FieldGroup>
        <p className="mt-6 text-row text-pretty text-muted-foreground max-lg:text-sm">
          Setting a password signs you out of Mend in every browser. Access keys, the mend command among them, keep working.
        </p>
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
