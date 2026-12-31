import { InlineAlert } from "@mend/ui/components/banner";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { FieldGroup } from "@mend/ui/components/ui/field";
import { cn } from "@mend/ui/lib/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useRef, useState } from "react";

import type { Failure, Result } from "#/api/client.ts";
import { acceptInvitation, lookInvitation, me, signIn, switchOrganization } from "#/api/routes.ts";
import type { InvitationLook, Me } from "#/api/generated.ts";
import { PasswordField, TextField } from "#/components/auth-fields.tsx";
import { Facts, SetupActions, SetupFrame, TOUCH } from "#/components/setup-frame.tsx";
import { accountProblems, fixFieldsNote } from "#/lib/accounts.ts";
import { useFragmentSecret } from "#/lib/fragment.ts";
import { failureWords, sentence, signedOut, type Words } from "#/lib/words.ts";

/**
 * `/join#<token>`: an invitation link an owner or the operator made and handed over; Mend sends no
 * email. Someone signed out makes an account and joins (or gives the login and password of an
 * account they have); someone signed in joins with the account they have.
 */
export function JoinPage() {
  const secret = useFragmentSecret();
  if (secret === null || secret === "") return <NotAnInvitation />;
  return <Invitation token={secret} />;
}

/** "a member", "an owner". */
export const article = (role: string): string => (/^[aeiou]/.test(role) ? `an ${role}` : `a ${role}`);

/** Why an invitation can no longer be used, by its state. */
export const spentWords = (state: string): string => {
  switch (state) {
    case "accepted":
      return "It was already used.";
    case "revoked":
      return "An owner revoked it.";
    case "expired":
      return "It expired.";
    default:
      return `It is ${state}.`;
  }
};

/** Why something a page can't go on with failed, under the button that asked. */
function Refused({ words }: { readonly words: Words }) {
  return (
    <div className="mt-6">
      <InlineAlert title={words.title} className="max-lg:text-sm">
        {words.detail}
      </InlineAlert>
    </div>
  );
}

/** A query of this page: the API's result, thrown when it failed, so the page shows it. */
class Refusal extends Error {
  constructor(readonly failure: Failure) {
    super("refused");
  }
}

const unwrap = async <T,>(p: Promise<Result<T>>): Promise<T> => {
  const r = await p;
  if (!r.ok) throw new Refusal(r.failure);
  return r.data;
};

/** Who this browser is signed in as, or `null`. */
const signedInAs = async (): Promise<Me | null> => {
  const r = await me();
  if (r.ok) return r.data;
  if (signedOut(r.failure)) return null;
  throw new Refusal(r.failure);
};

const FRESH = { retry: false, staleTime: 0, gcTime: 0 } as const;

function SignInLink() {
  return (
    <Link to="/sign-in" className={cn(buttonVariants({ variant: "outline" }), TOUCH)}>
      Sign in
    </Link>
  );
}

function NotAnInvitation() {
  return (
    <SetupFrame title="This link is not an invitation">
      <p className="text-prose text-pretty text-foreground">
        Mend doesn't know this invitation. Check that the link was copied whole: it ends with a long code after{" "}
        <code className="font-mono text-meta">/join#</code>.
      </p>
      <p className="mt-3 text-row text-pretty text-muted-foreground">
        If it was, ask an owner of the organization for a new link. Mend doesn't send email, so they copy the link and send it to you.
      </p>
      <SetupActions>
        <SignInLink />
      </SetupActions>
    </SetupFrame>
  );
}

function Reading() {
  return (
    <SetupFrame title="Invitation">
      <p role="status" className="text-prose text-muted-foreground">
        Reading the invitation
      </p>
    </SetupFrame>
  );
}

function ReadFailed({ failure, retry }: { readonly failure: Failure; readonly retry: () => void }) {
  const words = failureWords(failure, "Reading the invitation");
  return (
    <SetupFrame title="Invitation">
      <InlineAlert title={words.title}>{words.detail}</InlineAlert>
      <SetupActions>
        <Button type="button" className={TOUCH} onClick={retry}>
          Try again
        </Button>
      </SetupActions>
    </SetupFrame>
  );
}

