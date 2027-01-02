import type { Person, Postgres, Server } from "./rig.ts";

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

/** An event on session `sid`'s record (of turn `turn`, or "" for the session's), as the server writes one (`store.append_event`). */
export const appendEvent = (pg: Postgres, server: Server, sid: string, turn: string, kind: string, data: unknown): void => {
  const json = JSON.stringify(data).replace(/'/g, "''");
  pg.sql(
    server.db,
    `WITH s AS (UPDATE sessions SET last_seq = last_seq + 1 WHERE id = '${sid}' RETURNING id, last_seq) INSERT INTO session_events (session_id, seq, kind, turn_id, data) SELECT s.id, s.last_seq, '${kind}', ${turn === "" ? "NULL" : `'${turn}'`}, '${json}'::jsonb FROM s`,
  );
};

/**
 * An agent's list kept for session `sid`'s owner as the server keeps what its node sends
 * (`store.keep_models`): the rig has no node, so no agent gives one here.
 */
export const keptModels = (pg: Postgres, server: Server, sid: string, version: string, models: unknown): void => {
  const json = JSON.stringify(models).replace(/'/g, "''");
  pg.sql(
    server.db,
    `INSERT INTO agent_models (person_id, agent, version, models) SELECT owner_id, agent, '${version}', '${json}'::jsonb FROM sessions WHERE id = '${sid}' ON CONFLICT (person_id, agent) DO UPDATE SET version = EXCLUDED.version, models = EXCLUDED.models, at = now()`,
  );
};

/** Turn `turn` settled as the server settles it: its event, and its row. */
export const settle = (pg: Postgres, server: Server, sid: string, turn: string, outcome: "completed" | "failed" | "interrupted" = "completed"): void => {
  appendEvent(pg, server, sid, turn, "turn.settled", { turn_id: turn, outcome });
  pg.sql(server.db, `UPDATE turns SET phase = 'settled', outcome = '${outcome}', settled_at = now() WHERE id = '${turn}'`);
};

/** An ask to publish (docs/blood-git-logins.md, 8), as `turn.request` carries it. */
export interface PublishAskOf {
  readonly tool: "land" | "pull_request";
  readonly landing: string;
  readonly branch: string;
  readonly repository: string;
  readonly login: string;
  readonly checkpoint: number;
  readonly commit: string;
  readonly saved_at: string;
  readonly files: ReadonlyArray<{ path: string; path_hex?: string; old_path?: string; status: string; added: number; removed: number; binary: boolean }>;
  readonly cut?: boolean;
  readonly forge_runs?: ReadonlyArray<{ path: string; path_hex?: string; status: string; added: number; removed: number; binary: boolean }>;
  readonly files_count?: number;
  readonly forge_runs_cut?: boolean;
  readonly forge_runs_count?: number;
  readonly forge_runs_unknown?: boolean;
  readonly commits?: number;
  readonly earlier?: ReadonlyArray<string>;
  readonly earlier_cut?: boolean;
  readonly base?: string;
  readonly title?: string;
  readonly body?: string;
  readonly notifies?: ReadonlyArray<string>;
  readonly notifies_count?: number;
  readonly links?: ReadonlyArray<{ words: string; address: string; image?: boolean }>;
  readonly links_count?: number;
  readonly parts?: ReadonlyArray<{
    readonly name: string;
    readonly repository: string;
    readonly login?: string;
    readonly commit?: string;
    readonly files?: ReadonlyArray<{ path: string; path_hex?: string; old_path?: string; status: string; added: number; removed: number; binary: boolean }>;
    readonly cut?: boolean;
    readonly files_count?: number;
    readonly forge_runs?: ReadonlyArray<{ path: string; path_hex?: string; status: string; added: number; removed: number; binary: boolean }>;
    readonly forge_runs_cut?: boolean;
    readonly forge_runs_count?: number;
    readonly forge_runs_unknown?: boolean;
    readonly commits?: number;
    readonly earlier?: ReadonlyArray<string>;
    readonly earlier_cut?: boolean;
    readonly notifies?: ReadonlyArray<string>;
    readonly notifies_count?: number;
  }>;
  readonly skipped?: ReadonlyArray<string>;
  readonly beside?: ReadonlyArray<string>;
  readonly beside_more?: number | null;
  readonly beside_cut?: boolean | null;
}

/**
 * The agent's call of `land` in turn `turn`, asking, as 8a's server leaves it (docs/blood-git-logins.md,
 * 8): its landing (`by_tool`, in `asking`, or `state` once it ended), the request of kind `publish`
 * that names the landing and holds what it asks (`data`), and its `turn.request`, with `publish` as
 * JSON. For a rig that runs no machine, and no lander, on a server that keeps no store: what the
 * server would have asked is written here, and answering goes to the server. Gives the landing's id,
 * which `publish.landing` names.
 */
export const askedToPublish = (pg: Postgres, server: Server, sid: string, turn: string, id: string, publish: Omit<PublishAskOf, "landing">, state = "asking", eventPublish?: unknown): string => {
  const landing = pg.sql(
    server.db,
    `WITH made AS (INSERT INTO landings (session_id, by_id, branch, named, when_secs, state, mark_n, checkpoint_n, commit_id, by_tool, turn_id${state === "asking" ? "" : ", done_at"})
     SELECT id, owner_id, '${publish.branch}', true, 1767175200, '${state}', ${publish.checkpoint}, ${publish.checkpoint}, '${publish.commit}', true, '${turn}'${state === "asking" ? "" : ", now()"} FROM sessions WHERE id = '${sid}' RETURNING id) SELECT id FROM made`,
  );
  const ask = { ...publish, landing };
  const title = `The agent wants to push ${publish.branch} to ${publish.repository}`;
  const data = JSON.stringify(ask).replace(/'/g, "''");
  pg.sql(server.db, `INSERT INTO agent_requests (session_id, id, turn_id, node_id, ask, kind, title, reason, data, state, deadline, landing_id) VALUES ('${sid}', '${id}', '${turn}', 'rig-node', 'approval', 'publish', '${title}', '', '${data}', 'open', now() + interval '1 hour', '${landing}')`);
  // `eventPublish` stands for an ask this console can't read (a newer shape, or none): the row as the server keeps it, the event otherwise.
  const said = eventPublish === undefined ? { publish: ask } : eventPublish === null ? {} : { publish: eventPublish };
  appendEvent(pg, server, sid, turn, "turn.request", { turn_id: turn, request: { id, ask: "approval", kind: "publish", title, reason: "", questions: [], deadline: "", ...said } });
  return landing;
};

/** Today at `hh:mm` UTC, as a server stamps a save: the page says a time of today as a clock's. */
export const todayAt = (hhmm: string): string => `${new Date().toISOString().slice(0, 10)}T${hhmm}:09Z`;

/** A request of the agent's, open on turn `turn`, as the server keeps it and writes it. */
export const askedFor = (pg: Postgres, server: Server, sid: string, turn: string, r: { id: string; ask: "approval" | "question"; kind: string; title: string; reason?: string; questions?: ReadonlyArray<{ id: string; header?: string; text: string; options?: ReadonlyArray<string> }> }) => {
  const questions = JSON.stringify(r.questions ?? []).replace(/'/g, "''");
  pg.sql(server.db, `INSERT INTO agent_requests (session_id, id, turn_id, node_id, ask, kind, title, reason, questions, state, deadline) VALUES ('${sid}', '${r.id}', '${turn}', 'rig-node', '${r.ask}', '${r.kind}', '${r.title.replace(/'/g, "''")}', '${(r.reason ?? "").replace(/'/g, "''")}', '${questions}'::jsonb, 'open', now() + interval '1 hour')`);
  appendEvent(pg, server, sid, turn, "turn.request", { turn_id: turn, request: { id: r.id, ask: r.ask, kind: r.kind, title: r.title, reason: r.reason ?? "", questions: r.questions ?? [] } });
};

