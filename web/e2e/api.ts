import type { Person, Server } from "./rig.ts";

/**
 * The rig acting as a person through the server's own API, as a browser would: signed in with a
 * cookie, sending the server's origin. Some acts (an invitation, a reset link, the operator's) are
 * refused to an access key, so the rig signs in for them.
 */
export interface Session {
  readonly cookie: string;
  post<T>(path: string, body: unknown): Promise<{ status: number; body: T }>;
  get<T>(path: string): Promise<{ status: number; body: T }>;
}

export const signInAs = async (server: Server, person: Pick<Person, "login" | "password">): Promise<Session> => {
  const r = await fetch(`${server.url}/auth/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server.url },
    body: JSON.stringify({ login: person.login, password: person.password }),
  });
  if (r.status !== 200) throw new Error(`${person.login} could not sign in: ${r.status} ${await r.text()}`);
  const cookies = r.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
  const cookie = cookies.filter((c) => c.includes("mend_session=")).join("; ");
  const call = async <T>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: { Cookie: cookie, Origin: server.url, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: (text === "" ? null : JSON.parse(text)) as T };
  };
  return {
    cookie,
    post: (path, body) => call("POST", path, body),
    get: (path) => call("GET", path),
  };
};

export interface Link {
  readonly token: string;
  readonly link: string;
}

/** An invitation to the organization `s` acts in, as `role`. */
export const invite = async (s: Session, role: "member" | "owner" = "member"): Promise<Link> => {
  const r = await s.post<Link>("/org/invitations", { role });
  if (r.status !== 201) throw new Error(`no invitation: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
};

/** The person `login` names, by the operator's list. */
export const personId = async (operator: Session, login: string): Promise<string> => {
  const r = await operator.get<{ people: ReadonlyArray<{ id?: string; person?: string; login?: string }> }>("/operator/people");
  const p = r.body.people.find((x) => x.login === login);
  const id = p?.id ?? p?.person;
  if (id === undefined) throw new Error(`no person ${login} in ${JSON.stringify(r.body)}`);
  return id;
};