function Invitation({ token }: { readonly token: string }) {
  const look = useQuery({ queryKey: ["join", "look"], queryFn: () => unwrap(lookInvitation(token)), ...FRESH });
  const person = useQuery({ queryKey: ["join", "me"], queryFn: signedInAs, ...FRESH });
  if (look.isPending || person.isPending) return <Reading />;
  if (look.isError) {
    const f = look.error instanceof Refusal ? look.error.failure : ({ kind: "unreachable" } as const);
    if (f.kind === "refused" && f.status === 404) return <NotAnInvitation />;
    return <ReadFailed failure={f} retry={() => void look.refetch()} />;
  }
  if (person.isError) {
    const f = person.error instanceof Refusal ? person.error.failure : ({ kind: "unreachable" } as const);
    return <ReadFailed failure={f} retry={() => void person.refetch()} />;
  }
  if (look.data.state !== "open") return <Spent invitation={look.data} signedIn={person.data !== null} />;
  return person.data === null ? <NewAccount invitation={look.data} token={token} /> : <ReadyToJoin invitation={look.data} token={token} person={person.data} />;
}

function Spent({ invitation, signedIn }: { readonly invitation: InvitationLook; readonly signedIn: boolean }) {
  const org = invitation.organization;
  return (
    <SetupFrame title={`Join ${org}`}>
      <InlineAlert title="This invitation can't be used." className="max-lg:text-sm">
        {spentWords(invitation.state)} An invitation link works once, and lasts up to 30 days.
      </InlineAlert>
      <Facts
        rows={[
          ["Organization", org],
          ["Role", invitation.role],
        ]}
      />
      <p className="mt-6 text-prose text-pretty text-foreground">
        Ask an owner of {org} for a new link. Mend doesn't send email, so they copy the link and send it to you.
      </p>
      {signedIn ? null : <p className="mt-3 text-row text-pretty text-muted-foreground">If you already used this link to join {org}, sign in instead.</p>}
      <SetupActions>
        {signedIn ? (
          <a href="/" className={cn(buttonVariants({ variant: "outline" }), TOUCH)}>
            Open Mend
          </a>
        ) : (
          <SignInLink />
        )}
      </SetupActions>
    </SetupFrame>
  );
}

/** What a refused join says, by the server's code. */
export const joinWords = (failure: Failure, org: string): Words => {
  if (failure.kind === "refused" && failure.status === 400 && failure.message !== "") return { title: `Mend didn't add you to ${org}.`, detail: sentence(failure.message) };
  return failureWords(failure, "Joining");
};

function NewAccount({ invitation, token }: { readonly invitation: InvitationLook; readonly token: string }) {
  const queryClient = useQueryClient();
  const org = invitation.organization;
  const [name, setName] = useState("");
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [shown, setShown] = useState(false);
  const [sent, setSent] = useState(false);
  const [pending, setPending] = useState(false);
  const [taken, setTaken] = useState<string | null>(null);
  const [failure, setFailure] = useState<Words | null>(null);
  const refs = { name: useRef<HTMLInputElement>(null), login: useRef<HTMLInputElement>(null), password: useRef<HTMLInputElement>(null), confirm: useRef<HTMLInputElement>(null) };

  const problems = sent ? accountProblems({ name, login, password, confirm }) : {};
  const loginProblem = problems.login ?? (taken !== null && taken === login.trim().toLowerCase() ? "That login is taken. Choose another, or give that account's own password to join with it." : undefined);
  const count = Object.keys(problems).length + (loginProblem !== undefined && problems.login === undefined ? 1 : 0);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    setSent(true);
    const found = accountProblems({ name, login, password, confirm });
    for (const key of ["name", "login", "password", "confirm"] as const) {
      if (found[key] !== undefined) return refs[key].current?.focus();
    }
    setPending(true);
    setFailure(null);
    const l = login.trim().toLowerCase();
    const r = await acceptInvitation({ token, name: name.trim(), login: l, password });
    if (!r.ok) {
      setPending(false);
      const f = r.failure;
      if (f.kind === "refused" && f.code === "login_taken") {
        setTaken(l);
        refs.login.current?.focus();
        return;
      }
      // Spent or gone meanwhile: the page then says so in place of the form.
      if (f.kind === "refused" && (f.status === 410 || f.status === 404)) {
        void queryClient.invalidateQueries({ queryKey: ["join"] });
        return;
      }
      setFailure(joinWords(f, org));
      return;
    }
    // The account is made and joined; this browser signs in with it, in the organization it joined.
    const s = await signIn({ login: l, password, organization: r.data.organization });
    if (s.ok) {
      window.location.assign("/");
      return;
    }
    setPending(false);
    setFailure({ title: `You joined ${org}.`, detail: "Mend didn't sign you in afterwards. Sign in with the login and password you chose." });
  };

  return (
    <SetupFrame title={`Join ${org}`}>
      <p className="text-prose text-pretty text-muted-foreground">
        You're invited to join {org} as {article(invitation.role)}. Make your account to accept.
      </p>
      <form aria-label={`Join ${org}`} noValidate className="mt-6" onSubmit={(event) => void submit(event)}>
        <FieldGroup>
          <TextField id="join-name" label="Your name" value={name} onChange={setName} autoComplete="name" problem={problems.name} inputRef={refs.name} />
          <TextField
            id="join-login"
            label="Login"
            value={login}
            onChange={setLogin}
            autoComplete="username"
            hint="What you sign in with: lowercase letters, digits, dots, underscores or dashes."
            problem={loginProblem}
            inputRef={refs.login}
          />
          <PasswordField
            id="join-password"
            label="Password"
            value={password}
            onChange={setPassword}
            autoComplete="new-password"
            hint="Use at least 10 characters."
            problem={problems.password}
            inputRef={refs.password}
            shown={shown}
            onToggle={() => setShown(!shown)}
          />
          <PasswordField
            id="join-confirm"
            label="Confirm password"
            value={confirm}
            onChange={setConfirm}
            autoComplete="new-password"
            problem={problems.confirm}
            inputRef={refs.confirm}
            shown={shown}
            onToggle={() => setShown(!shown)}
          />
        </FieldGroup>
        <p className="mt-6 text-row text-pretty text-muted-foreground max-lg:text-sm">
          Have an account on this server already? Give its login and password, and you join {org} with it.
        </p>
        {failure === null ? null : <Refused words={failure} />}
        <SetupActions status={count === 0 ? null : fixFieldsNote(count)}>
          <Button type="submit" disabled={pending} className={TOUCH}>
            {pending ? "Joining…" : `Join ${org}`}
          </Button>
        </SetupActions>
      </form>
    </SetupFrame>
  );
}

function ReadyToJoin({ invitation, token, person }: { readonly invitation: InvitationLook; readonly token: string; readonly person: Me }) {
  const queryClient = useQueryClient();
  const org = invitation.organization;
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<Words | null>(null);
  const join = async () => {
    if (pending) return;
    setPending(true);
    setFailure(null);
    const r = await acceptInvitation({ token });
    if (!r.ok) {
      setPending(false);
      if (r.failure.kind === "refused" && (r.failure.status === 410 || r.failure.status === 404)) {
        void queryClient.invalidateQueries({ queryKey: ["join"] });
        return;
      }
      setFailure(joinWords(r.failure, org));
      return;
    }
    // This browser's sign-in moves to the organization just joined.
    const s = await switchOrganization(r.data.organization);
    if (!s.ok) {
      setPending(false);
      setFailure({ title: `You joined ${org}.`, detail: "Mend didn't switch this browser to it. Choose it from the organizations at the top of the sidebar." });
      return;
    }
    window.location.assign("/");
  };
  return (
    <SetupFrame title={`Join ${org}`}>
      <p className="text-prose text-pretty text-muted-foreground">
        You're signed in. Join {org} as {article(invitation.role)} to accept the invitation.
      </p>
      <Facts
        rows={[
          ["Signed in as", person.login === undefined ? person.name : `${person.name} (${person.login})`],
          ["Organization", org],
          ["Role", invitation.role],
        ]}
      />
      <p className="mt-4 text-row text-pretty text-muted-foreground">Your account stays the same. You can switch between your organizations from the top of the sidebar.</p>
      {failure === null ? null : <Refused words={failure} />}
      <SetupActions divided={false}>
        <Button type="button" disabled={pending} className={TOUCH} onClick={() => void join()}>
          {pending ? "Joining…" : `Join ${org}`}
        </Button>
      </SetupActions>
    </SetupFrame>
  );
}
