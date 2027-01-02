// Written by `node scripts/client.mjs` from docs/api/openapi.json; do not edit. `pnpm check` fails
// when it is not what the document makes.
/* oxlint-disable */

/** `GET /health`, which needs no key. `version` is the server's, and `node` the id of the node
 * whose channel is open, or empty when none is. `console` is what the server does with its web
 * console: `served`, `unavailable` (it was given one it cannot serve; its log says why) or `off`. */
export type Health = {
  readonly ok: boolean;
  readonly version?: string;
  readonly node?: string;
  readonly console?: string;
};

export type ProjectList = {
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly repositories: ReadonlyArray<string>;
    readonly created_at: string;
    readonly shared?: boolean;
    /** Whether the reader may rename it, change a repository's address, or delete it: each decided
     * as the change is (`RenameProject`, `ChangeRepository`, `DeleteProject`), so a client offers
     * no change it would be refused. */
    readonly may_rename?: boolean;
    readonly may_change_address?: boolean;
    readonly may_delete?: boolean;
  }>;
};

export type ProjectDraft = {
  readonly name: string;
  /** Git URLs, or paths on the node's machine. A session needs its project to have exactly one
   * for now. */
  readonly repositories?: ReadonlyArray<string>;
  /** Shared with the organization; private to its creator when not. */
  readonly shared?: boolean;
};

export type Project = {
  readonly id: string;
  readonly name: string;
  readonly repositories: ReadonlyArray<string>;
  readonly created_at: string;
  readonly shared?: boolean;
  /** Whether the reader may rename it, change a repository's address, or delete it: each decided
   * as the change is (`RenameProject`, `ChangeRepository`, `DeleteProject`), so a client offers
   * no change it would be refused. */
  readonly may_rename?: boolean;
  readonly may_change_address?: boolean;
  readonly may_delete?: boolean;
};

export type SessionList = {
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly project_id: string;
    readonly title: string;
    /** The sequence number of the session's latest event. A client that has seen it is up to date. */
    readonly last_seq: number;
    readonly created_at: string;
    /** `idle`: no turn is open. `waiting`: a prompt waits for a machine to connect. `running`: a
     * turn is being run. `stopping`: the person asked to stop it and it has not settled yet. */
    readonly state?: string;
    /** What its newest workspace's work is, as `Workspace.label` says: empty before it has one. */
    readonly workspace?: string;
    readonly agent?: string;
    readonly approvals?: boolean;
    /** What its next turn runs on, as its start or its latest prompt chose, "" each for the
     * agent's default. */
    readonly model?: string;
    readonly effort?: string;
  }>;
};

/** `agent` is `codex` or `claude`. With `approvals` the agent asks the person before it acts;
 * without, the workspace is the sandbox, and only its questions reach the person. */
export type SessionDraft = {
  readonly project_id: string;
  readonly title?: string;
  readonly agent?: string;
  readonly approvals?: boolean;
  /** What its turns run on, "" each for the agent's default (docs/blood-agents.md, "Model and
   * effort"): the agent decides what it allows. */
  readonly model?: string;
  readonly effort?: string;
};

export type Session = {
  readonly id: string;
  readonly project_id: string;
  readonly title: string;
  /** The sequence number of the session's latest event. A client that has seen it is up to date. */
  readonly last_seq: number;
  readonly created_at: string;
  /** `idle`: no turn is open. `waiting`: a prompt waits for a machine to connect. `running`: a
   * turn is being run. `stopping`: the person asked to stop it and it has not settled yet. */
  readonly state?: string;
  /** What its newest workspace's work is, as `Workspace.label` says: empty before it has one. */
  readonly workspace?: string;
  readonly agent?: string;
  readonly approvals?: boolean;
  /** What its next turn runs on, as its start or its latest prompt chose, "" each for the
   * agent's default. */
  readonly model?: string;
  readonly effort?: string;
};

export type SessionDetail = {
  readonly session: {
    readonly id: string;
    readonly project_id: string;
    readonly title: string;
    /** The sequence number of the session's latest event. A client that has seen it is up to date. */
    readonly last_seq: number;
    readonly created_at: string;
    /** `idle`: no turn is open. `waiting`: a prompt waits for a machine to connect. `running`: a
     * turn is being run. `stopping`: the person asked to stop it and it has not settled yet. */
    readonly state?: string;
    /** What its newest workspace's work is, as `Workspace.label` says: empty before it has one. */
    readonly workspace?: string;
    readonly agent?: string;
    readonly approvals?: boolean;
    /** What its next turn runs on, as its start or its latest prompt chose, "" each for the
     * agent's default. */
    readonly model?: string;
    readonly effort?: string;
  };
  readonly turns: ReadonlyArray<{
    readonly id: string;
    readonly ordinal: number;
    readonly prompt: string;
    readonly phase: string;
    readonly outcome?: string | null;
    /** The person asked to stop it and it has not settled yet. */
    readonly stopping: boolean;
    readonly created_at: string;
    /** The sequence number of the turn's first event, `turn.queued`. A client that follows this
     * turn alone asks for the events after `first_seq - 1`. */
    readonly first_seq?: number;
    /** What its prompt chose it to run on ("" each for the agent's default), and what it ran on
     * as the agent said it ("" until it says; `ran_effort` "" where the agent never says it). */
    readonly model?: string;
    readonly effort?: string;
    readonly ran_model?: string;
    readonly ran_effort?: string;
  }>;
  /** What its agent asks of the person and has not had answered, or whose answer has not
   * reached it yet. */
  readonly requests?: ReadonlyArray<{
    readonly id: string;
    readonly turn_id: string;
    readonly ask: string;
    readonly kind: string;
    readonly title: string;
    readonly reason?: string;
    readonly questions?: ReadonlyArray<{
      readonly id: string;
      readonly header?: string;
      readonly text: string;
      readonly options?: ReadonlyArray<string>;
    }>;
    readonly state: string;
    readonly deadline: string;
    /** For kind `publish`: what it asks, as `turn.request` said it. */
    readonly publish?: {
      /** `land`, or `pull_request` (a title, a description and a base too). */
      readonly tool: string;
      /** The landing that acts on the answer: `asking` until it comes (`GET /sessions/{id}/landings`). */
      readonly landing: string;
      /** The branch it pushes, `mend/<name>`: letters, digits, `.`, `_` and `-` only. */
      readonly branch: string;
      /** The project's repository, as the project names it (`github.com/acme/app`). */
      readonly repository: string;
      /** The session owner's Git login it goes under, as its forge names the account (`ada-gh`). */
      readonly login: string;
      /** The checkpoint the call saved the files as they were into, made by `tool`; its commit, and
       * when the save was made (UTC, RFC 3339). "See the change" is
       * `GET /sessions/{id}/diff?checkpoint=N`, or `mend diff <session> --checkpoint N`. */
      readonly checkpoint: number;
      readonly commit: string;
      readonly saved_at: string;
      /** The files it changes against the commit the session started from, in git's order, as many
       * as the ask holds (`cut` when there are more, `files_count` how many in all). */
      readonly files: ReadonlyArray<{
        /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
         * bytes in `path_hex`; its diff is in the whole one. */
        readonly path: string;
        readonly path_hex?: string;
        /** Where it came from, when it was renamed or copied. */
        readonly old_path?: string;
        readonly old_path_hex?: string;
        /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
        readonly status: string;
        readonly added: number;
        readonly removed: number;
        /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
        readonly binary: boolean;
        /** Of a session of several, the repository it is in. With no repository asked for, `path`
         * starts with its name, as the workspace lays it out. */
        readonly repository?: string;
      }>;
      readonly cut?: boolean;
      readonly files_count?: number;
      /** The files of the change a forge runs (workflows, CI config), found among every changed file,
       * never only those `files` shows: each named in the ask, and asked for even where the asking
       * is off. `forge_runs_cut` when there were more than the ask holds (`forge_runs_count` in all). */
      readonly forge_runs?: ReadonlyArray<{
        /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
         * bytes in `path_hex`; its diff is in the whole one. */
        readonly path: string;
        readonly path_hex?: string;
        /** Where it came from, when it was renamed or copied. */
        readonly old_path?: string;
        readonly old_path_hex?: string;
        /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
        readonly status: string;
        readonly added: number;
        readonly removed: number;
        /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
        readonly binary: boolean;
        /** Of a session of several, the repository it is in. With no repository asked for, `path`
         * starts with its name, as the workspace lays it out. */
        readonly repository?: string;
      }>;
      readonly forge_runs_cut?: boolean;
      readonly forge_runs_count?: number;
      /** The server could not read where the commit's symlinks lead: every changed file is taken
       * as one a forge may run, and the ask says so. */
      readonly forge_runs_unknown?: boolean;
      /** How many commits the push sends (the agent's own, and Mend's for work left uncommitted),
       * and the paths earlier commits among them hold that the change as a whole does not: a file
       * added and removed again is pushed too. `earlier_cut` when there were more than the ask
       * holds. */
      readonly commits?: number;
      readonly earlier?: ReadonlyArray<string>;
      readonly earlier_cut?: boolean;
      /** For `pull_request`: the base it goes into, and the title and description as the forge is
       * sent them. `base_default` is the repository's default branch as the server knows it: a base
       * that is not it is shown marked. */
      readonly base?: string;
      readonly base_default?: string;
      /** The repository's default branch could not be read when this was asked: `base` is the one
       * the agent named, and whether it is the default is not known. */
      readonly base_default_unread?: boolean;
      readonly title?: string;
      readonly body?: string;
      /** Read by the server from the title and description (`pull_request`) and from every commit
       * message the push sends (either tool): whom it would notify, by the forge's reading (each
       * `@name` and `@group/team`, each reference such as `#41` or GitLab's `!12`, and each closing
       * keyword with what it would close, as written: `Fixes #41`); and, for `pull_request`, each
       * link of the title and description as its words and its real address. */
      readonly notifies?: ReadonlyArray<string>;
      readonly links?: ReadonlyArray<{
        readonly words: string;
        readonly address: string;
        readonly image?: boolean;
      }>;
      /** How many of each there are in all; more than the ask holds when it is bounded (at most
       * 200 notified and 100 links, each entry at most 200 bytes): "and N more". */
      readonly notifies_count?: number;
      readonly links_count?: number;
      /** Of a session of several repositories: one entry per repository that has a change to push,
       * in the session's order. Empty for a session of one. */
      readonly parts?: ReadonlyArray<{
        readonly name: string;
        readonly repository: string;
        readonly login?: string;
        readonly commit?: string;
        readonly files?: ReadonlyArray<{
          /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
           * bytes in `path_hex`; its diff is in the whole one. */
          readonly path: string;
          readonly path_hex?: string;
          /** Where it came from, when it was renamed or copied. */
          readonly old_path?: string;
          readonly old_path_hex?: string;
          /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
          readonly status: string;
          readonly added: number;
          readonly removed: number;
          /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
          readonly binary: boolean;
          /** Of a session of several, the repository it is in. With no repository asked for, `path`
           * starts with its name, as the workspace lays it out. */
          readonly repository?: string;
        }>;
        readonly cut?: boolean;
        readonly files_count?: number;
        readonly forge_runs?: ReadonlyArray<{
          /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
           * bytes in `path_hex`; its diff is in the whole one. */
          readonly path: string;
          readonly path_hex?: string;
          /** Where it came from, when it was renamed or copied. */
          readonly old_path?: string;
          readonly old_path_hex?: string;
          /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
          readonly status: string;
          readonly added: number;
          readonly removed: number;
          /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
          readonly binary: boolean;
          /** Of a session of several, the repository it is in. With no repository asked for, `path`
           * starts with its name, as the workspace lays it out. */
          readonly repository?: string;
        }>;
        readonly forge_runs_cut?: boolean;
        readonly forge_runs_count?: number;
        readonly forge_runs_unknown?: boolean;
        readonly commits?: number;
        readonly earlier?: ReadonlyArray<string>;
        readonly earlier_cut?: boolean;
        readonly notifies?: ReadonlyArray<string>;
        readonly notifies_count?: number;
      }>;
      /** Of a session of several: repositories left out of the push (unchanged or removed), in words. */
      readonly skipped?: ReadonlyArray<string>;
      /** Of a session of several: files at the top of the workspace in no repository, which no
       * landing takes; the first of them, how many more, and whether there may be more than that. */
      readonly beside?: ReadonlyArray<string>;
      readonly beside_more?: number | null;
      readonly beside_cut?: boolean | null;
    } | null;
  }>;
};

export type PromptDraft = {
  readonly text: string;
  /** A model and effort for this turn and the ones after it: left out, the session's stay; ""
   * is the agent's default. */
  readonly model?: string | null;
  readonly effort?: string | null;
};

/** `queued`, `sending`, `running` or `settled`. A settled turn has an `outcome`: `completed`,
 * `failed` or `interrupted`. */
export type Turn = {
  readonly id: string;
  readonly ordinal: number;
  readonly prompt: string;
  readonly phase: string;
  readonly outcome?: string | null;
  /** The person asked to stop it and it has not settled yet. */
  readonly stopping: boolean;
  readonly created_at: string;
  /** The sequence number of the turn's first event, `turn.queued`. A client that follows this
   * turn alone asks for the events after `first_seq - 1`. */
  readonly first_seq?: number;
  /** What its prompt chose it to run on ("" each for the agent's default), and what it ran on
   * as the agent said it ("" until it says; `ran_effort` "" where the agent never says it). */
  readonly model?: string;
  readonly effort?: string;
  readonly ran_model?: string;
  readonly ran_effort?: string;
};

/** What `POST /sessions/{id}/interrupt` did. `result` is `idle` when no turn was open,
 * `settled` when a queued turn settled without being sent, and `stopping` when the agent is
 * being asked to stop. `turn_id` names the turn. */
export type InterruptResult = {
  readonly result: string;
  readonly turn_id?: string | null;
};

/** `GET /sessions/{id}/saves`, and the answer to `POST /sessions/{id}/stop`. */
export type Saves = {
  /** `live`: the work is saved as it goes. `stopping`: a stop asked for a final save and the
   * workspace has not answered. `saving`: the final save is made and ships. `saved`. `not_saved`. */
  readonly state: string;
  /** What a person reads: `saved`, `saving`, `saving as it goes`, or
   * `not saved · <why> · workspace kept`. */
  readonly label: string;
  readonly why?: string;
  /** The workspace is kept, whatever else happens, until its work is saved or discarded. */
  readonly workspace_kept?: boolean;
  /** Seconds since the last capture of any chain was registered, -1 when none was. */
  readonly last_secs?: number;
  readonly chains?: ReadonlyArray<{
    /** `repo`, `bulk-<platform>` or `home`. */
    readonly chain: string;
    /** Its newest registered capture: its place on the chain, and `auto`, `mark` or `final`. */
    readonly n: number;
    readonly kind: string;
    /** Seconds since it was registered. */
    readonly secs: number;
  }>;
  /** What the session's last restore on a new workspace came to: `restoring`, or `failed`, with
   * why; empty when there was none or it went well. */
  readonly restore?: string;
  readonly restore_why?: string;
  /** Workspaces that lost the session's worktree to another, with work no chain has. */
  readonly stale?: ReadonlyArray<{
    readonly workspace: string;
    /** The machine it is on: its id, which a discard names (`DiscardDraft.node`), and its name. */
    readonly node?: string;
    readonly machine?: string;
    /** `not saved · another workspace took over · workspace kept`. */
    readonly label: string;
    /** Captures it holds that no chain has. */
    readonly unsaved: number;
    readonly since_secs: number;
    /** What a person can do: `export`, and later `discard`. */
    readonly can?: ReadonlyArray<string>;
    /** Its last export: `asked`, `uploaded` (to a repository by URL: the server has the work and
     * pushes it), `exported`, `partial` (some repositories of a session of several exported and
     * others did not), `refused` or `failed`, the branch, its commit and why. */
    readonly export?: string;
    readonly branch?: string;
    readonly commit?: string;
    readonly export_why?: string;
    /** Of a session of several repositories, each repository's part of the last export. */
    readonly export_parts?: ReadonlyArray<{
      /** The repository's name in the session (`api`, `web`). */
      readonly repository: string;
      /** `pending`, `uploaded`, `exported`, `gone`, `refused` or `failed`. */
      readonly state: string;
      readonly commit?: string;
      readonly why?: string;
    }>;
  }>;
  /** Every workspace the session has had on each machine, newest first: computed from the
   * removal ledger's row, never stored. */
  readonly workspaces?: ReadonlyArray<{
    readonly node: string;
    /** Its machine's name, as a person knows it; "" when the machine has none. */
    readonly machine?: string;
    readonly workspace: string;
    /** Its incarnation on that machine: a removed one is never taken for the next. */
    readonly inc: number;
    /** `kept` (not confirmed saved, so kept), `saving` (an ask is open), `saved` (confirmed, not
     * removed yet), `removing`, and once removed: `gone` (lost on its own, or its machine was
     * forgotten), `stopped` (removed after its final save) or `discarded` (by its owner). A
     * removed label never changes. */
    readonly label: string;
    /** What a person reads. */
    readonly words: string;
    /** What the owner can do: `discard`, `export`. */
    readonly can?: ReadonlyArray<string>;
    readonly discarded_by?: string;
    readonly discarded_secs?: number;
    readonly removed_secs?: number;
    /** Kept only because it is the one saving as it goes, with nothing said against its work:
     * not stale, not kept for a reason, not discarded, its session's save not failed. Whether its
     * saves are holding now is the session's own `state` and `why`. */
    readonly saving?: boolean;
  }>;
  /** When the session stops on its own for being idle, in UTC, and what that does; empty when
   * it will not now (a turn is queued or running, it is stopped, or the server's idle stop is
   * off). */
  readonly idle_at?: string;
  readonly idle_words?: string;
  /** What its saves cost in the store. */
  readonly store?: {
    readonly bytes?: number;
    /** Of a session's: what no other session of its project names, which deleting it frees. */
    readonly only?: number;
    readonly captures?: number;
    readonly packs?: number;
    /** Bytes nothing names any more, still being deleted. */
    readonly deleting?: number;
  };
  /** After a restore that lost a pack: each chain that lost one, and how the owner may go on. */
  readonly recover?: ReadonlyArray<{
    readonly chain: string;
    /** The head that lost a pack, and how many packs it lacks. */
    readonly n: number;
    readonly lost: number;
    /** Earlier captures of the chain that name no lost pack, newest first: `n`, `kind`, `secs` ago. */
    readonly earlier?: ReadonlyArray<{
      /** `repo`, `bulk-<platform>` or `home`. */
      readonly chain: string;
      /** Its newest registered capture: its place on the chain, and `auto`, `mark` or `final`. */
      readonly n: number;
      readonly kind: string;
      /** Seconds since it was registered. */
      readonly secs: number;
    }>;
    /** What the owner can choose: `earlier`, `without`. */
    readonly can?: ReadonlyArray<string>;
  }>;
  /** What the owner chose after a lost pack, each time, newest last. */
  readonly chosen?: ReadonlyArray<string>;
};

/** `POST /sessions/{id}/export`: which stale workspace to export. */
export type ExportDraft = {
  readonly workspace: string;
};

/** What `POST /sessions/{id}/export` started: the branch it goes to. */
export type ExportStarted = {
  readonly workspace: string;
  readonly branch: string;
};

/** `POST /sessions/{id}/discard`. `workspace` and `node` name the workspace (empty for the only
 * one not removed). Without `confirm`, nothing changes: the answer says what would be lost and
 * the code to confirm with. */
export type DiscardDraft = {
  readonly workspace?: string;
  /** The machine: its id, or its name. */
  readonly node?: string;
  readonly confirm?: string;
};

export type DiscardAnswer = {
  /** `preview` or `discarded`. */
  readonly result: string;
  readonly node: string;
  /** The machine's name, as a person knows it; "" when it has none. */
  readonly machine?: string;
  readonly workspace: string;
  readonly label: string;
  /** What a discard loses, in a person's words. */
  readonly lost: string;
  /** The code that confirms it: it changes when the workspace's evidence does. */
  readonly code?: string;
};

/** `POST /sessions/{id}/delete`. Without `confirm`, nothing changes. */
export type DeleteDraft = {
  readonly confirm?: string;
};

export type DeleteAnswer = {
  /** `preview`, `deleted`, or `deleting` for a session deleted before. */
  readonly result: string;
  readonly lost: string;
  readonly code?: string;
  /** Why it cannot be deleted now, when it cannot. */
  readonly busy?: string;
  /** After the deletion: workspaces not removed yet, and saves not deleted yet. */
  readonly workspaces?: number;
  readonly captures?: number;
};

/** `POST /sessions/{id}/recover`: on `chain`, go on from `earlier` capture `n`, or `without` the
 * files that need a lost pack. Without `confirm` nothing changes. */
export type RecoverDraft = {
  readonly chain: string;
  readonly choice: string;
  readonly n?: number;
  readonly confirm?: string;
};

export type RecoverAnswer = {
  /** `preview` or `chosen`. */
  readonly result: string;
  readonly chain: string;
  readonly choice: string;
  /** The capture it goes on from, and the new head made of it. */
  readonly from: number;
  readonly n?: number;
  /** What going on this way loses, in a person's words, and the files named. */
  readonly lost: string;
  readonly files?: ReadonlyArray<string>;
  /** Files that need the lost pack, in all; `files` names at most a thousand. */
  readonly files_count?: number;
  readonly code?: string;
};

/** What saves cost in the store: bytes of packs and manifests, before sealing adds a few bytes
 * each MiB. */
export type StoreBytes = {
  readonly bytes?: number;
  /** Of a session's: what no other session of its project names, which deleting it frees. */
  readonly only?: number;
  readonly captures?: number;
  readonly packs?: number;
  /** Bytes nothing names any more, still being deleted. */
  readonly deleting?: number;
};

export type CheckpointList = {
  /** The commit the session started from, "" when no workspace said yet; "" for a session of
   * several, whose repositories each started from their own (`bases`). */
  readonly base: string;
  readonly checkpoints: ReadonlyArray<{
    readonly n: number;
    /** `made`, `making` (its save is registered, the commit is on its way), or `refused`. */
    readonly state: string;
    /** Why it is not made, in a person's words. */
    readonly why?: string;
    readonly commit?: string;
    readonly tree?: string;
    /** The workspace's HEAD then ("" when it had no commit) and its branch ("" when detached). */
    readonly head?: string;
    readonly branch?: string;
    /** What made it: `turn` (the end of turn `turn`), `landing`, `tool` (the agent's call of
     * one of Mend's tools, mid-turn), or `final` (a stop's save). */
    readonly made_by: string;
    readonly turn?: number;
    readonly turn_id?: string;
    /** Files whose clean filter or working-tree encoding the server did not run. */
    readonly foreign_count?: number;
    readonly foreign?: ReadonlyArray<string>;
    readonly notes?: ReadonlyArray<string>;
    readonly made_at?: string;
    /** Of a session of several, the repository it is of: checkpoint N has one for each, and
     * `gone` is the state of one that was not in the workspace when it was saved. */
    readonly repository?: string;
  }>;
  readonly bases?: ReadonlyArray<{
    readonly repository: string;
    /** "" when no workspace said yet. */
    readonly commit: string;
  }>;
};

/** `POST /sessions/{id}/land`: to `mend/<name>`; with no name, the branch the last landing went
 * to, or `mend/s-` and the session's first eight hex digits. */
export type LandDraft = {
  readonly name?: string;
  /** Of a session of several, land only this repository, by its name. */
  readonly repository?: string;
};

/** A landing as a person reads it. */
export type Landing = {
  readonly id: string;
  readonly branch: string;
  /** `marking`, `deriving`, `committing`, `asking` (an agent's call waits for the person's
   * answer), `pushing` while it goes on; then `pushed`, `partial` (some repositories of a
   * session of several pushed and others did not), `nothing`, `refused`, `declined` (the
   * person said no, or nobody answered in time, or the turn ended first) or `failed`. */
  readonly state: string;
  /** What it is doing, or what it came to, in a person's words. */
  readonly words: string;
  readonly why?: string;
  readonly checkpoint?: number;
  readonly commit?: string;
  /** Mend wrote `commit` for the work left uncommitted. */
  readonly mend_commit?: boolean;
  /** The project's repository, as the project names it. */
  readonly repository?: string;
  readonly asked_at: string;
  readonly done_at?: string;
  /** `person` (`POST /sessions/{id}/land`) or `tool` (the agent's call of `land`, asked). */
  readonly by?: string;
  /** Of a session of several: each repository's part, in the session's order. */
  readonly parts?: ReadonlyArray<{
    readonly repository: string;
    /** The repository's URL or path. */
    readonly url?: string;
    /** `pending`, `ready`, `pushing`, `pushed`, `nothing`, `gone`, `refused`, `declined` or `failed`. */
    readonly state: string;
    /** What happened to this repository, in a person's words. */
    readonly words: string;
    readonly why?: string;
    readonly commit?: string;
    readonly mend_commit?: boolean;
  }>;
  /** Of a session of several: files at the top of the workspace in no repository, which no
   * landing takes; the first of them, how many more, and whether there may be more than that. */
  readonly beside?: ReadonlyArray<string>;
  readonly beside_more?: number | null;
  readonly beside_cut?: boolean | null;
};

export type LandingList = {
  readonly landings: ReadonlyArray<{
    readonly id: string;
    readonly branch: string;
    /** `marking`, `deriving`, `committing`, `asking` (an agent's call waits for the person's
     * answer), `pushing` while it goes on; then `pushed`, `partial` (some repositories of a
     * session of several pushed and others did not), `nothing`, `refused`, `declined` (the
     * person said no, or nobody answered in time, or the turn ended first) or `failed`. */
    readonly state: string;
    /** What it is doing, or what it came to, in a person's words. */
    readonly words: string;
    readonly why?: string;
    readonly checkpoint?: number;
    readonly commit?: string;
    /** Mend wrote `commit` for the work left uncommitted. */
    readonly mend_commit?: boolean;
    /** The project's repository, as the project names it. */
    readonly repository?: string;
    readonly asked_at: string;
    readonly done_at?: string;
    /** `person` (`POST /sessions/{id}/land`) or `tool` (the agent's call of `land`, asked). */
    readonly by?: string;
    /** Of a session of several: each repository's part, in the session's order. */
    readonly parts?: ReadonlyArray<{
      readonly repository: string;
      /** The repository's URL or path. */
      readonly url?: string;
      /** `pending`, `ready`, `pushing`, `pushed`, `nothing`, `gone`, `refused`, `declined` or `failed`. */
      readonly state: string;
      /** What happened to this repository, in a person's words. */
      readonly words: string;
      readonly why?: string;
      readonly commit?: string;
      readonly mend_commit?: boolean;
    }>;
    /** Of a session of several: files at the top of the workspace in no repository, which no
     * landing takes; the first of them, how many more, and whether there may be more than that. */
    readonly beside?: ReadonlyArray<string>;
    readonly beside_more?: number | null;
    readonly beside_cut?: boolean | null;
  }>;
  /** The branch a landing with no name goes to now: the last one's that was not named, or the
   * session's own `mend/s-<id>` before any. */
  readonly unnamed_to?: string;
  /** The subject of the commit a landing writes for work left uncommitted, and so the title of a
   * pull request asked from it: the session's name as it is now (`landing_subject`). */
  readonly subject?: string;
};

/** `POST /sessions/{id}/answer`: the session owner's answer to request `request`. An approval
 * takes `decision`: `accept`, `accept_for_session`, `decline` or `cancel`. Questions take
 * `answers`. A `publish` request takes `accept` or `decline` only: each publish is asked on its
 * own, so `accept_for_session` is refused (400 `invalid`). */
export type AnswerDraft = {
  readonly request: string;
  readonly decision?: string;
  readonly answers?: ReadonlyArray<{
    readonly question: string;
    readonly answer: string;
  }>;
};

/** What answering did: `answered` when it was taken. A request that no longer waits answers
 * 409 with what became of it. */
export type AnswerResult = {
  readonly state: string;
};

export type SignInDraft = {
  readonly login: string;
  readonly password: string;
  /** The organization to act in; "" for the last one, or the first joined. */
  readonly organization?: string;
};

/** Who the request is. */
export type Me = {
  readonly person: string;
  readonly name: string;
  readonly login?: string;
  readonly organization: string;
  readonly organization_name: string;
  readonly role: string;
  readonly operator: boolean;
  /** `key` or `browser`. */
  readonly via: string;
  readonly organizations?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly role: string;
  }>;
  /** Where browsers reach the server: a request with a sign-in cookie must say it came from here. */
  readonly origin?: string;
  /** The server has one organization: a page need not name it. */
  readonly single_organization?: boolean;
};

export type Done = {
  readonly result: string;
  readonly detail?: string;
};

export type SwitchDraft = {
  readonly organization: string;
};

export type PasswordDraft = {
  /** The current one; "" when the account has none yet. */
  readonly old?: string;
  readonly new: string;
};

export type ResetDraft = {
  readonly token: string;
  readonly password: string;
};

export type TokenDraft = {
  readonly token: string;
};

export type InvitationLook = {
  readonly organization: string;
  readonly role: string;
  /** `open`, `accepted`, `revoked` or `expired`. */
  readonly state: string;
};

export type AcceptDraft = {
  readonly token: string;
  /** For a new account: its name, login and password. Signed in, leave them out. */
  readonly name?: string;
  readonly login?: string;
  readonly password?: string;
  /** With a name, a key for this machine is made and shown once. */
  readonly key_name?: string;
};

export type Accepted = {
  readonly person: string;
  readonly organization: string;
  readonly role: string;
  readonly key?: string;
};

export type Org = {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly members: ReadonlyArray<{
    readonly person: string;
    readonly name: string;
    readonly login?: string;
    readonly role: string;
    readonly joined_at: string;
  }>;
};

export type InvitationDraft = {
  /** `owner` or `member`. */
  readonly role?: string;
  readonly days?: number;
  readonly note?: string;
};

export type Invitation = {
  readonly id: string;
  readonly role: string;
  readonly state: string;
  readonly note?: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly by: string;
  /** The link's secret, shown once when it is made. */
  readonly token?: string;
  readonly link?: string;
};

export type InvitationList = {
  readonly invitations: ReadonlyArray<{
    readonly id: string;
    readonly role: string;
    readonly state: string;
    readonly note?: string;
    readonly created_at: string;
    readonly expires_at: string;
    readonly by: string;
    /** The link's secret, shown once when it is made. */
    readonly token?: string;
    readonly link?: string;
  }>;
};

export type RoleDraft = {
  readonly role: string;
};

/** A one-time link, shown once. */
export type Link = {
  readonly token: string;
  readonly link: string;
  readonly expires_in_hours: number;
};

export type AuditPage = {
  readonly events: ReadonlyArray<{
    readonly id: number;
    readonly at: string;
    readonly actor: string;
    readonly actor_name: string;
    /** The actor's login, beside their name: two people may share a name. "" for the server. */
    readonly actor_login?: string;
    readonly action: string;
    readonly subject: string;
    /** What `subject` names, read now (`AuditAction.subject`): a person as "Name (login)", a key,
     * a machine or an organization by its name, a project by its name when the reader sees it,
     * and for a session whose it was. "" when there is none, or it is not the reader's to read
     * (another member's private project). People and machines keep their rows when they go. */
    readonly subject_name?: string;
    /** JSON: names and ids, never a secret. */
    readonly detail: string;
  }>;
};

export type Departed = {
  readonly projects: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly creator: string;
    readonly creator_name: string;
  }>;
  readonly sessions: ReadonlyArray<{
    readonly person: string;
    readonly name: string;
    readonly session: string;
    /** Whether its work is saved: `saved`, or how far its stop has got. */
    readonly save: string;
    readonly why?: string;
    /** The machines that still hold a workspace of it. */
    readonly on?: ReadonlyArray<string>;
  }>;
};

export type ShareDraft = {
  readonly shared: boolean;
};

/** `POST /projects/{id}/name`: the project's new name, checked as a new project's is. */
export type RenameDraft = {
  readonly name: string;
};

/** `GET /projects/{id}/deletion`: what deleting the project would do, and the code that confirms
 * it. `busy`: why it cannot be deleted now ("" when it can). `unsaved`: each workspace whose work
 * is not saved, which goes only when the deletion says `discard_unsaved`. */
export type ProjectDeletion = {
  readonly sessions: number;
  readonly others?: ReadonlyArray<{
    readonly person: string;
    readonly name: string;
    readonly sessions: number;
  }>;
  readonly busy?: string;
  readonly unsaved?: ReadonlyArray<string>;
  readonly lost: string;
  readonly code: string;
  /** The project's name, so the person sees it is the one they mean. */
  readonly name?: string;
  /** Each session that goes with it, in id order: what goes with it in words, and whether it has
   * changes never pushed (`unlanded`). */
  readonly each?: ReadonlyArray<{
    readonly session: string;
    readonly label: string;
    readonly lost: string;
    readonly unlanded?: boolean;
  }>;
};

/** `POST /projects/{id}/deletion`: the project deleted, confirming `code` as the preview gave it.
 * Refused with 409 `changed` when the project changed since, `busy` while a turn runs or a landing
 * is open, `unsaved` while a workspace holds work not saved and `discard_unsaved` is not set. */
export type DeletionDraft = {
  readonly code: string;
  readonly discard_unsaved?: boolean;
};

/** What a deletion did: how many sessions went with the project. */
export type ProjectDeleted = {
  readonly sessions: number;
};

/** `GET /auth/me/deletion` and `GET /operator/people/{id}/deletion`: what deleting the account
 * would do, and the code that confirms it. */
export type AccountDeletion = {
  readonly person: string;
  readonly name: string;
  readonly login?: string;
  readonly organizations: number;
  readonly sole_owner_orgs?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
  }>;
  readonly last_operator?: boolean;
  readonly private_projects: number;
  readonly private_sessions: number;
  readonly shared_sessions: number;
  readonly personal_machines: number;
  readonly busy?: string;
  readonly unsaved?: ReadonlyArray<string>;
  readonly lost: string;
  readonly code: string;
};

export type AccountDeletionDraft = {
  /** The confirmation code from the deletion preview. */
  readonly code: string;
  /** Discard unsaved work in private-project workspaces. */
  readonly discard_unsaved?: boolean;
  /** The current password; "" when the account has none yet. */
  readonly password?: string;
};

/** What an account deletion did. */
export type AccountDeleted = {
  readonly private_projects: number;
  readonly private_sessions: number;
  readonly shared_sessions_stopped: number;
  readonly personal_machines: number;
};

/** `GET /org/deletion` and `GET /operator/organizations/{id}/deletion`: what deleting the
 * organization would do, and the code that confirms it. */
export type OrgDeletion = {
  readonly id: string;
  readonly name: string;
  readonly projects: number;
  readonly sessions: number;
  readonly live_sessions: number;
  readonly machines: number;
  readonly members: number;
  readonly last_organization?: boolean;
  readonly busy?: string;
  readonly unsaved?: ReadonlyArray<string>;
  readonly lost: string;
  readonly code: string;
};

export type OrgDeletionDraft = {
  /** The confirmation code from the deletion preview. */
  readonly code: string;
  /** Discard unsaved work in workspaces. */
  readonly discard_unsaved?: boolean;
  /** The owner's current password; "" when the account has none yet. */
  readonly password?: string;
};

/** What an organization deletion did. */
export type OrgDeleted = {
  readonly projects: number;
  readonly sessions: number;
  readonly machines: number;
  readonly members_removed: number;
};

/** `POST /projects/{id}/address`: repository `repository` (from 1) of the project at `url`, an
 * address that must share its history (docs/blood-projects.md). Refused with 409 and a code when
 * it cannot be shown to (`no_shared_history`, `not_readable`, `unreached`, `too_large`,
 * `unchecked`), when the address changed since it was checked (`moved`), or while a landing
 * pushes (`landing`). */
export type AddressDraft = {
  readonly url: string;
  readonly repository?: number;
};

/** What an address change did: `changed` or `unchanged`, and the rules of the project's network
 * policy that open the old address's repository or the new one's and nothing wider, with the
 * command that removes each, offered as a choice: the repository is fetched through its own
 * binding now. A rule for the whole host is not named. */
export type AddressAnswer = {
  readonly result: string;
  readonly rules?: ReadonlyArray<{
    readonly host: string;
    readonly ports?: ReadonlyArray<number>;
    readonly paths?: ReadonlyArray<string>;
  }>;
  readonly commands?: ReadonlyArray<string>;
};

/** `POST /projects/check-address`: an address looked at before a project is added with it. */
export type AddressCheckDraft = {
  readonly url: string;
};

/** What the look found. `reach`: `readable` (git answered, with the person's Git login for its
 * host when they have one), `private` (it needs a login, and they have none for the host: a
 * forge answers a private repository and a missing one alike), `not_found` (their Git login for
 * the host reads nothing there), `login_refused` (the host did not take their Git login: 401,
 * expired or revoked), `unreachable` (no answer: no address for the name, no
 * connection, a certificate that does not verify, an address the server may not reach),
 * `unclear` (no answer in time, or one that is not git's), `local` (a path on a machine: nothing
 * to look at), `unchecked` (an address this server does not look at, or a server that keeps no
 * logins). `host` is the address's host, and `words` say what was found, for a person. */
export type AddressCheck = {
  readonly reach: string;
  readonly host?: string;
  readonly words?: string;
};

export type KeyList = {
  readonly keys: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly organization: string;
    readonly created_at: string;
    readonly expires_at?: string;
    readonly state: string;
    /** The key itself, shown once when it is made. */
    readonly key?: string;
  }>;
};

export type KeyDraft = {
  readonly name: string;
  /** 0: it never expires. At most 365. */
  readonly days?: number;
};

export type Key = {
  readonly id: string;
  readonly name: string;
  readonly organization: string;
  readonly created_at: string;
  readonly expires_at?: string;
  readonly state: string;
  /** The key itself, shown once when it is made. */
  readonly key?: string;
};

export type OperatorOrgList = {
  readonly organizations: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly members: number;
    readonly owners: number;
    readonly open_sessions: number;
    /** -1 when it has no limit. */
    readonly max_open_sessions: number;
    readonly created_at: string;
  }>;
};

export type OrgDraft = {
  readonly name: string;
  readonly days?: number;
};

export type OrgMade = {
  readonly id: string;
  readonly name: string;
  /** The first owner's invitation, shown once. */
  readonly token: string;
  readonly link: string;
};

export type LimitDraft = {
  /** -1 for no limit. */
  readonly max_open_sessions: number;
};

/** `GET /org/budget` and `GET /operator/organizations/{id}/budget`: organization ceilings and
 * consumption, the caller's own ceilings and consumption (for `/org/budget`), per-member rows
 * (for organization owners and the operator), and UTC reset timestamps. */
export type BudgetView = {
  readonly organization_id: string;
  readonly organization_name: string;
  /** Resource budget ceilings for one organization or member. `-1` means unlimited; `0` blocks new
   * work for that resource. */
  readonly organization_limits: {
    readonly max_open_sessions?: number;
    readonly max_turns_per_day?: number;
    readonly max_tokens_per_month?: number;
    readonly max_store_bytes?: number;
  };
  /** Current resource consumption for one organization or member. */
  readonly organization_usage: {
    readonly open_sessions?: number;
    readonly turns_today?: number;
    readonly tokens_this_month?: number;
    readonly store_bytes?: number;
  };
  /** Resource budget ceilings for one organization or member. `-1` means unlimited; `0` blocks new
   * work for that resource. */
  readonly member_limits?: {
    readonly max_open_sessions?: number;
    readonly max_turns_per_day?: number;
    readonly max_tokens_per_month?: number;
    readonly max_store_bytes?: number;
  };
  /** Current resource consumption for one organization or member. */
  readonly member_usage?: {
    readonly open_sessions?: number;
    readonly turns_today?: number;
    readonly tokens_this_month?: number;
    readonly store_bytes?: number;
  };
  readonly members?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly role: string;
    /** Resource budget ceilings for one organization or member. `-1` means unlimited; `0` blocks new
     * work for that resource. */
    readonly limits: {
      readonly max_open_sessions?: number;
      readonly max_turns_per_day?: number;
      readonly max_tokens_per_month?: number;
      readonly max_store_bytes?: number;
    };
    /** Current resource consumption for one organization or member. */
    readonly usage: {
      readonly open_sessions?: number;
      readonly turns_today?: number;
      readonly tokens_this_month?: number;
      readonly store_bytes?: number;
    };
  }>;
  readonly day_resets_at: string;
  readonly month_resets_at: string;
};

/** `POST /org/members/{id}/budget` and `POST /operator/organizations/{id}/budget`. Each field
 * defaults to `-2` (leave unchanged); `-1` clears to unlimited; `0` blocks new work; positive
 * values set the ceiling. */
export type BudgetDraft = {
  readonly max_open_sessions?: number;
  readonly max_turns_per_day?: number;
  readonly max_tokens_per_month?: number;
  readonly max_store_bytes?: number;
};

export type OperatorPeople = {
  readonly people: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly login?: string;
    readonly organizations: number;
    readonly operator: boolean;
    readonly disabled: boolean;
  }>;
};

/** `GET /server/error-reporting`, for anyone signed in: where this server sends its error reports
 * now, `off`, `makers` (the people who make Mend) or `own` (its operator's Sentry). */
export type ReportsView = {
  readonly to: string;
};

/** `GET /operator/error-reporting`, the operator's: where reports go (`to`), where the last yes was
 * for (`agreed`) and where the server found they may go at start (`found`), with why they are off
 * when they are (`why_off`: `never_on`, `switched_off`, `changed_destination`, `none_found`, `unread`, or ""), the
 * operator's own Sentry's `host` when `found` is `own`, who changed it and when, its `revision`, and
 * the export's counts since the server started, the last failure being a code. Never a DSN. */
export type OperatorReports = {
  readonly to: string;
  readonly agreed?: string;
  readonly found: string;
  readonly why_off?: string;
  readonly host?: string;
  readonly changed_by?: string;
  readonly changed_secs?: number;
  readonly revision: number;
  readonly sent?: number;
  readonly failed?: number;
  readonly withheld?: number;
  readonly last_failure?: string;
  /** The names of the connected machines that send nothing where reports may go: those whose
   * owner said no for them, and under the operator's own Sentry those with none of their own. */
  readonly nodes_without?: ReadonlyArray<string>;
};

/** `POST /operator/error-reporting`: on, to the destination the operator was shown (`to`: `makers`
 * or `own`), or off (`on` false, `to` ignored), if the setting is still at `revision`. Refused with
 * 409 `changed` when the revision moved or the server found another destination than `to`, and
 * 409 `no_sentry` when it found none. */
export type ReportsDraft = {
  readonly on: boolean;
  readonly to?: string;
  readonly revision: number;
};

export type ApprovalDraft = {
  /** What the machine calls itself, for the person to recognise. */
  readonly machine: string;
  /** The SHA-256 of the key it made and keeps, in hex. */
  readonly key_sha256: string;
  /** The secret it asks after the approval with. */
  readonly poll: string;
  /** `login`, for `mend login`'s key, or `machine`, for pairing a machine that runs workspaces, whose key is then its node token. */
  readonly kind?: string;
  /** For a machine: its platform and its mend-node's version, as it says them. */
  readonly platform?: string;
  readonly version?: string;
};

export type ApprovalStarted = {
  readonly id: string;
  readonly code: string;
  readonly url: string;
  readonly expires_in_secs: number;
};

export type PollDraft = {
  readonly poll: string;
};

export type ApprovalState = {
  readonly state: string;
};

export type LoginList = {
  readonly logins: ReadonlyArray<{
    readonly agent: string;
    readonly kind: string;
    readonly hint?: string;
    readonly endpoint_host?: string;
    readonly state: string;
    readonly why?: string;
    readonly expires_at?: string;
    readonly refreshed_at?: string;
    readonly refresh_error?: string;
    readonly connected_at: string;
  }>;
};

/** `GET /agents/{agent}/models`: the newest list of models the agent gave for the caller's own
 * login, with the agent's version and when; empty before the caller's first session with it.
 * The list fills a picker; the agent alone decides what it takes. */
export type AgentModels = {
  readonly agent: string;
  readonly version?: string;
  readonly at?: string;
  readonly models?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly efforts?: ReadonlyArray<string>;
    readonly default_effort?: string;
    readonly default?: boolean;
  }>;
};

export type LoginDraft = {
  readonly agent: string;
  readonly kind: string;
  readonly secret: string;
  readonly endpoint?: string;
};

/** A login as its person sees it, never its secret. `state` is `ok` or `refused`, with the
 * provider's words in `why`. `expires_at` (UTC) is when the copies' access token lapses, for a
 * subscription; the server refreshes it before then. `refresh_error` is the last refresh's
 * failure, when it is still being tried. */
export type LoginView = {
  readonly agent: string;
  readonly kind: string;
  readonly hint?: string;
  readonly endpoint_host?: string;
  readonly state: string;
  readonly why?: string;
  readonly expires_at?: string;
  readonly refreshed_at?: string;
  readonly refresh_error?: string;
  readonly connected_at: string;
};

export type GitLoginList = {
  readonly logins: ReadonlyArray<{
    readonly forge: string;
    readonly host: string;
    readonly account: string;
    readonly hint?: string;
    readonly scopes?: string;
    readonly expires_at?: string;
    readonly state: string;
    readonly why?: string;
    readonly checked_at: string;
    readonly connected_at: string;
  }>;
};

export type GitLoginDraft = {
  /** `github` or `gitlab`. */
  readonly forge: string;
  /** The forge's host, with :PORT when not 443; "" for github.com or gitlab.com. */
  readonly host?: string;
  /** A personal access token, checked with the forge before it is kept. */
  readonly token: string;
};

/** A Git login as its person sees it, never its token: whose account the forge said it is, the
 * last four characters of the token, its scopes when the forge says them, and when it lapses.
 * `state` is `ok`, or `refused` once the forge refused it. */
export type GitLoginView = {
  readonly forge: string;
  readonly host: string;
  readonly account: string;
  readonly hint?: string;
  readonly scopes?: string;
  readonly expires_at?: string;
  readonly state: string;
  readonly why?: string;
  readonly checked_at: string;
  readonly connected_at: string;
};

/** `POST /projects/{id}/git`: whether the caller's own Git login may be used for the project's
 * repositories: `allow` (it is lent to their sessions' proxies for them) or `without` (they are
 * cloned with no login). For every repository reached over HTTPS, or the one `repository` names.
 * An answer holds for each repository's URL as it is now: a URL changed later asks again. */
export type GitAnswerDraft = {
  readonly answer: string;
  readonly repository?: string;
};

/** How many repositories the answer was kept for, and their URLs, normalized: what the caller
 * agreed to, shown to them alone. */
export type GitAnswered = {
  readonly answered: number;
  readonly repositories?: ReadonlyArray<string>;
};

/** `POST /sessions/{id}/pull-requests`: a pull request on GitHub for a landing of the session (the
 * last that pushed when `landing` is empty), into `base` (the repository's default branch when
 * empty). With no `title` (or an empty one: GitHub needs one), and with no `body`, they are the
 * preview's words (`PullRequestPreview`): never the session's. A `body` of "" sends none. */
export type PullRequestDraft = {
  readonly landing?: string;
  /** Of a session of several, which repository to open the pull request in, by its name. */
  readonly repository?: string;
  readonly base?: string;
  readonly title?: string;
  /** Absent: the preview's words. "": no description. Anything else: sent as it stands. */
  readonly body?: string | null;
};

export type PullRequest = {
  readonly id: string;
  /** `github` (a pull request, `#12`) or `gitlab` (a merge request, `!12`). */
  readonly forge?: string;
  readonly landing: string;
  readonly repository: string;
  /** Of a session of several, the repository's name (`api`, `web`). */
  readonly repository_name?: string;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  /** `asked`, `open`, `merging` while live; then `merged`, `closed`, `refused` or `failed`. */
  readonly state: string;
  readonly words: string;
  readonly why?: string;
  readonly number?: number;
  readonly url?: string;
  readonly asked_at: string;
  readonly read_at?: string;
  readonly head_sha?: string;
  readonly methods?: ReadonlyArray<string>;
  /** The ways its repository allows to merge, each with its words: `methods` with what each does. */
  readonly ways?: ReadonlyArray<{
    readonly way: string;
    readonly words: string;
  }>;
  /** Someone pushed to its branch since the session's last landing to it: the head the forge
   * last gave is not the commit that landing pushed, in a person's words. "" when it is, or
   * either is not known, or the head was read before that landing pushed. Worked out each time
   * it is shown; the next landing ends it. */
  readonly pushed_since?: string;
  readonly merged_sha?: string;
  /** Why the last merge asked was not done ("" when none was refused): kept until another is
   * asked, or it is merged or closed; a read of GitHub never clears it. */
  readonly merge_why?: string;
};

export type PullRequestList = {
  readonly pull_requests: ReadonlyArray<{
    readonly id: string;
    /** `github` (a pull request, `#12`) or `gitlab` (a merge request, `!12`). */
    readonly forge?: string;
    readonly landing: string;
    readonly repository: string;
    /** Of a session of several, the repository's name (`api`, `web`). */
    readonly repository_name?: string;
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    /** `asked`, `open`, `merging` while live; then `merged`, `closed`, `refused` or `failed`. */
    readonly state: string;
    readonly words: string;
    readonly why?: string;
    readonly number?: number;
    readonly url?: string;
    readonly asked_at: string;
    readonly read_at?: string;
    readonly head_sha?: string;
    readonly methods?: ReadonlyArray<string>;
    /** The ways its repository allows to merge, each with its words: `methods` with what each does. */
    readonly ways?: ReadonlyArray<{
      readonly way: string;
      readonly words: string;
    }>;
    /** Someone pushed to its branch since the session's last landing to it: the head the forge
     * last gave is not the commit that landing pushed, in a person's words. "" when it is, or
     * either is not known, or the head was read before that landing pushed. Worked out each time
     * it is shown; the next landing ends it. */
    readonly pushed_since?: string;
    readonly merged_sha?: string;
    /** Why the last merge asked was not done ("" when none was refused): kept until another is
     * asked, or it is merged or closed; a read of GitHub never clears it. */
    readonly merge_why?: string;
  }>;
};

/** What asking for a pull request would send from landing `landing` (`head`) into `base` ("" for
 * the repository's default branch): the title and body an ask with neither gets. `from` is
 * `commits` when they are the agent's own commits' words, `mend` when they are Mend's. */
export type PullRequestPreview = {
  readonly landing: string;
  readonly head: string;
  readonly base?: string;
  readonly title: string;
  readonly body: string;
  /** `commits` when the words are the agent's own commits', `mend` when they are Mend's. */
  readonly from: string;
  /** The forge an ask would go to, as the Git login that would make it decides: `github` (a
   * pull request) or `gitlab` (a merge request). */
  readonly forge?: string;
  /** Of a session of several, the repository's name and address. */
  readonly repository_name?: string;
  readonly repository?: string;
};

/** A pull request asked for from a landing. `state` is `asked`, `open`, `merging`, `merged`,
 * `closed`, `refused` or `failed`; `words` say it for a person, and `read_at` when GitHub was last
 * read for it ("" before). `head_sha` is the head GitHub last showed, which a merge names as the
 * one the person saw; `methods` the merge methods its repository allows, empty until read;
 * `merged_sha` the commit it was merged as.
 * A way a repository allows to merge: its code (`merge`, `squash`, `rebase` on GitHub;
 * `merge`, `fast_forward`, `rebase_merge`, `squash` on GitLab) and what it does, in words. */
export type MergeWay = {
  readonly way: string;
  readonly words: string;
};

/** A merge asked of pull request `pull`: with `method` (one of its `ways`; "" when the repository
 * allows one), while its head is `head`, the one the person saw (`head_sha`). */
export type MergeDraft = {
  readonly pull: string;
  readonly method?: string;
  readonly head: string;
};

/** A project's network policy (docs/blood-git-logins.md, 6). `standard`: the public internet,
 * less private, metadata and host addresses. `restricted`: only `hosts`, with what every
 * workspace keeps whatever the policy says (its agent's login, its Git logins and its project's
 * repositories, fetched). Revision 0 is the Standard every project has until an owner changes it. */
export type NetworkPolicy = {
  readonly project: string;
  readonly mode: string;
  readonly hosts?: ReadonlyArray<{
    readonly host: string;
    readonly ports?: ReadonlyArray<number>;
    readonly paths?: ReadonlyArray<string>;
  }>;
  readonly revision: number;
  readonly changed_by?: string;
  readonly changed_at?: string;
  /** How far it has reached the project's workspaces on machines: `current` of `workspaces` are
   * on this revision, swapped in with what it no longer allows closed; each of `behind` is not,
   * and says why. Only what a node said on a channel open now counts. */
  readonly workspaces?: number;
  readonly current?: number;
  readonly behind?: ReadonlyArray<{
    readonly session: string;
    readonly machine: string;
    readonly why: string;
  }>;
  /** Sessions on machines whose workspace runs nothing now: each starts on the policy. */
  readonly asleep?: number;
  /** More sessions are on machines than were counted. */
  readonly more?: boolean;
};

/** A change of a project's network policy: the whole policy, and the revision the asker read.
 * Refused with 409 `stale` when another change came first: read it again, and decide again. */
export type NetworkDraft = {
  readonly mode: string;
  readonly hosts?: ReadonlyArray<{
    readonly host: string;
    readonly ports?: ReadonlyArray<number>;
    readonly paths?: ReadonlyArray<string>;
  }>;
  readonly revision: number;
};

/** A project's variables and secrets at `revision`, which every change moves; 0 before the first.
 * They apply to a session's agent from its next message. `reach`: who the secrets reach beyond the
 * project's owner, in one sentence a client shows beside them: "" when the project is not shared
 * or has no secrets. `may_change`: whether the reader may change them, decided as a change is
 * (`ChangeEnv`), so a client offers no change it would be refused. `keeps_secrets`: whether this
 * server keeps secrets at all (it was started with its master key): without, only variables are
 * set, and a client says so before anyone types a secret. */
export type ProjectEnv = {
  readonly project: string;
  readonly revision: number;
  readonly variables?: ReadonlyArray<{
    readonly name: string;
    readonly value?: string;
    readonly delivery?: string;
    readonly placeholder?: string;
    readonly header?: string;
    readonly hosts?: ReadonlyArray<string>;
    readonly ports?: ReadonlyArray<number>;
    readonly methods?: ReadonlyArray<string>;
    readonly paths?: ReadonlyArray<string>;
    readonly unreached?: ReadonlyArray<string>;
    readonly set_by?: string;
    readonly set_at?: string;
  }>;
  readonly secrets?: ReadonlyArray<{
    readonly name: string;
    readonly value?: string;
    readonly delivery?: string;
    readonly placeholder?: string;
    readonly header?: string;
    readonly hosts?: ReadonlyArray<string>;
    readonly ports?: ReadonlyArray<number>;
    readonly methods?: ReadonlyArray<string>;
    readonly paths?: ReadonlyArray<string>;
    readonly unreached?: ReadonlyArray<string>;
    readonly set_by?: string;
    readonly set_at?: string;
  }>;
  readonly reach?: string;
  readonly may_change?: boolean;
  readonly keeps_secrets?: boolean;
};

export type EnvDraft = {
  /** All made, or none. */
  readonly changes: ReadonlyArray<{
    readonly name: string;
    /** `variable` or `secret`. */
    readonly lane?: string;
    /** A variable's value, or a secret's: a secret's is never read back. */
    readonly value?: string;
    /** A secret's: `direct`, in the workspace's environment, or `brokered`, put in by the workspace's proxy. */
    readonly delivery?: string;
    /** A Brokered secret's header. */
    readonly header?: string;
    /** A Brokered secret's hosts: names, never addresses or wildcards. */
    readonly hosts?: ReadonlyArray<string>;
    /** A Brokered secret's ports: 443 when none are given. */
    readonly ports?: ReadonlyArray<number>;
    /** The methods a Brokered secret goes with: any when none are given. */
    readonly methods?: ReadonlyArray<string>;
    /** The path prefixes a Brokered secret goes to: any when none are given. */
    readonly paths?: ReadonlyArray<string>;
    /** Keep a Brokered secret's value and change only where it goes: only narrowing it. */
    readonly keep?: boolean;
    /** Remove `name`, whichever lane it is in. */
    readonly remove?: boolean;
    /** A secret set over a variable of the same name, which it replaces in the same change. Only a variable moves, to the secrets. */
    readonly move?: boolean;
  }>;
  /** The revision the asker read. */
  readonly revision: number;
};

export type MachineList = {
  readonly machines: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    /** `organization`, or `person` with `owner` its owner's name. */
    readonly whose: string;
    readonly owner?: string;
    /** `connected`, `away`, `drained`, `removing` or `never` (paired, never heard). */
    readonly state: string;
    /** Seconds since this server last heard it, -1 for never; where it heard it from. */
    readonly seen_secs?: number;
    readonly addr?: string;
    /** What the machine said of itself. */
    readonly version?: string;
    readonly platform?: string;
    /** Its own slots, and the person's limit (0 for none). */
    readonly slots?: number;
    readonly max_sessions?: number;
    readonly min_memory_mib?: number;
    readonly min_disk_mib?: number;
    /** Hot standby workspaces configured, ready, and warming on this machine. */
    readonly standby_target?: number;
    readonly standbys_ready?: number;
    readonly standbys_warming?: number;
    /** Free memory and disk it last said it has, and how many seconds ago; -1 for never. */
    readonly free_memory_mib?: number;
    readonly free_disk_mib?: number;
    readonly reported_secs?: number;
    /** Sessions placed on it, and of those, with a turn open. */
    readonly sessions?: number;
    readonly running?: number;
    /** Its workspace image, as it said: which, `ready`, `preparing` or `failed` ("" before it said),
     * and why, in its words. A machine that is preparing or failed takes no new workspace. */
    readonly image?: string;
    readonly image_state?: string;
    readonly image_why?: string;
    /** The server's version and the machine's differ in a way that stops it: what to do. */
    readonly version_problem?: string;
    /** Another member's own machine, as an owner sees it: only what it is, whose, and when it was
     * last heard. Its person's alone to manage; an owner may remove it. */
    readonly limited?: boolean;
  }>;
  /** This server's version, for comparing. */
  readonly server_version?: string;
};

/** `POST /machines/{id}`: `rename` (with `name`), `drain`, `undrain`, `limit` (with any of
 * `sessions`, `memory_mib`, `disk_mib`, `standbys`; -1 keeps one), or `forget` (with the `confirm`
 * code its preview gave). Removing is `POST /machines/{id}/remove`. */
export type MachineChange = {
  readonly action: string;
  readonly name?: string;
  readonly sessions?: number;
  readonly memory_mib?: number;
  readonly disk_mib?: number;
  readonly standbys?: number;
  readonly confirm?: string;
};

export type MachineChanged = {
  /** One machine, for `mend nodes`. */
  readonly machine: {
    readonly id: string;
    readonly name: string;
    /** `organization`, or `person` with `owner` its owner's name. */
    readonly whose: string;
    readonly owner?: string;
    /** `connected`, `away`, `drained`, `removing` or `never` (paired, never heard). */
    readonly state: string;
    /** Seconds since this server last heard it, -1 for never; where it heard it from. */
    readonly seen_secs?: number;
    readonly addr?: string;
    /** What the machine said of itself. */
    readonly version?: string;
    readonly platform?: string;
    /** Its own slots, and the person's limit (0 for none). */
    readonly slots?: number;
    readonly max_sessions?: number;
    readonly min_memory_mib?: number;
    readonly min_disk_mib?: number;
    /** Hot standby workspaces configured, ready, and warming on this machine. */
    readonly standby_target?: number;
    readonly standbys_ready?: number;
    readonly standbys_warming?: number;
    /** Free memory and disk it last said it has, and how many seconds ago; -1 for never. */
    readonly free_memory_mib?: number;
    readonly free_disk_mib?: number;
    readonly reported_secs?: number;
    /** Sessions placed on it, and of those, with a turn open. */
    readonly sessions?: number;
    readonly running?: number;
    /** Its workspace image, as it said: which, `ready`, `preparing` or `failed` ("" before it said),
     * and why, in its words. A machine that is preparing or failed takes no new workspace. */
    readonly image?: string;
    readonly image_state?: string;
    readonly image_why?: string;
    /** The server's version and the machine's differ in a way that stops it: what to do. */
    readonly version_problem?: string;
    /** Another member's own machine, as an owner sees it: only what it is, whose, and when it was
     * last heard. Its person's alone to manage; an owner may remove it. */
    readonly limited?: boolean;
  };
  /** What happens now, in a person's words. */
  readonly said: string;
  /** For `forget` without its code: what is lost, and the code. */
  readonly lost?: ReadonlyArray<string>;
  readonly code?: string;
};

export type SessionMachines = {
  readonly machines: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly connected: boolean;
    /** "" when it can take it. */
    readonly why_not?: string;
    /** The session runs there now. */
    readonly here?: boolean;
  }>;
  /** In one line: where it runs or would, or why it waits. */
  readonly said: string;
};

/** A page of summaries. `next`, when not "", is the id to ask after for the next page. `cursor`
 * was taken before the page was read: follow `GET /summaries/feed` from the first page's. */
export type SummaryList = {
  readonly sessions: ReadonlyArray<{
    readonly id: string;
    readonly project_id: string;
    readonly project_name: string;
    readonly title: string;
    readonly owner_id: string;
    readonly owner_name: string;
    /** `codex` or `claude`. */
    readonly agent: string;
    /** `idle`, `starting`, `running`, `waiting_on_you` (an agent's request), `waiting` (for
     * something else: `waiting_on` says whom, `waiting_reason` why), `stopping`, `completed`,
     * `failed` or `stopped`. */
    readonly state: string;
    /** Who must act for it to go on: `request` (its owner answers the agent), `login` (its owner
     * connects or fixes a login), `git_consent` (its owner answers about a Git login),
     * `operator` (whoever runs the server), `machine` (a machine must come or free up), `server`
     * (the server is at it; no one acts), `other` (a reason this server does not map: never read
     * it as a machine), or "". */
    readonly waiting_on: string;
    /** Why it waits, as the server's code (`api.Waiting`; `session.waiting` carries only the words):
     * `no_machine`,
     * `node_silent`, `node_drained`, `removal_holds`, `no_login`, `no_logins_kept`,
     * `login_refused`, `git_consent`, `git_probe`, `store_slow` (its restore waits for the store to
     * give back its files; the session reads `waiting` then, though its turn was sent), or a
     * newer one. "" for a request, or when it does not wait. */
    readonly waiting_reason: string;
    /** When it was last active, at most `ACTIVITY_SECS` late while a reply streams (UTC). */
    readonly active_at: string;
    readonly created_at: string;
    /** How its last settled turn ended: `completed`, `failed`, `interrupted`, or "". */
    readonly last_outcome: string;
    /** Its change against where it started, at its newest checkpoint: lines and files. */
    readonly added: number;
    readonly removed: number;
    readonly files: number;
    /** Its last landing's state, or "". */
    readonly landing: string;
    /** It worked on since its last landing that pushed: its newest checkpoint is past the one that
     * landing took, with another tree. A landed session that works on comes back to review; one
     * whose newest checkpoint holds nothing new since the landing does not. False when no landing
     * pushed. */
    readonly since_landing?: boolean;
    /** Where its work's save stands: `live`, `stopping`, `saving`, `saved`, or `not_saved` (its
     * last save failed: work is at risk until a save succeeds). */
    readonly save: string;
    /** The person's own marks: when they marked it done, and until when it is snoozed (UTC), or "". */
    readonly done_at: string;
    readonly snoozed_until: string;
  }>;
  readonly next: string;
  readonly cursor: string;
};

/** A session as a list shows it: what it is, where it has got to, what it waits on and what its
 * change holds, and nothing of its content (`GET /summaries`). */
export type SessionSummary = {
  readonly id: string;
  readonly project_id: string;
  readonly project_name: string;
  readonly title: string;
  readonly owner_id: string;
  readonly owner_name: string;
  /** `codex` or `claude`. */
  readonly agent: string;
  /** `idle`, `starting`, `running`, `waiting_on_you` (an agent's request), `waiting` (for
   * something else: `waiting_on` says whom, `waiting_reason` why), `stopping`, `completed`,
   * `failed` or `stopped`. */
  readonly state: string;
  /** Who must act for it to go on: `request` (its owner answers the agent), `login` (its owner
   * connects or fixes a login), `git_consent` (its owner answers about a Git login),
   * `operator` (whoever runs the server), `machine` (a machine must come or free up), `server`
   * (the server is at it; no one acts), `other` (a reason this server does not map: never read
   * it as a machine), or "". */
  readonly waiting_on: string;
  /** Why it waits, as the server's code (`api.Waiting`; `session.waiting` carries only the words):
   * `no_machine`,
   * `node_silent`, `node_drained`, `removal_holds`, `no_login`, `no_logins_kept`,
   * `login_refused`, `git_consent`, `git_probe`, `store_slow` (its restore waits for the store to
   * give back its files; the session reads `waiting` then, though its turn was sent), or a
   * newer one. "" for a request, or when it does not wait. */
  readonly waiting_reason: string;
  /** When it was last active, at most `ACTIVITY_SECS` late while a reply streams (UTC). */
  readonly active_at: string;
  readonly created_at: string;
  /** How its last settled turn ended: `completed`, `failed`, `interrupted`, or "". */
  readonly last_outcome: string;
  /** Its change against where it started, at its newest checkpoint: lines and files. */
  readonly added: number;
  readonly removed: number;
  readonly files: number;
  /** Its last landing's state, or "". */
  readonly landing: string;
  /** It worked on since its last landing that pushed: its newest checkpoint is past the one that
   * landing took, with another tree. A landed session that works on comes back to review; one
   * whose newest checkpoint holds nothing new since the landing does not. False when no landing
   * pushed. */
  readonly since_landing?: boolean;
  /** Where its work's save stands: `live`, `stopping`, `saving`, `saved`, or `not_saved` (its
   * last save failed: work is at risk until a save succeeds). */
  readonly save: string;
  /** The person's own marks: when they marked it done, and until when it is snoozed (UTC), or "". */
  readonly done_at: string;
  readonly snoozed_until: string;
};

/** `session.gone` on the feed: the person can no longer see the session (deleted, or its project
 * made private). */
export type SessionGone = {
  readonly id: string;
};

/** `POST /sessions/{id}/mark`: done or not, and snoozed until a time (UTC, RFC 3339) or not. */
export type MarkDraft = {
  readonly done?: boolean;
  readonly snoozed_until?: string;
};

/** `POST /sessions/{id}/terminals`: a shell of `rows` by `cols` in the session's running
 * workspace, or with `attach` the terminal of that id again (docs/blood-terminals.md). */
export type TerminalDraft = {
  readonly rows: number;
  readonly cols: number;
  readonly attach?: string;
};

/** The terminal asked for, and the ticket that opens its WebSocket once, within `expires_in`
 * seconds: offered as `mend.ticket.<ticket>` in `Sec-WebSocket-Protocol`, never in a URL. */
export type TerminalTicket = {
  readonly terminal: string;
  readonly ticket: string;
  readonly expires_in: number;
};

/** One open terminal of a session: whether a viewer is attached, when it opened, and when a key
 * last reached it ("" for none yet). */
export type TerminalView = {
  readonly terminal: string;
  readonly attached: boolean;
  readonly opened_at: string;
  readonly last_key_at?: string;
};

/** `GET /sessions/{id}/terminals`: the session's open terminals, newest first. */
export type TerminalList = {
  readonly terminals: ReadonlyArray<{
    readonly terminal: string;
    readonly attached: boolean;
    readonly opened_at: string;
    readonly last_key_at?: string;
  }>;
};

/** Body of `POST /sessions/{id}/ssh`: one OpenSSH public key authorizing this connection's `sshd -i`. */
export type SshDraft = {
  readonly pubkey: string;
};

/** Answer of `POST /sessions/{id}/ssh`: one-time ticket for the WebSocket upgrade at `SSH_PATH`. */
export type SshTicket = {
  readonly ssh: string;
  readonly ticket: string;
  readonly expires_in: number;
};

/** A span of a session's record: events after `after` and up to `upto`, at most 256 of them and
 * 1 MiB, with `more` when the span holds more; `last_seq` is the record's latest when it was read. */
export type RecordPage = {
  readonly events: ReadonlyArray<{
    readonly seq: number;
    readonly event: string;
    readonly data: unknown;
  }>;
  readonly more: boolean;
  readonly last_seq: number;
};

/** `GET /sessions/{id}/change`: the files of a change, in git's order, at most 10,000 of them
 * (`cut` when there were more), and the checkpoint it was read at. */
export type ChangeList = {
  readonly checkpoint: number;
  readonly files: ReadonlyArray<{
    /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
     * bytes in `path_hex`; its diff is in the whole one. */
    readonly path: string;
    readonly path_hex?: string;
    /** Where it came from, when it was renamed or copied. */
    readonly old_path?: string;
    readonly old_path_hex?: string;
    /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
    readonly status: string;
    readonly added: number;
    readonly removed: number;
    /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
    readonly binary: boolean;
    /** Of a session of several, the repository it is in. With no repository asked for, `path`
     * starts with its name, as the workspace lays it out. */
    readonly repository?: string;
  }>;
  readonly cut?: boolean;
  /** Turns that settled after the checkpoint and have none of their own yet. */
  readonly behind?: string;
  /** Of a session of several: each repository's part, in the session's order. */
  readonly repositories?: ReadonlyArray<{
    readonly repository: string;
    /** `made`; `gone` (it was not in the workspace when it was saved: it has no changes here);
     * `refused` (its checkpoint could not be made, and `why` says why: its files are not in the
     * list); or `making`. */
    readonly state: string;
    readonly why?: string;
  }>;
  /** Of a session of several: files at the top of the workspace in no repository, which no diff
   * shows and no landing takes; the first of them, how many more, and whether there may be
   * more than that. */
  readonly beside?: ReadonlyArray<string>;
  readonly beside_more?: number | null;
  readonly beside_cut?: boolean | null;
};

/** Every failure answers with this body. */
export type ErrorBody = {
  /** A short code such as `not_found` or `invalid`. */
  readonly error: string;
  readonly message: string;
};

/** `turn.queued`. */
export type TurnQueued = {
  readonly turn_id: string;
  readonly ordinal: number;
  readonly prompt: string;
  /** What its prompt chose it to run on, "" each for the agent's default; left out by a server
   * before it. */
  readonly model?: string;
  readonly effort?: string;
};

/** `turn.running`, `turn.stopping`: the turn they are of. */
export type TurnOnly = {
  readonly turn_id: string;
};

/** `turn.text`: a piece of the agent's reply. */
export type TurnText = {
  readonly turn_id: string;
  readonly text: string;
};

/** `turn.step`: a step of the start a turn waits for, said as it begins, for showing only:
 * nothing decides anything by it, and a client that does not know `step` says `words` or nothing.
 * `step` is `workspace` (preparing the workspace), `code` (getting the code: `name` and `at` of
 * `of` when a project has several repositories), `agent` (starting the agent) or `working` (the
 * agent has the prompt, and has said nothing yet). */
export type TurnStep = {
  readonly turn_id: string;
  readonly step: string;
  /** The step in a person's words. */
  readonly words: string;
  readonly name?: string;
  readonly at?: number;
  readonly of?: number;
};

/** `turn.settled`. `outcome` is `completed`, `failed` or `interrupted` today; a newer server's
 * word is kept as it is. */
export type TurnSettled = {
  readonly turn_id: string;
  readonly outcome: string;
  readonly reason?: string;
};

/** `turn.item`. */
export type TurnItem = {
  readonly turn_id: string;
  /** An item of a turn on its record (`turn.item`): `kind` is `message`, `reasoning`, `command`,
   * `file_change`, `tool_call`, `plan`, or `other` for one no version of Mend knows, which keeps the
   * agent's own name for it in `agent_type`. `status` is `started` or `finished`. `cut` says `text`
   * or `detail` (the agent's own JSON for it) was cut to fit. */
  readonly item: {
    readonly id: string;
    readonly kind: string;
    readonly status: string;
    readonly agent_type?: string;
    readonly title?: string;
    readonly text?: string;
    readonly failed?: boolean;
    readonly cut?: boolean;
    readonly detail?: string;
  };
};

/** `turn.usage`: the turn's tokens so far, as its agent counts them. */
export type TurnUsage = {
  readonly turn_id: string;
  /** Tokens a turn used, as its agent counts them. */
  readonly usage: {
    readonly input?: number;
    readonly output?: number;
    readonly cached?: number;
    readonly reasoning?: number;
  };
};

/** `turn.model`: what the turn runs on, as its agent says it, beside what its prompt chose ("" each
 * for the agent's default). `ran_effort` is "" where the agent doesn't say it. Said each time
 * what it runs on changes. */
export type TurnModel = {
  readonly turn_id: string;
  readonly model?: string;
  readonly effort?: string;
  readonly ran_model: string;
  readonly ran_effort?: string;
};

/** `turn.request`: the agent waits for the person. */
export type TurnRequest = {
  readonly turn_id: string;
  /** A request as `turn.request` says it. `publish` is set for kind `publish`, and only then. */
  readonly request: {
    readonly id: string;
    readonly ask: string;
    readonly kind: string;
    readonly title: string;
    readonly reason?: string;
    readonly questions?: ReadonlyArray<{
      readonly id: string;
      readonly header?: string;
      readonly text: string;
      readonly options?: ReadonlyArray<string>;
    }>;
    readonly deadline?: string;
    /** What a `publish` request asks the person (docs/blood-git-logins.md, 8): the agent called one of
     * Mend's tools to put its work where others see it. An accept publishes exactly this, whatever
     * the workspace holds by then: nothing is read again from the workspace or the agent between the
     * ask and the act. Text the agent wrote is raw, byte for byte: a client shows it with the marks
     * of `pkg/tools/testdata/marks.json` (the same for `mend answer` and the console), never
     * rendered. */
    readonly publish?: {
      /** `land`, or `pull_request` (a title, a description and a base too). */
      readonly tool: string;
      /** The landing that acts on the answer: `asking` until it comes (`GET /sessions/{id}/landings`). */
      readonly landing: string;
      /** The branch it pushes, `mend/<name>`: letters, digits, `.`, `_` and `-` only. */
      readonly branch: string;
      /** The project's repository, as the project names it (`github.com/acme/app`). */
      readonly repository: string;
      /** The session owner's Git login it goes under, as its forge names the account (`ada-gh`). */
      readonly login: string;
      /** The checkpoint the call saved the files as they were into, made by `tool`; its commit, and
       * when the save was made (UTC, RFC 3339). "See the change" is
       * `GET /sessions/{id}/diff?checkpoint=N`, or `mend diff <session> --checkpoint N`. */
      readonly checkpoint: number;
      readonly commit: string;
      readonly saved_at: string;
      /** The files it changes against the commit the session started from, in git's order, as many
       * as the ask holds (`cut` when there are more, `files_count` how many in all). */
      readonly files: ReadonlyArray<{
        /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
         * bytes in `path_hex`; its diff is in the whole one. */
        readonly path: string;
        readonly path_hex?: string;
        /** Where it came from, when it was renamed or copied. */
        readonly old_path?: string;
        readonly old_path_hex?: string;
        /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
        readonly status: string;
        readonly added: number;
        readonly removed: number;
        /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
        readonly binary: boolean;
        /** Of a session of several, the repository it is in. With no repository asked for, `path`
         * starts with its name, as the workspace lays it out. */
        readonly repository?: string;
      }>;
      readonly cut?: boolean;
      readonly files_count?: number;
      /** The files of the change a forge runs (workflows, CI config), found among every changed file,
       * never only those `files` shows: each named in the ask, and asked for even where the asking
       * is off. `forge_runs_cut` when there were more than the ask holds (`forge_runs_count` in all). */
      readonly forge_runs?: ReadonlyArray<{
        /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
         * bytes in `path_hex`; its diff is in the whole one. */
        readonly path: string;
        readonly path_hex?: string;
        /** Where it came from, when it was renamed or copied. */
        readonly old_path?: string;
        readonly old_path_hex?: string;
        /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
        readonly status: string;
        readonly added: number;
        readonly removed: number;
        /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
        readonly binary: boolean;
        /** Of a session of several, the repository it is in. With no repository asked for, `path`
         * starts with its name, as the workspace lays it out. */
        readonly repository?: string;
      }>;
      readonly forge_runs_cut?: boolean;
      readonly forge_runs_count?: number;
      /** The server could not read where the commit's symlinks lead: every changed file is taken
       * as one a forge may run, and the ask says so. */
      readonly forge_runs_unknown?: boolean;
      /** How many commits the push sends (the agent's own, and Mend's for work left uncommitted),
       * and the paths earlier commits among them hold that the change as a whole does not: a file
       * added and removed again is pushed too. `earlier_cut` when there were more than the ask
       * holds. */
      readonly commits?: number;
      readonly earlier?: ReadonlyArray<string>;
      readonly earlier_cut?: boolean;
      /** For `pull_request`: the base it goes into, and the title and description as the forge is
       * sent them. `base_default` is the repository's default branch as the server knows it: a base
       * that is not it is shown marked. */
      readonly base?: string;
      readonly base_default?: string;
      /** The repository's default branch could not be read when this was asked: `base` is the one
       * the agent named, and whether it is the default is not known. */
      readonly base_default_unread?: boolean;
      readonly title?: string;
      readonly body?: string;
      /** Read by the server from the title and description (`pull_request`) and from every commit
       * message the push sends (either tool): whom it would notify, by the forge's reading (each
       * `@name` and `@group/team`, each reference such as `#41` or GitLab's `!12`, and each closing
       * keyword with what it would close, as written: `Fixes #41`); and, for `pull_request`, each
       * link of the title and description as its words and its real address. */
      readonly notifies?: ReadonlyArray<string>;
      readonly links?: ReadonlyArray<{
        readonly words: string;
        readonly address: string;
        readonly image?: boolean;
      }>;
      /** How many of each there are in all; more than the ask holds when it is bounded (at most
       * 200 notified and 100 links, each entry at most 200 bytes): "and N more". */
      readonly notifies_count?: number;
      readonly links_count?: number;
      /** Of a session of several repositories: one entry per repository that has a change to push,
       * in the session's order. Empty for a session of one. */
      readonly parts?: ReadonlyArray<{
        readonly name: string;
        readonly repository: string;
        readonly login?: string;
        readonly commit?: string;
        readonly files?: ReadonlyArray<{
          /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
           * bytes in `path_hex`; its diff is in the whole one. */
          readonly path: string;
          readonly path_hex?: string;
          /** Where it came from, when it was renamed or copied. */
          readonly old_path?: string;
          readonly old_path_hex?: string;
          /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
          readonly status: string;
          readonly added: number;
          readonly removed: number;
          /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
          readonly binary: boolean;
          /** Of a session of several, the repository it is in. With no repository asked for, `path`
           * starts with its name, as the workspace lays it out. */
          readonly repository?: string;
        }>;
        readonly cut?: boolean;
        readonly files_count?: number;
        readonly forge_runs?: ReadonlyArray<{
          /** Its path, as text. A path that is not UTF-8 is shown with its bad bytes replaced, and its
           * bytes in `path_hex`; its diff is in the whole one. */
          readonly path: string;
          readonly path_hex?: string;
          /** Where it came from, when it was renamed or copied. */
          readonly old_path?: string;
          readonly old_path_hex?: string;
          /** `added`, `modified`, `deleted`, `renamed`, `copied` or `type_changed`. */
          readonly status: string;
          readonly added: number;
          readonly removed: number;
          /** Its contents are not text: no lines are counted, and its diff says only that it changed. */
          readonly binary: boolean;
          /** Of a session of several, the repository it is in. With no repository asked for, `path`
           * starts with its name, as the workspace lays it out. */
          readonly repository?: string;
        }>;
        readonly forge_runs_cut?: boolean;
        readonly forge_runs_count?: number;
        readonly forge_runs_unknown?: boolean;
        readonly commits?: number;
        readonly earlier?: ReadonlyArray<string>;
        readonly earlier_cut?: boolean;
        readonly notifies?: ReadonlyArray<string>;
        readonly notifies_count?: number;
      }>;
      /** Of a session of several: repositories left out of the push (unchanged or removed), in words. */
      readonly skipped?: ReadonlyArray<string>;
      /** Of a session of several: files at the top of the workspace in no repository, which no
       * landing takes; the first of them, how many more, and whether there may be more than that. */
      readonly beside?: ReadonlyArray<string>;
      readonly beside_more?: number | null;
      readonly beside_cut?: boolean | null;
    } | null;
  };
};

/** `turn.answer`: an answer was taken, from the owner (`by` `owner`) or from the server when
 * nobody answered in time (`server`, with `reason`). */
export type TurnAnswer = {
  readonly turn_id: string;
  readonly request_id: string;
  readonly decision?: string;
  readonly answers?: ReadonlyArray<{
    readonly question: string;
    readonly answer: string;
  }>;
  readonly by?: string;
  readonly reason?: string;
};

/** `turn.answered`: the answer reached the agent, or could not. */
export type TurnAnswered = {
  readonly turn_id: string;
  readonly request_id?: string;
  readonly delivered: boolean;
  readonly reason?: string;
};

/** `turn.request_closed`: the agent no longer waits for the answer. */
export type RequestClosed = {
  readonly turn_id: string;
  readonly request_id?: string;
  readonly reason?: string;
};

/** `session.waiting`: the session's next turn waits, for a machine or a login. `turn_id` is ""
 * for a wait of the whole session. */
export type SessionWaiting = {
  readonly turn_id?: string;
  readonly reason: string;
};

/** `session.drained`, `session.stopped_no_access`: why the server stopped the session. */
export type SessionStopped = {
  readonly why: string;
};

/** `session.idle_stop`: stopped with nothing asked of it, by stop `ask`. */
export type SessionIdleStop = {
  readonly ask: number;
  readonly words?: string;
};

/** `session.deleted`, by person `by`; `lost` says what went with it. */
export type SessionDeleted = {
  readonly by: string;
  readonly lost?: string;
  /** What a person reads of it when there is more than the session's own deletion: its project
   * deleted, and by whom. */
  readonly words?: string;
};

/** `login.refused`: the provider refused the login of agent `agent`. */
export type LoginRefused = {
  readonly turn_id?: string;
  readonly agent?: string;
  readonly reason: string;
};

/** `restore.chosen`: after a lost pack, person `by` chose `choice` for chain `chain`. */
export type RestoreChosen = {
  readonly chain: string;
  readonly choice: string;
  readonly from?: number;
  readonly n?: number;
  readonly by?: string;
  readonly lost?: string;
};

/** `workspace.removed`: node `node` removed workspace `workspace`, incarnation `inc`. */
export type WorkspaceRemoved = {
  readonly node: string;
  /** The machine's name, as a person knows it; "" when it has none. */
  readonly machine?: string;
  readonly workspace: string;
  readonly inc?: number;
  readonly label?: string;
  readonly forgotten?: boolean;
};

/** `workspace.discarded`: person `by` discarded what workspace `workspace` held unsaved. */
export type WorkspaceDiscarded = {
  readonly node: string;
  /** The machine's name, as a person knows it; "" when it has none. */
  readonly machine?: string;
  readonly workspace: string;
  readonly by?: string;
  readonly lost?: string;
};

/** `save.settled`: stop `ask`'s final save is over. `state` is `saved` or `not_saved`; `reason`
 * is written for the person, never what a machine or the store said. */
export type SaveSettled = {
  readonly ask: number;
  readonly state: string;
  readonly reason?: string;
};

/** `checkpoint.made`: checkpoint `n` of the session is commit `commit`; of a session of several
 * repositories, repository `repository`'s, one event for each. */
export type CheckpointMade = {
  readonly n: number;
  readonly commit: string;
  readonly repository?: string;
};

/** `landing.started`: landing `landing` of the session goes to `branch`. */
export type LandingStarted = {
  readonly landing: string;
  readonly branch: string;
};

/** `landing.ended`: landing `landing` is over, once, whichever way it ended. `state` is `pushed`,
 * `partial` (some repositories of a session of several pushed and others did not),
 * `nothing`, `refused`, `declined` (an agent's call of `land` the person said no to, that nobody
 * answered in time, or whose turn ended first) or `failed`; `commit` what was pushed; `reason` is written for the person,
 * never what git said. */
export type LandingEnded = {
  readonly landing: string;
  readonly branch: string;
  readonly state: string;
  readonly commit?: string;
  readonly reason?: string;
};

/** `pull_request.changed`: pull request `pull_request` of the session moved to `state` (`open`,
 * `merging`, `merged`, `closed`, `refused` or `failed`); `number` and `url` are the forge's once it is
 * made; `reason` is written for the person. */
export type PullRequestChanged = {
  readonly pull_request: string;
  /** `github` (a pull request, `#12`) or `gitlab` (a merge request, `!12`). */
  readonly forge?: string;
  /** Of a session of several, the repository's name (`api`, `web`). */
  readonly repository_name?: string;
  /** `open` or `merging` while live; then `merged`, `closed`, `refused` or `failed`. */
  readonly state: string;
  readonly head: string;
  readonly base?: string;
  readonly number?: number;
  readonly url?: string;
  readonly reason?: string;
};

/** `workspace.placed`: a workspace of the session was made on node `node`, incarnation `inc`. */
export type WorkspacePlaced = {
  readonly node: string;
  /** The machine's name, as a person knows it: "" when it has none, or in an event written
   * before this field. Never show `node`, an id, in its place. */
  readonly machine?: string;
  readonly workspace: string;
  readonly inc?: number;
};

/** `export.changed`: an export of stale workspace `workspace` on machine `node` (named `machine`) moved to `state`
 * (`asked`, `uploaded`, then `exported`, `refused` or `failed`), to `branch`, with `commit` once it
 * is made; `reason` is written for the person, "" when there is nothing to say. */
export type ExportChanged = {
  readonly workspace: string;
  readonly node?: string;
  /** The machine's name, as a person knows it: "" when it has none. Never show `node` in its place. */
  readonly machine?: string;
  readonly state: string;
  readonly branch?: string;
  readonly commit?: string;
  readonly reason?: string;
  /** Of a session of several repositories, each repository's part of the export. */
  readonly parts?: ReadonlyArray<{
    /** The repository's name in the session (`api`, `web`). */
    readonly repository: string;
    /** `pending`, `uploaded`, `exported`, `gone`, `refused` or `failed`. */
    readonly state: string;
    readonly commit?: string;
    readonly why?: string;
  }>;
};

/** `network.refused`: the session's workspace's proxy refused `host` (as Mend's own parser reads
 * it, lowercased; "" for a name that is not a host), of kind `code` (`not_listed`,
 * `path_not_listed`, `not_a_git_fetch`, `git_push_refused`, `never_reachable`, or `more` for the
 * last one a turn says), with `words` a person reads and acts on, and `count`, how many times the
 * proxy refused it since it started. Said once for each host and kind in a turn (outside a turn,
 * once until the next), at most `NETWORK_REFUSED_PER_TURN` in a turn, the last of them `more`.
 * `count` is for a reader's own use and is never in `words`. `agent_own` names the agent (`claude`, `codex`) that calls the host by itself, for
 * its own telemetry, feature flags or model list, as Mend measured it; such an event is said once
 * in a session, and a reader may show it quietly. It is a mark, never a reason to leave a host
 * out: a person's own code may need the same host. */
export type NetworkRefused = {
  /** The turn it was refused in, or "" outside one. */
  readonly turn_id?: string;
  readonly host?: string;
  readonly code: string;
  readonly count?: number;
  readonly words: string;
  /** The command that helps, as a person types it, shown on its own line; left out where none
   * does (`refused_command`). */
  readonly command?: string;
  readonly agent_own?: string;
};

/** `project.env_changed`: the project's variables and secrets moved to `revision`, by `count`
 * changes made together; with one, its `change` (`added`, `changed`, `moved` to the secrets, or
 * `removed`) of `name`.
 * `words` say how many and when it applies: from the session's next message, whose agent starts
 * again first. Never a value. */
export type EnvChanged = {
  readonly revision: number;
  readonly count?: number;
  readonly name?: string;
  readonly change?: string;
  readonly words: string;
};

/** `repository.changed`: the project's repository was given a new address that shares its
 * history (docs/blood-projects.md), said in each of its sessions. A workspace whose `origin` was an
 * earlier address follows it; each person's Git login is asked for again. */
export type RepositoryChanged = {
  /** The repository's new address, as it is kept. */
  readonly url: string;
  /** What a person reads of it. */
  readonly words: string;
};

/** `session.renamed`: its title now, given by its owner or, at its first prompt, by the server. */
export type SessionRenamed = {
  readonly title: string;
};

/** Each body's schema, as the client checks an answer against it (`conforms`). */
export const SCHEMAS: Readonly<Record<string, import("./conforms.ts").Schema>> = {"Health":{"type":"object","required":["ok"],"properties":{"ok":{"type":"boolean"},"version":{"type":"string"},"node":{"type":"string"},"console":{"type":"string"}}},"ProjectList":{"type":"object","required":["projects"],"properties":{"projects":{"type":"array","items":{"type":"object","required":["id","name","repositories","created_at"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"repositories":{"type":"array","items":{"type":"string"}},"created_at":{"type":"string"},"shared":{"type":"boolean"},"may_rename":{"type":"boolean"},"may_change_address":{"type":"boolean"},"may_delete":{"type":"boolean"}}}}}},"ProjectDraft":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"repositories":{"type":"array","items":{"type":"string"}},"shared":{"type":"boolean"}}},"Project":{"type":"object","required":["id","name","repositories","created_at"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"repositories":{"type":"array","items":{"type":"string"}},"created_at":{"type":"string"},"shared":{"type":"boolean"},"may_rename":{"type":"boolean"},"may_change_address":{"type":"boolean"},"may_delete":{"type":"boolean"}}},"SessionList":{"type":"object","required":["sessions"],"properties":{"sessions":{"type":"array","items":{"type":"object","required":["id","project_id","title","last_seq","created_at"],"properties":{"id":{"type":"string"},"project_id":{"type":"string"},"title":{"type":"string"},"last_seq":{"type":"integer"},"created_at":{"type":"string"},"state":{"type":"string"},"workspace":{"type":"string"},"agent":{"type":"string"},"approvals":{"type":"boolean"},"model":{"type":"string"},"effort":{"type":"string"}}}}}},"SessionDraft":{"type":"object","required":["project_id"],"properties":{"project_id":{"type":"string"},"title":{"type":"string"},"agent":{"type":"string"},"approvals":{"type":"boolean"},"model":{"type":"string"},"effort":{"type":"string"}}},"Session":{"type":"object","required":["id","project_id","title","last_seq","created_at"],"properties":{"id":{"type":"string"},"project_id":{"type":"string"},"title":{"type":"string"},"last_seq":{"type":"integer"},"created_at":{"type":"string"},"state":{"type":"string"},"workspace":{"type":"string"},"agent":{"type":"string"},"approvals":{"type":"boolean"},"model":{"type":"string"},"effort":{"type":"string"}}},"SessionDetail":{"type":"object","required":["session","turns"],"properties":{"session":{"type":"object","required":["id","project_id","title","last_seq","created_at"],"properties":{"id":{"type":"string"},"project_id":{"type":"string"},"title":{"type":"string"},"last_seq":{"type":"integer"},"created_at":{"type":"string"},"state":{"type":"string"},"workspace":{"type":"string"},"agent":{"type":"string"},"approvals":{"type":"boolean"},"model":{"type":"string"},"effort":{"type":"string"}}},"turns":{"type":"array","items":{"type":"object","required":["id","ordinal","prompt","phase","stopping","created_at"],"properties":{"id":{"type":"string"},"ordinal":{"type":"integer"},"prompt":{"type":"string"},"phase":{"type":"string"},"outcome":{"type":["string","null"]},"stopping":{"type":"boolean"},"created_at":{"type":"string"},"first_seq":{"type":"integer"},"model":{"type":"string"},"effort":{"type":"string"},"ran_model":{"type":"string"},"ran_effort":{"type":"string"}}}},"requests":{"type":"array","items":{"type":"object","required":["id","turn_id","ask","kind","title","state","deadline"],"properties":{"id":{"type":"string"},"turn_id":{"type":"string"},"ask":{"type":"string"},"kind":{"type":"string"},"title":{"type":"string"},"reason":{"type":"string"},"questions":{"type":"array","items":{"type":"object","required":["id","text"],"properties":{"id":{"type":"string"},"header":{"type":"string"},"text":{"type":"string"},"options":{"type":"array","items":{"type":"string"}}}}},"state":{"type":"string"},"deadline":{"type":"string"},"publish":{"type":["object","null"],"required":["tool","landing","branch","repository","login","checkpoint","commit","saved_at","files"],"properties":{"tool":{"type":"string"},"landing":{"type":"string"},"branch":{"type":"string"},"repository":{"type":"string"},"login":{"type":"string"},"checkpoint":{"type":"integer"},"commit":{"type":"string"},"saved_at":{"type":"string"},"files":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"cut":{"type":"boolean"},"files_count":{"type":"integer"},"forge_runs":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"forge_runs_cut":{"type":"boolean"},"forge_runs_count":{"type":"integer"},"forge_runs_unknown":{"type":"boolean"},"commits":{"type":"integer"},"earlier":{"type":"array","items":{"type":"string"}},"earlier_cut":{"type":"boolean"},"base":{"type":"string"},"base_default":{"type":"string"},"base_default_unread":{"type":"boolean"},"title":{"type":"string"},"body":{"type":"string"},"notifies":{"type":"array","items":{"type":"string"}},"links":{"type":"array","items":{"type":"object","required":["words","address"],"properties":{"words":{"type":"string"},"address":{"type":"string"},"image":{"type":"boolean"}}}},"notifies_count":{"type":"integer"},"links_count":{"type":"integer"},"parts":{"type":"array","items":{"type":"object","required":["name","repository"],"properties":{"name":{"type":"string"},"repository":{"type":"string"},"login":{"type":"string"},"commit":{"type":"string"},"files":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"cut":{"type":"boolean"},"files_count":{"type":"integer"},"forge_runs":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"forge_runs_cut":{"type":"boolean"},"forge_runs_count":{"type":"integer"},"forge_runs_unknown":{"type":"boolean"},"commits":{"type":"integer"},"earlier":{"type":"array","items":{"type":"string"}},"earlier_cut":{"type":"boolean"},"notifies":{"type":"array","items":{"type":"string"}},"notifies_count":{"type":"integer"}}}},"skipped":{"type":"array","items":{"type":"string"}},"beside":{"type":"array","items":{"type":"string"}},"beside_more":{"type":["integer","null"]},"beside_cut":{"type":["boolean","null"]}}}}}}}},"PromptDraft":{"type":"object","required":["text"],"properties":{"text":{"type":"string"},"model":{"type":["string","null"]},"effort":{"type":["string","null"]}}},"Turn":{"type":"object","required":["id","ordinal","prompt","phase","stopping","created_at"],"properties":{"id":{"type":"string"},"ordinal":{"type":"integer"},"prompt":{"type":"string"},"phase":{"type":"string"},"outcome":{"type":["string","null"]},"stopping":{"type":"boolean"},"created_at":{"type":"string"},"first_seq":{"type":"integer"},"model":{"type":"string"},"effort":{"type":"string"},"ran_model":{"type":"string"},"ran_effort":{"type":"string"}}},"InterruptResult":{"type":"object","required":["result"],"properties":{"result":{"type":"string"},"turn_id":{"type":["string","null"]}}},"Saves":{"type":"object","required":["state","label"],"properties":{"state":{"type":"string"},"label":{"type":"string"},"why":{"type":"string"},"workspace_kept":{"type":"boolean"},"last_secs":{"type":"integer"},"chains":{"type":"array","items":{"type":"object","required":["chain","n","kind","secs"],"properties":{"chain":{"type":"string"},"n":{"type":"integer"},"kind":{"type":"string"},"secs":{"type":"integer"}}}},"restore":{"type":"string"},"restore_why":{"type":"string"},"stale":{"type":"array","items":{"type":"object","required":["workspace","label","unsaved","since_secs"],"properties":{"workspace":{"type":"string"},"node":{"type":"string"},"machine":{"type":"string"},"label":{"type":"string"},"unsaved":{"type":"integer"},"since_secs":{"type":"integer"},"can":{"type":"array","items":{"type":"string"}},"export":{"type":"string"},"branch":{"type":"string"},"commit":{"type":"string"},"export_why":{"type":"string"},"export_parts":{"type":"array","items":{"type":"object","required":["repository","state"],"properties":{"repository":{"type":"string"},"state":{"type":"string"},"commit":{"type":"string"},"why":{"type":"string"}}}}}}},"workspaces":{"type":"array","items":{"type":"object","required":["node","workspace","inc","label","words"],"properties":{"node":{"type":"string"},"machine":{"type":"string"},"workspace":{"type":"string"},"inc":{"type":"integer"},"label":{"type":"string"},"words":{"type":"string"},"can":{"type":"array","items":{"type":"string"}},"discarded_by":{"type":"string"},"discarded_secs":{"type":"integer"},"removed_secs":{"type":"integer"},"saving":{"type":"boolean"}}}},"idle_at":{"type":"string"},"idle_words":{"type":"string"},"store":{"type":"object","properties":{"bytes":{"type":"integer"},"only":{"type":"integer"},"captures":{"type":"integer"},"packs":{"type":"integer"},"deleting":{"type":"integer"}}},"recover":{"type":"array","items":{"type":"object","required":["chain","n","lost"],"properties":{"chain":{"type":"string"},"n":{"type":"integer"},"lost":{"type":"integer"},"earlier":{"type":"array","items":{"type":"object","required":["chain","n","kind","secs"],"properties":{"chain":{"type":"string"},"n":{"type":"integer"},"kind":{"type":"string"},"secs":{"type":"integer"}}}},"can":{"type":"array","items":{"type":"string"}}}}},"chosen":{"type":"array","items":{"type":"string"}}}},"ExportDraft":{"type":"object","required":["workspace"],"properties":{"workspace":{"type":"string"}}},"ExportStarted":{"type":"object","required":["workspace","branch"],"properties":{"workspace":{"type":"string"},"branch":{"type":"string"}}},"DiscardDraft":{"type":"object","properties":{"workspace":{"type":"string"},"node":{"type":"string"},"confirm":{"type":"string"}}},"DiscardAnswer":{"type":"object","required":["result","node","workspace","label","lost"],"properties":{"result":{"type":"string"},"node":{"type":"string"},"machine":{"type":"string"},"workspace":{"type":"string"},"label":{"type":"string"},"lost":{"type":"string"},"code":{"type":"string"}}},"DeleteDraft":{"type":"object","properties":{"confirm":{"type":"string"}}},"DeleteAnswer":{"type":"object","required":["result","lost"],"properties":{"result":{"type":"string"},"lost":{"type":"string"},"code":{"type":"string"},"busy":{"type":"string"},"workspaces":{"type":"integer"},"captures":{"type":"integer"}}},"RecoverDraft":{"type":"object","required":["chain","choice"],"properties":{"chain":{"type":"string"},"choice":{"type":"string"},"n":{"type":"integer"},"confirm":{"type":"string"}}},"RecoverAnswer":{"type":"object","required":["result","chain","choice","from","lost"],"properties":{"result":{"type":"string"},"chain":{"type":"string"},"choice":{"type":"string"},"from":{"type":"integer"},"n":{"type":"integer"},"lost":{"type":"string"},"files":{"type":"array","items":{"type":"string"}},"files_count":{"type":"integer"},"code":{"type":"string"}}},"StoreBytes":{"type":"object","properties":{"bytes":{"type":"integer"},"only":{"type":"integer"},"captures":{"type":"integer"},"packs":{"type":"integer"},"deleting":{"type":"integer"}}},"CheckpointList":{"type":"object","required":["base","checkpoints"],"properties":{"base":{"type":"string"},"checkpoints":{"type":"array","items":{"type":"object","required":["n","state","made_by"],"properties":{"n":{"type":"integer"},"state":{"type":"string"},"why":{"type":"string"},"commit":{"type":"string"},"tree":{"type":"string"},"head":{"type":"string"},"branch":{"type":"string"},"made_by":{"type":"string"},"turn":{"type":"integer"},"turn_id":{"type":"string"},"foreign_count":{"type":"integer"},"foreign":{"type":"array","items":{"type":"string"}},"notes":{"type":"array","items":{"type":"string"}},"made_at":{"type":"string"},"repository":{"type":"string"}}}},"bases":{"type":"array","items":{"type":"object","required":["repository","commit"],"properties":{"repository":{"type":"string"},"commit":{"type":"string"}}}}}},"LandDraft":{"type":"object","properties":{"name":{"type":"string"},"repository":{"type":"string"}}},"Landing":{"type":"object","required":["id","branch","state","words","asked_at"],"properties":{"id":{"type":"string"},"branch":{"type":"string"},"state":{"type":"string"},"words":{"type":"string"},"why":{"type":"string"},"checkpoint":{"type":"integer"},"commit":{"type":"string"},"mend_commit":{"type":"boolean"},"repository":{"type":"string"},"asked_at":{"type":"string"},"done_at":{"type":"string"},"by":{"type":"string"},"parts":{"type":"array","items":{"type":"object","required":["repository","state","words"],"properties":{"repository":{"type":"string"},"url":{"type":"string"},"state":{"type":"string"},"words":{"type":"string"},"why":{"type":"string"},"commit":{"type":"string"},"mend_commit":{"type":"boolean"}}}},"beside":{"type":"array","items":{"type":"string"}},"beside_more":{"type":["integer","null"]},"beside_cut":{"type":["boolean","null"]}}},"LandingList":{"type":"object","required":["landings"],"properties":{"landings":{"type":"array","items":{"type":"object","required":["id","branch","state","words","asked_at"],"properties":{"id":{"type":"string"},"branch":{"type":"string"},"state":{"type":"string"},"words":{"type":"string"},"why":{"type":"string"},"checkpoint":{"type":"integer"},"commit":{"type":"string"},"mend_commit":{"type":"boolean"},"repository":{"type":"string"},"asked_at":{"type":"string"},"done_at":{"type":"string"},"by":{"type":"string"},"parts":{"type":"array","items":{"type":"object","required":["repository","state","words"],"properties":{"repository":{"type":"string"},"url":{"type":"string"},"state":{"type":"string"},"words":{"type":"string"},"why":{"type":"string"},"commit":{"type":"string"},"mend_commit":{"type":"boolean"}}}},"beside":{"type":"array","items":{"type":"string"}},"beside_more":{"type":["integer","null"]},"beside_cut":{"type":["boolean","null"]}}}},"unnamed_to":{"type":"string"},"subject":{"type":"string"}}},"AnswerDraft":{"type":"object","required":["request"],"properties":{"request":{"type":"string"},"decision":{"type":"string"},"answers":{"type":"array","items":{"type":"object","required":["question","answer"],"properties":{"question":{"type":"string"},"answer":{"type":"string"}}}}}},"AnswerResult":{"type":"object","required":["state"],"properties":{"state":{"type":"string"}}},"SignInDraft":{"type":"object","required":["login","password"],"properties":{"login":{"type":"string"},"password":{"type":"string"},"organization":{"type":"string"}}},"Me":{"type":"object","required":["person","name","organization","organization_name","role","operator","via"],"properties":{"person":{"type":"string"},"name":{"type":"string"},"login":{"type":"string"},"organization":{"type":"string"},"organization_name":{"type":"string"},"role":{"type":"string"},"operator":{"type":"boolean"},"via":{"type":"string"},"organizations":{"type":"array","items":{"type":"object","required":["id","name","role"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"role":{"type":"string"}}}},"origin":{"type":"string"},"single_organization":{"type":"boolean"}}},"Done":{"type":"object","required":["result"],"properties":{"result":{"type":"string"},"detail":{"type":"string"}}},"SwitchDraft":{"type":"object","required":["organization"],"properties":{"organization":{"type":"string"}}},"PasswordDraft":{"type":"object","required":["new"],"properties":{"old":{"type":"string"},"new":{"type":"string"}}},"ResetDraft":{"type":"object","required":["token","password"],"properties":{"token":{"type":"string"},"password":{"type":"string"}}},"TokenDraft":{"type":"object","required":["token"],"properties":{"token":{"type":"string"}}},"InvitationLook":{"type":"object","required":["organization","role","state"],"properties":{"organization":{"type":"string"},"role":{"type":"string"},"state":{"type":"string"}}},"AcceptDraft":{"type":"object","required":["token"],"properties":{"token":{"type":"string"},"name":{"type":"string"},"login":{"type":"string"},"password":{"type":"string"},"key_name":{"type":"string"}}},"Accepted":{"type":"object","required":["person","organization","role"],"properties":{"person":{"type":"string"},"organization":{"type":"string"},"role":{"type":"string"},"key":{"type":"string"}}},"Org":{"type":"object","required":["id","name","role","members"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"role":{"type":"string"},"members":{"type":"array","items":{"type":"object","required":["person","name","role","joined_at"],"properties":{"person":{"type":"string"},"name":{"type":"string"},"login":{"type":"string"},"role":{"type":"string"},"joined_at":{"type":"string"}}}}}},"InvitationDraft":{"type":"object","properties":{"role":{"type":"string"},"days":{"type":"integer"},"note":{"type":"string"}}},"Invitation":{"type":"object","required":["id","role","state","created_at","expires_at","by"],"properties":{"id":{"type":"string"},"role":{"type":"string"},"state":{"type":"string"},"note":{"type":"string"},"created_at":{"type":"string"},"expires_at":{"type":"string"},"by":{"type":"string"},"token":{"type":"string"},"link":{"type":"string"}}},"InvitationList":{"type":"object","required":["invitations"],"properties":{"invitations":{"type":"array","items":{"type":"object","required":["id","role","state","created_at","expires_at","by"],"properties":{"id":{"type":"string"},"role":{"type":"string"},"state":{"type":"string"},"note":{"type":"string"},"created_at":{"type":"string"},"expires_at":{"type":"string"},"by":{"type":"string"},"token":{"type":"string"},"link":{"type":"string"}}}}}},"RoleDraft":{"type":"object","required":["role"],"properties":{"role":{"type":"string"}}},"Link":{"type":"object","required":["token","link","expires_in_hours"],"properties":{"token":{"type":"string"},"link":{"type":"string"},"expires_in_hours":{"type":"integer"}}},"AuditPage":{"type":"object","required":["events"],"properties":{"events":{"type":"array","items":{"type":"object","required":["id","at","actor","actor_name","action","subject","detail"],"properties":{"id":{"type":"integer"},"at":{"type":"string"},"actor":{"type":"string"},"actor_name":{"type":"string"},"actor_login":{"type":"string"},"action":{"type":"string"},"subject":{"type":"string"},"subject_name":{"type":"string"},"detail":{"type":"string"}}}}}},"Departed":{"type":"object","required":["projects","sessions"],"properties":{"projects":{"type":"array","items":{"type":"object","required":["id","name","creator","creator_name"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"creator":{"type":"string"},"creator_name":{"type":"string"}}}},"sessions":{"type":"array","items":{"type":"object","required":["person","name","session","save"],"properties":{"person":{"type":"string"},"name":{"type":"string"},"session":{"type":"string"},"save":{"type":"string"},"why":{"type":"string"},"on":{"type":"array","items":{"type":"string"}}}}}}},"ShareDraft":{"type":"object","required":["shared"],"properties":{"shared":{"type":"boolean"}}},"RenameDraft":{"type":"object","required":["name"],"properties":{"name":{"type":"string"}}},"ProjectDeletion":{"type":"object","required":["sessions","lost","code"],"properties":{"sessions":{"type":"integer"},"others":{"type":"array","items":{"type":"object","required":["person","name","sessions"],"properties":{"person":{"type":"string"},"name":{"type":"string"},"sessions":{"type":"integer"}}}},"busy":{"type":"string"},"unsaved":{"type":"array","items":{"type":"string"}},"lost":{"type":"string"},"code":{"type":"string"},"name":{"type":"string"},"each":{"type":"array","items":{"type":"object","required":["session","label","lost"],"properties":{"session":{"type":"string"},"label":{"type":"string"},"lost":{"type":"string"},"unlanded":{"type":"boolean"}}}}}},"DeletionDraft":{"type":"object","required":["code"],"properties":{"code":{"type":"string"},"discard_unsaved":{"type":"boolean"}}},"ProjectDeleted":{"type":"object","required":["sessions"],"properties":{"sessions":{"type":"integer"}}},"AccountDeletion":{"type":"object","required":["person","name","organizations","private_projects","private_sessions","shared_sessions","personal_machines","lost","code"],"properties":{"person":{"type":"string"},"name":{"type":"string"},"login":{"type":"string"},"organizations":{"type":"integer"},"sole_owner_orgs":{"type":"array","items":{"type":"object","required":["id","name"],"properties":{"id":{"type":"string"},"name":{"type":"string"}}}},"last_operator":{"type":"boolean"},"private_projects":{"type":"integer"},"private_sessions":{"type":"integer"},"shared_sessions":{"type":"integer"},"personal_machines":{"type":"integer"},"busy":{"type":"string"},"unsaved":{"type":"array","items":{"type":"string"}},"lost":{"type":"string"},"code":{"type":"string"}}},"AccountDeletionDraft":{"type":"object","required":["code"],"properties":{"code":{"type":"string"},"discard_unsaved":{"type":"boolean"},"password":{"type":"string"}}},"AccountDeleted":{"type":"object","required":["private_projects","private_sessions","shared_sessions_stopped","personal_machines"],"properties":{"private_projects":{"type":"integer"},"private_sessions":{"type":"integer"},"shared_sessions_stopped":{"type":"integer"},"personal_machines":{"type":"integer"}}},"OrgDeletion":{"type":"object","required":["id","name","projects","sessions","live_sessions","machines","members","lost","code"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"projects":{"type":"integer"},"sessions":{"type":"integer"},"live_sessions":{"type":"integer"},"machines":{"type":"integer"},"members":{"type":"integer"},"last_organization":{"type":"boolean"},"busy":{"type":"string"},"unsaved":{"type":"array","items":{"type":"string"}},"lost":{"type":"string"},"code":{"type":"string"}}},"OrgDeletionDraft":{"type":"object","required":["code"],"properties":{"code":{"type":"string"},"discard_unsaved":{"type":"boolean"},"password":{"type":"string"}}},"OrgDeleted":{"type":"object","required":["projects","sessions","machines","members_removed"],"properties":{"projects":{"type":"integer"},"sessions":{"type":"integer"},"machines":{"type":"integer"},"members_removed":{"type":"integer"}}},"AddressDraft":{"type":"object","required":["url"],"properties":{"url":{"type":"string"},"repository":{"type":"integer"}}},"AddressAnswer":{"type":"object","required":["result"],"properties":{"result":{"type":"string"},"rules":{"type":"array","items":{"type":"object","required":["host"],"properties":{"host":{"type":"string"},"ports":{"type":"array","items":{"type":"integer"}},"paths":{"type":"array","items":{"type":"string"}}}}},"commands":{"type":"array","items":{"type":"string"}}}},"AddressCheckDraft":{"type":"object","required":["url"],"properties":{"url":{"type":"string"}}},"AddressCheck":{"type":"object","required":["reach"],"properties":{"reach":{"type":"string"},"host":{"type":"string"},"words":{"type":"string"}}},"KeyList":{"type":"object","required":["keys"],"properties":{"keys":{"type":"array","items":{"type":"object","required":["id","name","organization","created_at","state"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"organization":{"type":"string"},"created_at":{"type":"string"},"expires_at":{"type":"string"},"state":{"type":"string"},"key":{"type":"string"}}}}}},"KeyDraft":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"days":{"type":"integer"}}},"Key":{"type":"object","required":["id","name","organization","created_at","state"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"organization":{"type":"string"},"created_at":{"type":"string"},"expires_at":{"type":"string"},"state":{"type":"string"},"key":{"type":"string"}}},"OperatorOrgList":{"type":"object","required":["organizations"],"properties":{"organizations":{"type":"array","items":{"type":"object","required":["id","name","members","owners","open_sessions","max_open_sessions","created_at"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"members":{"type":"integer"},"owners":{"type":"integer"},"open_sessions":{"type":"integer"},"max_open_sessions":{"type":"integer"},"created_at":{"type":"string"}}}}}},"OrgDraft":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"days":{"type":"integer"}}},"OrgMade":{"type":"object","required":["id","name","token","link"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"token":{"type":"string"},"link":{"type":"string"}}},"LimitDraft":{"type":"object","required":["max_open_sessions"],"properties":{"max_open_sessions":{"type":"integer"}}},"BudgetView":{"type":"object","required":["organization_id","organization_name","organization_limits","organization_usage","day_resets_at","month_resets_at"],"properties":{"organization_id":{"type":"string"},"organization_name":{"type":"string"},"organization_limits":{"type":"object","properties":{"max_open_sessions":{"type":"integer"},"max_turns_per_day":{"type":"integer"},"max_tokens_per_month":{"type":"integer"},"max_store_bytes":{"type":"integer"}}},"organization_usage":{"type":"object","properties":{"open_sessions":{"type":"integer"},"turns_today":{"type":"integer"},"tokens_this_month":{"type":"integer"},"store_bytes":{"type":"integer"}}},"member_limits":{"type":"object","properties":{"max_open_sessions":{"type":"integer"},"max_turns_per_day":{"type":"integer"},"max_tokens_per_month":{"type":"integer"},"max_store_bytes":{"type":"integer"}}},"member_usage":{"type":"object","properties":{"open_sessions":{"type":"integer"},"turns_today":{"type":"integer"},"tokens_this_month":{"type":"integer"},"store_bytes":{"type":"integer"}}},"members":{"type":"array","items":{"type":"object","required":["id","name","role","limits","usage"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"role":{"type":"string"},"limits":{"type":"object","properties":{"max_open_sessions":{"type":"integer"},"max_turns_per_day":{"type":"integer"},"max_tokens_per_month":{"type":"integer"},"max_store_bytes":{"type":"integer"}}},"usage":{"type":"object","properties":{"open_sessions":{"type":"integer"},"turns_today":{"type":"integer"},"tokens_this_month":{"type":"integer"},"store_bytes":{"type":"integer"}}}}}},"day_resets_at":{"type":"string"},"month_resets_at":{"type":"string"}}},"BudgetDraft":{"type":"object","properties":{"max_open_sessions":{"type":"integer"},"max_turns_per_day":{"type":"integer"},"max_tokens_per_month":{"type":"integer"},"max_store_bytes":{"type":"integer"}}},"OperatorPeople":{"type":"object","required":["people"],"properties":{"people":{"type":"array","items":{"type":"object","required":["id","name","organizations","operator","disabled"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"login":{"type":"string"},"organizations":{"type":"integer"},"operator":{"type":"boolean"},"disabled":{"type":"boolean"}}}}}},"ReportsView":{"type":"object","required":["to"],"properties":{"to":{"type":"string"}}},"OperatorReports":{"type":"object","required":["to","found","revision"],"properties":{"to":{"type":"string"},"agreed":{"type":"string"},"found":{"type":"string"},"why_off":{"type":"string"},"host":{"type":"string"},"changed_by":{"type":"string"},"changed_secs":{"type":"integer"},"revision":{"type":"integer"},"sent":{"type":"integer"},"failed":{"type":"integer"},"withheld":{"type":"integer"},"last_failure":{"type":"string"},"nodes_without":{"type":"array","items":{"type":"string"}}}},"ReportsDraft":{"type":"object","required":["on","revision"],"properties":{"on":{"type":"boolean"},"to":{"type":"string"},"revision":{"type":"integer"}}},"ApprovalDraft":{"type":"object","required":["machine","key_sha256","poll"],"properties":{"machine":{"type":"string"},"key_sha256":{"type":"string"},"poll":{"type":"string"},"kind":{"type":"string"},"platform":{"type":"string"},"version":{"type":"string"}}},"ApprovalStarted":{"type":"object","required":["id","code","url","expires_in_secs"],"properties":{"id":{"type":"string"},"code":{"type":"string"},"url":{"type":"string"},"expires_in_secs":{"type":"integer"}}},"PollDraft":{"type":"object","required":["poll"],"properties":{"poll":{"type":"string"}}},"ApprovalState":{"type":"object","required":["state"],"properties":{"state":{"type":"string"}}},"LoginList":{"type":"object","required":["logins"],"properties":{"logins":{"type":"array","items":{"type":"object","required":["agent","kind","state","connected_at"],"properties":{"agent":{"type":"string"},"kind":{"type":"string"},"hint":{"type":"string"},"endpoint_host":{"type":"string"},"state":{"type":"string"},"why":{"type":"string"},"expires_at":{"type":"string"},"refreshed_at":{"type":"string"},"refresh_error":{"type":"string"},"connected_at":{"type":"string"}}}}}},"AgentModels":{"type":"object","required":["agent"],"properties":{"agent":{"type":"string"},"version":{"type":"string"},"at":{"type":"string"},"models":{"type":"array","items":{"type":"object","required":["id","name"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"efforts":{"type":"array","items":{"type":"string"}},"default_effort":{"type":"string"},"default":{"type":"boolean"}}}}}},"LoginDraft":{"type":"object","required":["agent","kind","secret"],"properties":{"agent":{"type":"string"},"kind":{"type":"string"},"secret":{"type":"string"},"endpoint":{"type":"string"}}},"LoginView":{"type":"object","required":["agent","kind","state","connected_at"],"properties":{"agent":{"type":"string"},"kind":{"type":"string"},"hint":{"type":"string"},"endpoint_host":{"type":"string"},"state":{"type":"string"},"why":{"type":"string"},"expires_at":{"type":"string"},"refreshed_at":{"type":"string"},"refresh_error":{"type":"string"},"connected_at":{"type":"string"}}},"GitLoginList":{"type":"object","required":["logins"],"properties":{"logins":{"type":"array","items":{"type":"object","required":["forge","host","account","state","checked_at","connected_at"],"properties":{"forge":{"type":"string"},"host":{"type":"string"},"account":{"type":"string"},"hint":{"type":"string"},"scopes":{"type":"string"},"expires_at":{"type":"string"},"state":{"type":"string"},"why":{"type":"string"},"checked_at":{"type":"string"},"connected_at":{"type":"string"}}}}}},"GitLoginDraft":{"type":"object","required":["forge","token"],"properties":{"forge":{"type":"string"},"host":{"type":"string"},"token":{"type":"string"}}},"GitLoginView":{"type":"object","required":["forge","host","account","state","checked_at","connected_at"],"properties":{"forge":{"type":"string"},"host":{"type":"string"},"account":{"type":"string"},"hint":{"type":"string"},"scopes":{"type":"string"},"expires_at":{"type":"string"},"state":{"type":"string"},"why":{"type":"string"},"checked_at":{"type":"string"},"connected_at":{"type":"string"}}},"GitAnswerDraft":{"type":"object","required":["answer"],"properties":{"answer":{"type":"string"},"repository":{"type":"string"}}},"GitAnswered":{"type":"object","required":["answered"],"properties":{"answered":{"type":"integer"},"repositories":{"type":"array","items":{"type":"string"}}}},"PullRequestDraft":{"type":"object","properties":{"landing":{"type":"string"},"repository":{"type":"string"},"base":{"type":"string"},"title":{"type":"string"},"body":{"type":["string","null"]}}},"PullRequest":{"type":"object","required":["id","landing","repository","head","base","title","body","state","words","asked_at"],"properties":{"id":{"type":"string"},"forge":{"type":"string"},"landing":{"type":"string"},"repository":{"type":"string"},"repository_name":{"type":"string"},"head":{"type":"string"},"base":{"type":"string"},"title":{"type":"string"},"body":{"type":"string"},"state":{"type":"string"},"words":{"type":"string"},"why":{"type":"string"},"number":{"type":"integer"},"url":{"type":"string"},"asked_at":{"type":"string"},"read_at":{"type":"string"},"head_sha":{"type":"string"},"methods":{"type":"array","items":{"type":"string"}},"ways":{"type":"array","items":{"type":"object","required":["way","words"],"properties":{"way":{"type":"string"},"words":{"type":"string"}}}},"pushed_since":{"type":"string"},"merged_sha":{"type":"string"},"merge_why":{"type":"string"}}},"PullRequestList":{"type":"object","required":["pull_requests"],"properties":{"pull_requests":{"type":"array","items":{"type":"object","required":["id","landing","repository","head","base","title","body","state","words","asked_at"],"properties":{"id":{"type":"string"},"forge":{"type":"string"},"landing":{"type":"string"},"repository":{"type":"string"},"repository_name":{"type":"string"},"head":{"type":"string"},"base":{"type":"string"},"title":{"type":"string"},"body":{"type":"string"},"state":{"type":"string"},"words":{"type":"string"},"why":{"type":"string"},"number":{"type":"integer"},"url":{"type":"string"},"asked_at":{"type":"string"},"read_at":{"type":"string"},"head_sha":{"type":"string"},"methods":{"type":"array","items":{"type":"string"}},"ways":{"type":"array","items":{"type":"object","required":["way","words"],"properties":{"way":{"type":"string"},"words":{"type":"string"}}}},"pushed_since":{"type":"string"},"merged_sha":{"type":"string"},"merge_why":{"type":"string"}}}}}},"PullRequestPreview":{"type":"object","required":["landing","head","title","body","from"],"properties":{"landing":{"type":"string"},"head":{"type":"string"},"base":{"type":"string"},"title":{"type":"string"},"body":{"type":"string"},"from":{"type":"string"},"forge":{"type":"string"},"repository_name":{"type":"string"},"repository":{"type":"string"}}},"MergeWay":{"type":"object","required":["way","words"],"properties":{"way":{"type":"string"},"words":{"type":"string"}}},"MergeDraft":{"type":"object","required":["pull","head"],"properties":{"pull":{"type":"string"},"method":{"type":"string"},"head":{"type":"string"}}},"NetworkPolicy":{"type":"object","required":["project","mode","revision"],"properties":{"project":{"type":"string"},"mode":{"type":"string"},"hosts":{"type":"array","items":{"type":"object","required":["host"],"properties":{"host":{"type":"string"},"ports":{"type":"array","items":{"type":"integer"}},"paths":{"type":"array","items":{"type":"string"}}}}},"revision":{"type":"integer"},"changed_by":{"type":"string"},"changed_at":{"type":"string"},"workspaces":{"type":"integer"},"current":{"type":"integer"},"behind":{"type":"array","items":{"type":"object","required":["session","machine","why"],"properties":{"session":{"type":"string"},"machine":{"type":"string"},"why":{"type":"string"}}}},"asleep":{"type":"integer"},"more":{"type":"boolean"}}},"NetworkDraft":{"type":"object","required":["mode","revision"],"properties":{"mode":{"type":"string"},"hosts":{"type":"array","items":{"type":"object","required":["host"],"properties":{"host":{"type":"string"},"ports":{"type":"array","items":{"type":"integer"}},"paths":{"type":"array","items":{"type":"string"}}}}},"revision":{"type":"integer"}}},"ProjectEnv":{"type":"object","required":["project","revision"],"properties":{"project":{"type":"string"},"revision":{"type":"integer"},"variables":{"type":"array","items":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"value":{"type":"string"},"delivery":{"type":"string"},"placeholder":{"type":"string"},"header":{"type":"string"},"hosts":{"type":"array","items":{"type":"string"}},"ports":{"type":"array","items":{"type":"integer"}},"methods":{"type":"array","items":{"type":"string"}},"paths":{"type":"array","items":{"type":"string"}},"unreached":{"type":"array","items":{"type":"string"}},"set_by":{"type":"string"},"set_at":{"type":"string"}}}},"secrets":{"type":"array","items":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"value":{"type":"string"},"delivery":{"type":"string"},"placeholder":{"type":"string"},"header":{"type":"string"},"hosts":{"type":"array","items":{"type":"string"}},"ports":{"type":"array","items":{"type":"integer"}},"methods":{"type":"array","items":{"type":"string"}},"paths":{"type":"array","items":{"type":"string"}},"unreached":{"type":"array","items":{"type":"string"}},"set_by":{"type":"string"},"set_at":{"type":"string"}}}},"reach":{"type":"string"},"may_change":{"type":"boolean"},"keeps_secrets":{"type":"boolean"}}},"EnvDraft":{"type":"object","required":["changes","revision"],"properties":{"changes":{"type":"array","items":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"lane":{"type":"string"},"value":{"type":"string"},"delivery":{"type":"string"},"header":{"type":"string"},"hosts":{"type":"array","items":{"type":"string"}},"ports":{"type":"array","items":{"type":"integer"}},"methods":{"type":"array","items":{"type":"string"}},"paths":{"type":"array","items":{"type":"string"}},"keep":{"type":"boolean"},"remove":{"type":"boolean"},"move":{"type":"boolean"}}}},"revision":{"type":"integer"}}},"MachineList":{"type":"object","required":["machines"],"properties":{"machines":{"type":"array","items":{"type":"object","required":["id","name","whose","state"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"whose":{"type":"string"},"owner":{"type":"string"},"state":{"type":"string"},"seen_secs":{"type":"integer"},"addr":{"type":"string"},"version":{"type":"string"},"platform":{"type":"string"},"slots":{"type":"integer"},"max_sessions":{"type":"integer"},"min_memory_mib":{"type":"integer"},"min_disk_mib":{"type":"integer"},"standby_target":{"type":"integer"},"standbys_ready":{"type":"integer"},"standbys_warming":{"type":"integer"},"free_memory_mib":{"type":"integer"},"free_disk_mib":{"type":"integer"},"reported_secs":{"type":"integer"},"sessions":{"type":"integer"},"running":{"type":"integer"},"image":{"type":"string"},"image_state":{"type":"string"},"image_why":{"type":"string"},"version_problem":{"type":"string"},"limited":{"type":"boolean"}}}},"server_version":{"type":"string"}}},"MachineChange":{"type":"object","required":["action"],"properties":{"action":{"type":"string"},"name":{"type":"string"},"sessions":{"type":"integer"},"memory_mib":{"type":"integer"},"disk_mib":{"type":"integer"},"standbys":{"type":"integer"},"confirm":{"type":"string"}}},"MachineChanged":{"type":"object","required":["machine","said"],"properties":{"machine":{"type":"object","required":["id","name","whose","state"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"whose":{"type":"string"},"owner":{"type":"string"},"state":{"type":"string"},"seen_secs":{"type":"integer"},"addr":{"type":"string"},"version":{"type":"string"},"platform":{"type":"string"},"slots":{"type":"integer"},"max_sessions":{"type":"integer"},"min_memory_mib":{"type":"integer"},"min_disk_mib":{"type":"integer"},"standby_target":{"type":"integer"},"standbys_ready":{"type":"integer"},"standbys_warming":{"type":"integer"},"free_memory_mib":{"type":"integer"},"free_disk_mib":{"type":"integer"},"reported_secs":{"type":"integer"},"sessions":{"type":"integer"},"running":{"type":"integer"},"image":{"type":"string"},"image_state":{"type":"string"},"image_why":{"type":"string"},"version_problem":{"type":"string"},"limited":{"type":"boolean"}}},"said":{"type":"string"},"lost":{"type":"array","items":{"type":"string"}},"code":{"type":"string"}}},"SessionMachines":{"type":"object","required":["machines","said"],"properties":{"machines":{"type":"array","items":{"type":"object","required":["id","name","connected"],"properties":{"id":{"type":"string"},"name":{"type":"string"},"connected":{"type":"boolean"},"why_not":{"type":"string"},"here":{"type":"boolean"}}}},"said":{"type":"string"}}},"SummaryList":{"type":"object","required":["sessions","next","cursor"],"properties":{"sessions":{"type":"array","items":{"type":"object","required":["id","project_id","project_name","title","owner_id","owner_name","agent","state","waiting_on","waiting_reason","active_at","created_at","last_outcome","added","removed","files","landing","save","done_at","snoozed_until"],"properties":{"id":{"type":"string"},"project_id":{"type":"string"},"project_name":{"type":"string"},"title":{"type":"string"},"owner_id":{"type":"string"},"owner_name":{"type":"string"},"agent":{"type":"string"},"state":{"type":"string"},"waiting_on":{"type":"string"},"waiting_reason":{"type":"string"},"active_at":{"type":"string"},"created_at":{"type":"string"},"last_outcome":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"files":{"type":"integer"},"landing":{"type":"string"},"since_landing":{"type":"boolean"},"save":{"type":"string"},"done_at":{"type":"string"},"snoozed_until":{"type":"string"}}}},"next":{"type":"string"},"cursor":{"type":"string"}}},"SessionSummary":{"type":"object","required":["id","project_id","project_name","title","owner_id","owner_name","agent","state","waiting_on","waiting_reason","active_at","created_at","last_outcome","added","removed","files","landing","save","done_at","snoozed_until"],"properties":{"id":{"type":"string"},"project_id":{"type":"string"},"project_name":{"type":"string"},"title":{"type":"string"},"owner_id":{"type":"string"},"owner_name":{"type":"string"},"agent":{"type":"string"},"state":{"type":"string"},"waiting_on":{"type":"string"},"waiting_reason":{"type":"string"},"active_at":{"type":"string"},"created_at":{"type":"string"},"last_outcome":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"files":{"type":"integer"},"landing":{"type":"string"},"since_landing":{"type":"boolean"},"save":{"type":"string"},"done_at":{"type":"string"},"snoozed_until":{"type":"string"}}},"SessionGone":{"type":"object","required":["id"],"properties":{"id":{"type":"string"}}},"MarkDraft":{"type":"object","properties":{"done":{"type":"boolean"},"snoozed_until":{"type":"string"}}},"TerminalDraft":{"type":"object","required":["rows","cols"],"properties":{"rows":{"type":"integer"},"cols":{"type":"integer"},"attach":{"type":"string"}}},"TerminalTicket":{"type":"object","required":["terminal","ticket","expires_in"],"properties":{"terminal":{"type":"string"},"ticket":{"type":"string"},"expires_in":{"type":"integer"}}},"TerminalView":{"type":"object","required":["terminal","attached","opened_at"],"properties":{"terminal":{"type":"string"},"attached":{"type":"boolean"},"opened_at":{"type":"string"},"last_key_at":{"type":"string"}}},"TerminalList":{"type":"object","required":["terminals"],"properties":{"terminals":{"type":"array","items":{"type":"object","required":["terminal","attached","opened_at"],"properties":{"terminal":{"type":"string"},"attached":{"type":"boolean"},"opened_at":{"type":"string"},"last_key_at":{"type":"string"}}}}}},"SshDraft":{"type":"object","required":["pubkey"],"properties":{"pubkey":{"type":"string"}}},"SshTicket":{"type":"object","required":["ssh","ticket","expires_in"],"properties":{"ssh":{"type":"string"},"ticket":{"type":"string"},"expires_in":{"type":"integer"}}},"RecordPage":{"type":"object","required":["events","more","last_seq"],"properties":{"events":{"type":"array","items":{"type":"object","required":["seq","event","data"],"properties":{"seq":{"type":"integer"},"event":{"type":"string"},"data":{}}}},"more":{"type":"boolean"},"last_seq":{"type":"integer"}}},"ChangeList":{"type":"object","required":["checkpoint","files"],"properties":{"checkpoint":{"type":"integer"},"files":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"cut":{"type":"boolean"},"behind":{"type":"string"},"repositories":{"type":"array","items":{"type":"object","required":["repository","state"],"properties":{"repository":{"type":"string"},"state":{"type":"string"},"why":{"type":"string"}}}},"beside":{"type":"array","items":{"type":"string"}},"beside_more":{"type":["integer","null"]},"beside_cut":{"type":["boolean","null"]}}},"ErrorBody":{"type":"object","required":["error","message"],"properties":{"error":{"type":"string"},"message":{"type":"string"}}},"TurnQueued":{"type":"object","required":["turn_id","ordinal","prompt"],"properties":{"turn_id":{"type":"string"},"ordinal":{"type":"integer"},"prompt":{"type":"string"},"model":{"type":"string"},"effort":{"type":"string"}}},"TurnOnly":{"type":"object","required":["turn_id"],"properties":{"turn_id":{"type":"string"}}},"TurnText":{"type":"object","required":["turn_id","text"],"properties":{"turn_id":{"type":"string"},"text":{"type":"string"}}},"TurnStep":{"type":"object","required":["turn_id","step","words"],"properties":{"turn_id":{"type":"string"},"step":{"type":"string"},"words":{"type":"string"},"name":{"type":"string"},"at":{"type":"integer"},"of":{"type":"integer"}}},"TurnSettled":{"type":"object","required":["turn_id","outcome"],"properties":{"turn_id":{"type":"string"},"outcome":{"type":"string"},"reason":{"type":"string"}}},"TurnItem":{"type":"object","required":["turn_id","item"],"properties":{"turn_id":{"type":"string"},"item":{"type":"object","required":["id","kind","status"],"properties":{"id":{"type":"string"},"kind":{"type":"string"},"status":{"type":"string"},"agent_type":{"type":"string"},"title":{"type":"string"},"text":{"type":"string"},"failed":{"type":"boolean"},"cut":{"type":"boolean"},"detail":{"type":"string"}}}}},"TurnUsage":{"type":"object","required":["turn_id","usage"],"properties":{"turn_id":{"type":"string"},"usage":{"type":"object","properties":{"input":{"type":"integer"},"output":{"type":"integer"},"cached":{"type":"integer"},"reasoning":{"type":"integer"}}}}},"TurnModel":{"type":"object","required":["turn_id","ran_model"],"properties":{"turn_id":{"type":"string"},"model":{"type":"string"},"effort":{"type":"string"},"ran_model":{"type":"string"},"ran_effort":{"type":"string"}}},"TurnRequest":{"type":"object","required":["turn_id","request"],"properties":{"turn_id":{"type":"string"},"request":{"type":"object","required":["id","ask","kind","title"],"properties":{"id":{"type":"string"},"ask":{"type":"string"},"kind":{"type":"string"},"title":{"type":"string"},"reason":{"type":"string"},"questions":{"type":"array","items":{"type":"object","required":["id","text"],"properties":{"id":{"type":"string"},"header":{"type":"string"},"text":{"type":"string"},"options":{"type":"array","items":{"type":"string"}}}}},"deadline":{"type":"string"},"publish":{"type":["object","null"],"required":["tool","landing","branch","repository","login","checkpoint","commit","saved_at","files"],"properties":{"tool":{"type":"string"},"landing":{"type":"string"},"branch":{"type":"string"},"repository":{"type":"string"},"login":{"type":"string"},"checkpoint":{"type":"integer"},"commit":{"type":"string"},"saved_at":{"type":"string"},"files":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"cut":{"type":"boolean"},"files_count":{"type":"integer"},"forge_runs":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"forge_runs_cut":{"type":"boolean"},"forge_runs_count":{"type":"integer"},"forge_runs_unknown":{"type":"boolean"},"commits":{"type":"integer"},"earlier":{"type":"array","items":{"type":"string"}},"earlier_cut":{"type":"boolean"},"base":{"type":"string"},"base_default":{"type":"string"},"base_default_unread":{"type":"boolean"},"title":{"type":"string"},"body":{"type":"string"},"notifies":{"type":"array","items":{"type":"string"}},"links":{"type":"array","items":{"type":"object","required":["words","address"],"properties":{"words":{"type":"string"},"address":{"type":"string"},"image":{"type":"boolean"}}}},"notifies_count":{"type":"integer"},"links_count":{"type":"integer"},"parts":{"type":"array","items":{"type":"object","required":["name","repository"],"properties":{"name":{"type":"string"},"repository":{"type":"string"},"login":{"type":"string"},"commit":{"type":"string"},"files":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"cut":{"type":"boolean"},"files_count":{"type":"integer"},"forge_runs":{"type":"array","items":{"type":"object","required":["path","status","added","removed","binary"],"properties":{"path":{"type":"string"},"path_hex":{"type":"string"},"old_path":{"type":"string"},"old_path_hex":{"type":"string"},"status":{"type":"string"},"added":{"type":"integer"},"removed":{"type":"integer"},"binary":{"type":"boolean"},"repository":{"type":"string"}}}},"forge_runs_cut":{"type":"boolean"},"forge_runs_count":{"type":"integer"},"forge_runs_unknown":{"type":"boolean"},"commits":{"type":"integer"},"earlier":{"type":"array","items":{"type":"string"}},"earlier_cut":{"type":"boolean"},"notifies":{"type":"array","items":{"type":"string"}},"notifies_count":{"type":"integer"}}}},"skipped":{"type":"array","items":{"type":"string"}},"beside":{"type":"array","items":{"type":"string"}},"beside_more":{"type":["integer","null"]},"beside_cut":{"type":["boolean","null"]}}}}}}},"TurnAnswer":{"type":"object","required":["turn_id","request_id"],"properties":{"turn_id":{"type":"string"},"request_id":{"type":"string"},"decision":{"type":"string"},"answers":{"type":"array","items":{"type":"object","required":["question","answer"],"properties":{"question":{"type":"string"},"answer":{"type":"string"}}}},"by":{"type":"string"},"reason":{"type":"string"}}},"TurnAnswered":{"type":"object","required":["turn_id","delivered"],"properties":{"turn_id":{"type":"string"},"request_id":{"type":"string"},"delivered":{"type":"boolean"},"reason":{"type":"string"}}},"RequestClosed":{"type":"object","required":["turn_id"],"properties":{"turn_id":{"type":"string"},"request_id":{"type":"string"},"reason":{"type":"string"}}},"SessionWaiting":{"type":"object","required":["reason"],"properties":{"turn_id":{"type":"string"},"reason":{"type":"string"}}},"SessionStopped":{"type":"object","required":["why"],"properties":{"why":{"type":"string"}}},"SessionIdleStop":{"type":"object","required":["ask"],"properties":{"ask":{"type":"integer"},"words":{"type":"string"}}},"SessionDeleted":{"type":"object","required":["by"],"properties":{"by":{"type":"string"},"lost":{"type":"string"},"words":{"type":"string"}}},"LoginRefused":{"type":"object","required":["reason"],"properties":{"turn_id":{"type":"string"},"agent":{"type":"string"},"reason":{"type":"string"}}},"RestoreChosen":{"type":"object","required":["chain","choice"],"properties":{"chain":{"type":"string"},"choice":{"type":"string"},"from":{"type":"integer"},"n":{"type":"integer"},"by":{"type":"string"},"lost":{"type":"string"}}},"WorkspaceRemoved":{"type":"object","required":["node","workspace"],"properties":{"node":{"type":"string"},"machine":{"type":"string"},"workspace":{"type":"string"},"inc":{"type":"integer"},"label":{"type":"string"},"forgotten":{"type":"boolean"}}},"WorkspaceDiscarded":{"type":"object","required":["node","workspace"],"properties":{"node":{"type":"string"},"machine":{"type":"string"},"workspace":{"type":"string"},"by":{"type":"string"},"lost":{"type":"string"}}},"SaveSettled":{"type":"object","required":["ask","state"],"properties":{"ask":{"type":"integer"},"state":{"type":"string"},"reason":{"type":"string"}}},"CheckpointMade":{"type":"object","required":["n","commit"],"properties":{"n":{"type":"integer"},"commit":{"type":"string"},"repository":{"type":"string"}}},"LandingStarted":{"type":"object","required":["landing","branch"],"properties":{"landing":{"type":"string"},"branch":{"type":"string"}}},"LandingEnded":{"type":"object","required":["landing","branch","state"],"properties":{"landing":{"type":"string"},"branch":{"type":"string"},"state":{"type":"string"},"commit":{"type":"string"},"reason":{"type":"string"}}},"PullRequestChanged":{"type":"object","required":["pull_request","state","head"],"properties":{"pull_request":{"type":"string"},"forge":{"type":"string"},"repository_name":{"type":"string"},"state":{"type":"string"},"head":{"type":"string"},"base":{"type":"string"},"number":{"type":"integer"},"url":{"type":"string"},"reason":{"type":"string"}}},"WorkspacePlaced":{"type":"object","required":["node","workspace"],"properties":{"node":{"type":"string"},"machine":{"type":"string"},"workspace":{"type":"string"},"inc":{"type":"integer"}}},"ExportChanged":{"type":"object","required":["workspace","state"],"properties":{"workspace":{"type":"string"},"node":{"type":"string"},"machine":{"type":"string"},"state":{"type":"string"},"branch":{"type":"string"},"commit":{"type":"string"},"reason":{"type":"string"},"parts":{"type":"array","items":{"type":"object","required":["repository","state"],"properties":{"repository":{"type":"string"},"state":{"type":"string"},"commit":{"type":"string"},"why":{"type":"string"}}}}}},"NetworkRefused":{"type":"object","required":["code","words"],"properties":{"turn_id":{"type":"string"},"host":{"type":"string"},"code":{"type":"string"},"count":{"type":"integer"},"words":{"type":"string"},"command":{"type":"string"},"agent_own":{"type":"string"}}},"EnvChanged":{"type":"object","required":["revision","words"],"properties":{"revision":{"type":"integer"},"count":{"type":"integer"},"name":{"type":"string"},"change":{"type":"string"},"words":{"type":"string"}}},"RepositoryChanged":{"type":"object","required":["url","words"],"properties":{"url":{"type":"string"},"words":{"type":"string"}}},"SessionRenamed":{"type":"object","required":["title"],"properties":{"title":{"type":"string"}}}};

/** Every operation of the API, by its id: method, path, parameters, body and answers by status. */
export const OPERATIONS = {
 "Health": {
  "id": "Health",
  "method": "GET",
  "path": "/health",
  "body": null,
  "params": [],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Health"
   }
  }
 },
 "ListProjects": {
  "id": "ListProjects",
  "method": "GET",
  "path": "/projects",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ProjectList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "CreateProject": {
  "id": "CreateProject",
  "method": "POST",
  "path": "/projects",
  "body": "ProjectDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Project"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListSessions": {
  "id": "ListSessions",
  "method": "GET",
  "path": "/sessions",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "SessionList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "CreateSession": {
  "id": "CreateSession",
  "method": "POST",
  "path": "/sessions",
  "body": "SessionDraft",
  "params": [
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Session"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "budget_exceeded"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "GetSession": {
  "id": "GetSession",
  "method": "GET",
  "path": "/sessions/{id}",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "SessionDetail"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SendPrompt": {
  "id": "SendPrompt",
  "method": "POST",
  "path": "/sessions/{id}/prompts",
  "body": "PromptDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "202": {
    "kind": "json",
    "schema": "Turn"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "budget_exceeded"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Interrupt": {
  "id": "Interrupt",
  "method": "POST",
  "path": "/sessions/{id}/interrupt",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "InterruptResult"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operation_reused"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Events": {
  "id": "Events",
  "method": "GET",
  "path": "/sessions/{id}/events",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Last-Event-ID",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "text/event-stream"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Diff": {
  "id": "Diff",
  "method": "GET",
  "path": "/sessions/{id}/diff",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "turn",
    "in": "query",
    "required": false
   },
   {
    "name": "checkpoint",
    "in": "query",
    "required": false
   },
   {
    "name": "repository",
    "in": "query",
    "required": false
   },
   {
    "name": "path",
    "in": "query",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "text/x-diff"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid",
     "path_not_text"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_checkpoint",
     "no_repository",
     "no_file"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "running",
     "refused",
     "no_base"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "making",
     "busy",
     "too_slow",
     "no_store"
    ]
   }
  }
 },
 "StopSession": {
  "id": "StopSession",
  "method": "POST",
  "path": "/sessions/{id}/stop",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "202": {
    "kind": "json",
    "schema": "Saves"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operation_reused"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Saves": {
  "id": "Saves",
  "method": "GET",
  "path": "/sessions/{id}/saves",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Saves"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Export": {
  "id": "Export",
  "method": "POST",
  "path": "/sessions/{id}/export",
  "body": "ExportDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "202": {
    "kind": "json",
    "schema": "ExportStarted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "git_login",
     "git_consent",
     "git_without",
     "busy",
     "discarded",
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "busy"
    ]
   }
  }
 },
 "Discard": {
  "id": "Discard",
  "method": "POST",
  "path": "/sessions/{id}/discard",
  "body": "DiscardDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "DiscardAnswer"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "ambiguous",
     "changed",
     "busy",
     "export_pending"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "DeleteSession": {
  "id": "DeleteSession",
  "method": "POST",
  "path": "/sessions/{id}/delete",
  "body": "DeleteDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "DeleteAnswer"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "changed",
     "busy"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Recover": {
  "id": "Recover",
  "method": "POST",
  "path": "/sessions/{id}/recover",
  "body": "RecoverDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "RecoverAnswer"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "conflict"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "ProjectStore": {
  "id": "ProjectStore",
  "method": "GET",
  "path": "/projects/{id}/store",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "StoreBytes"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Checkpoints": {
  "id": "Checkpoints",
  "method": "GET",
  "path": "/sessions/{id}/checkpoints",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "CheckpointList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "Land": {
  "id": "Land",
  "method": "POST",
  "path": "/sessions/{id}/land",
  "body": "LandDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "202": {
    "kind": "json",
    "schema": "Landing"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_repository"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "no_repository",
     "no_change",
     "branch",
     "running",
     "busy",
     "git_login",
     "git_consent",
     "git_without",
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "Landings": {
  "id": "Landings",
  "method": "GET",
  "path": "/sessions/{id}/landings",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "LandingList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "SignIn": {
  "id": "SignIn",
  "method": "POST",
  "path": "/auth/sign-in",
  "body": "SignInDraft",
  "params": [],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Me"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "wrong"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "no_organization"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "slowed"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "busy",
     "unavailable"
    ]
   }
  }
 },
 "SignOut": {
  "id": "SignOut",
  "method": "POST",
  "path": "/auth/sign-out",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Me": {
  "id": "Me",
  "method": "GET",
  "path": "/auth/me",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Me"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SwitchOrg": {
  "id": "SwitchOrg",
  "method": "POST",
  "path": "/auth/switch",
  "body": "SwitchDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ChangePassword": {
  "id": "ChangePassword",
  "method": "POST",
  "path": "/auth/password",
  "body": "PasswordDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "wrong_password"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "busy"
    ]
   }
  }
 },
 "AccountDeletion": {
  "id": "AccountDeletion",
  "method": "GET",
  "path": "/auth/me/deletion",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AccountDeletion"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "DeleteAccount": {
  "id": "DeleteAccount",
  "method": "POST",
  "path": "/auth/me/deletion",
  "body": "AccountDeletionDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AccountDeleted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "wrong_password"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "sole_owner",
     "last_operator",
     "changed",
     "busy",
     "unsaved"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "busy",
     "short_of_memory"
    ]
   }
  }
 },
 "UseReset": {
  "id": "UseReset",
  "method": "POST",
  "path": "/auth/reset",
  "body": "ResetDraft",
  "params": [],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "410": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "replaced"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "slowed"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "busy",
     "unavailable"
    ]
   }
  }
 },
 "LookInvitation": {
  "id": "LookInvitation",
  "method": "POST",
  "path": "/invitations/look",
  "body": "TokenDraft",
  "params": [],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "InvitationLook"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "slowed"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "busy",
     "unavailable"
    ]
   }
  }
 },
 "AcceptInvitation": {
  "id": "AcceptInvitation",
  "method": "POST",
  "path": "/invitations/accept",
  "body": "AcceptDraft",
  "params": [],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Accepted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "login_taken"
    ]
   },
   "410": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "spent"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "slowed"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "busy",
     "unavailable"
    ]
   }
  }
 },
 "GetOrg": {
  "id": "GetOrg",
  "method": "GET",
  "path": "/org",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Org"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RenameOrg": {
  "id": "RenameOrg",
  "method": "POST",
  "path": "/org/name",
  "body": "RenameDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OrgDeletion": {
  "id": "OrgDeletion",
  "method": "GET",
  "path": "/org/deletion",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OrgDeletion"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "DeleteOrg": {
  "id": "DeleteOrg",
  "method": "POST",
  "path": "/org/deletion",
  "body": "OrgDeletionDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OrgDeleted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "wrong_password"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "last_organization",
     "changed",
     "busy",
     "unsaved"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "busy",
     "short_of_memory"
    ]
   }
  }
 },
 "FirstRun": {
  "id": "FirstRun",
  "method": "GET",
  "path": "/auth/first-run",
  "body": null,
  "params": [],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   }
  }
 },
 "CreateInvitation": {
  "id": "CreateInvitation",
  "method": "POST",
  "path": "/org/invitations",
  "body": "InvitationDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Invitation"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListInvitations": {
  "id": "ListInvitations",
  "method": "GET",
  "path": "/org/invitations",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "InvitationList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RevokeInvitation": {
  "id": "RevokeInvitation",
  "method": "POST",
  "path": "/org/invitations/{id}/revoke",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ChangeRole": {
  "id": "ChangeRole",
  "method": "POST",
  "path": "/org/members/{id}/role",
  "body": "RoleDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "last_owner"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RemoveMember": {
  "id": "RemoveMember",
  "method": "POST",
  "path": "/org/members/{id}/remove",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "last_owner",
     "only_organization"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Leave": {
  "id": "Leave",
  "method": "POST",
  "path": "/org/leave",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "last_owner",
     "only_organization"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ResetLink": {
  "id": "ResetLink",
  "method": "POST",
  "path": "/org/members/{id}/reset",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Link"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Audit": {
  "id": "Audit",
  "method": "GET",
  "path": "/org/audit",
  "body": null,
  "params": [
   {
    "name": "after",
    "in": "query",
    "required": false
   },
   {
    "name": "before",
    "in": "query",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AuditPage"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Departed": {
  "id": "Departed",
  "method": "GET",
  "path": "/org/departed",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Departed"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ShareProject": {
  "id": "ShareProject",
  "method": "POST",
  "path": "/projects/{id}/share",
  "body": "ShareDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "others_sessions"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RenameProject": {
  "id": "RenameProject",
  "method": "POST",
  "path": "/projects/{id}/name",
  "body": "RenameDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ProjectDeletion": {
  "id": "ProjectDeletion",
  "method": "GET",
  "path": "/projects/{id}/deletion",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ProjectDeletion"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "DeleteProject": {
  "id": "DeleteProject",
  "method": "POST",
  "path": "/projects/{id}/deletion",
  "body": "DeletionDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ProjectDeleted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "changed",
     "busy",
     "unsaved"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ChangeAddress": {
  "id": "ChangeAddress",
  "method": "POST",
  "path": "/projects/{id}/address",
  "body": "AddressDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AddressAnswer"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "no_shared_history",
     "not_readable",
     "unreached",
     "too_large",
     "unchecked",
     "moved",
     "landing"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_logins"
    ]
   }
  }
 },
 "CheckAddress": {
  "id": "CheckAddress",
  "method": "POST",
  "path": "/projects/check-address",
  "body": "AddressCheckDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AddressCheck"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "TakeOver": {
  "id": "TakeOver",
  "method": "POST",
  "path": "/projects/{id}/take-over",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListKeys": {
  "id": "ListKeys",
  "method": "GET",
  "path": "/keys",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "KeyList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "CreateKey": {
  "id": "CreateKey",
  "method": "POST",
  "path": "/keys",
  "body": "KeyDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Key"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RevokeKey": {
  "id": "RevokeKey",
  "method": "POST",
  "path": "/keys/{id}/revoke",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "StartApproval": {
  "id": "StartApproval",
  "method": "POST",
  "path": "/auth/approvals",
  "body": "ApprovalDraft",
  "params": [],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "ApprovalStarted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_many"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "busy",
     "unavailable"
    ]
   }
  }
 },
 "PollApproval": {
  "id": "PollApproval",
  "method": "POST",
  "path": "/auth/approvals/{id}/poll",
  "body": "PollDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ApprovalState"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "429": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_many"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ApprovePage": {
  "id": "ApprovePage",
  "method": "GET",
  "path": "/approve",
  "body": null,
  "params": [
   {
    "name": "code",
    "in": "query",
    "required": true
   }
  ],
  "answers": {
   "200": {
    "kind": "text/html"
   },
   "403": {
    "kind": "text/html"
   },
   "404": {
    "kind": "text/html"
   },
   "429": {
    "kind": "text/html"
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ApproveForm": {
  "id": "ApproveForm",
  "method": "POST",
  "path": "/approve",
  "body": null,
  "params": [],
  "answers": {
   "200": {
    "kind": "text/html"
   },
   "303": {
    "kind": "empty"
   },
   "400": {
    "kind": "text/html"
   },
   "401": {
    "kind": "text/html"
   },
   "403": {
    "kind": "text/html"
   },
   "404": {
    "kind": "text/html"
   },
   "429": {
    "kind": "text/html"
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorOrgs": {
  "id": "OperatorOrgs",
  "method": "GET",
  "path": "/operator/organizations",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OperatorOrgList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorCreateOrg": {
  "id": "OperatorCreateOrg",
  "method": "POST",
  "path": "/operator/organizations",
  "body": "OrgDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "OrgMade"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorLimit": {
  "id": "OperatorLimit",
  "method": "POST",
  "path": "/operator/organizations/{id}/limit",
  "body": "LimitDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorInviteOwner": {
  "id": "OperatorInviteOwner",
  "method": "POST",
  "path": "/operator/organizations/{id}/invite",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Link"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorOrgDeletion": {
  "id": "OperatorOrgDeletion",
  "method": "GET",
  "path": "/operator/organizations/{id}/deletion",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OrgDeletion"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorDeleteOrg": {
  "id": "OperatorDeleteOrg",
  "method": "POST",
  "path": "/operator/organizations/{id}/deletion",
  "body": "DeletionDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OrgDeleted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "last_organization",
     "changed",
     "busy",
     "unsaved"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorPeople": {
  "id": "OperatorPeople",
  "method": "GET",
  "path": "/operator/people",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OperatorPeople"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorReset": {
  "id": "OperatorReset",
  "method": "POST",
  "path": "/operator/people/{id}/reset",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "Link"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorDisable": {
  "id": "OperatorDisable",
  "method": "POST",
  "path": "/operator/people/{id}/disable",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operator"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorEnable": {
  "id": "OperatorEnable",
  "method": "POST",
  "path": "/operator/people/{id}/enable",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operator",
     "not_disabled"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorPersonDeletion": {
  "id": "OperatorPersonDeletion",
  "method": "GET",
  "path": "/operator/people/{id}/deletion",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AccountDeletion"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorDeletePerson": {
  "id": "OperatorDeletePerson",
  "method": "POST",
  "path": "/operator/people/{id}/deletion",
  "body": "DeletionDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AccountDeleted"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "operator",
     "sole_owner",
     "changed",
     "busy",
     "unsaved"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ServerReports": {
  "id": "ServerReports",
  "method": "GET",
  "path": "/server/error-reporting",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ReportsView"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorReports": {
  "id": "OperatorReports",
  "method": "GET",
  "path": "/operator/error-reporting",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OperatorReports"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SetReports": {
  "id": "SetReports",
  "method": "POST",
  "path": "/operator/error-reporting",
  "body": "ReportsDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "OperatorReports"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "changed",
     "no_sentry"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "not_in_effect"
    ]
   }
  }
 },
 "AnswerRequest": {
  "id": "AnswerRequest",
  "method": "POST",
  "path": "/sessions/{id}/answer",
  "body": "AnswerDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AnswerResult"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_waiting",
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListLogins": {
  "id": "ListLogins",
  "method": "GET",
  "path": "/logins",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "LoginList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ConnectLogin": {
  "id": "ConnectLogin",
  "method": "POST",
  "path": "/logins",
  "body": "LoginDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "LoginView"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid",
     "cannot_refresh"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_logins"
    ]
   }
  }
 },
 "AgentModels": {
  "id": "AgentModels",
  "method": "GET",
  "path": "/agents/{id}/models",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "AgentModels"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RemoveLogin": {
  "id": "RemoveLogin",
  "method": "POST",
  "path": "/logins/{id}/remove",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "LoginList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListMachines": {
  "id": "ListMachines",
  "method": "GET",
  "path": "/machines",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "MachineList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ChangeMachine": {
  "id": "ChangeMachine",
  "method": "POST",
  "path": "/machines/{id}",
  "body": "MachineChange",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "MachineChanged"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "removing"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "EvictMachine": {
  "id": "EvictMachine",
  "method": "POST",
  "path": "/machines/{id}/remove",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "MachineChanged"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SessionMachines": {
  "id": "SessionMachines",
  "method": "GET",
  "path": "/sessions/{id}/machines",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "SessionMachines"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListSummaries": {
  "id": "ListSummaries",
  "method": "GET",
  "path": "/summaries",
  "body": null,
  "params": [
   {
    "name": "after",
    "in": "query",
    "required": false
   },
   {
    "name": "limit",
    "in": "query",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "SummaryList"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SummaryFeed": {
  "id": "SummaryFeed",
  "method": "GET",
  "path": "/summaries/feed",
  "body": null,
  "params": [
   {
    "name": "cursor",
    "in": "query",
    "required": false
   },
   {
    "name": "Last-Event-ID",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "text/event-stream"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "cursor_stale"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "MarkSession": {
  "id": "MarkSession",
  "method": "POST",
  "path": "/sessions/{id}/mark",
  "body": "MarkDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "SessionSummary"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ListGitLogins": {
  "id": "ListGitLogins",
  "method": "GET",
  "path": "/git-logins",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "GitLoginList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ConnectGitLogin": {
  "id": "ConnectGitLogin",
  "method": "POST",
  "path": "/git-logins",
  "body": "GitLoginDraft",
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "GitLoginView"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid",
     "refused",
     "sso"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "502": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unchecked"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "busy",
     "no_logins"
    ]
   }
  }
 },
 "RemoveGitLogin": {
  "id": "RemoveGitLogin",
  "method": "POST",
  "path": "/git-logins/{id}/remove",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "GitLoginList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "AnswerGit": {
  "id": "AnswerGit",
  "method": "POST",
  "path": "/projects/{id}/git",
  "body": "GitAnswerDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "GitAnswered"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_logins"
    ]
   }
  }
 },
 "Record": {
  "id": "Record",
  "method": "GET",
  "path": "/sessions/{id}/record",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "after",
    "in": "query",
    "required": false
   },
   {
    "name": "upto",
    "in": "query",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "RecordPage"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "Change": {
  "id": "Change",
  "method": "GET",
  "path": "/sessions/{id}/change",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "turn",
    "in": "query",
    "required": false
   },
   {
    "name": "checkpoint",
    "in": "query",
    "required": false
   },
   {
    "name": "repository",
    "in": "query",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ChangeList"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_checkpoint",
     "no_repository"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "running",
     "refused",
     "no_base"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "making",
     "busy",
     "too_slow",
     "no_store"
    ]
   }
  }
 },
 "AskPullRequest": {
  "id": "AskPullRequest",
  "method": "POST",
  "path": "/sessions/{id}/pull-requests",
  "body": "PullRequestDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "202": {
    "kind": "json",
    "schema": "PullRequest"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_repository"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "several",
     "no_landing",
     "not_github",
     "git_login",
     "git_consent",
     "git_without",
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "PullRequests": {
  "id": "PullRequests",
  "method": "GET",
  "path": "/sessions/{id}/pull-requests",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "PullRequestList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "PullRequestPreview": {
  "id": "PullRequestPreview",
  "method": "GET",
  "path": "/sessions/{id}/pull-requests/preview",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "landing",
    "in": "query",
    "required": false
   },
   {
    "name": "repository",
    "in": "query",
    "required": false
   },
   {
    "name": "base",
    "in": "query",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "PullRequestPreview"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_repository"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "several",
     "no_landing",
     "not_github",
     "git_login",
     "git_consent",
     "git_without"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store",
     "busy"
    ]
   }
  }
 },
 "MergePullRequest": {
  "id": "MergePullRequest",
  "method": "POST",
  "path": "/sessions/{id}/pull-requests/merge",
  "body": "MergeDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "202": {
    "kind": "json",
    "schema": "PullRequest"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "moved",
     "merge_method",
     "not_open",
     "not_github",
     "git_login",
     "git_consent",
     "git_without",
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_store"
    ]
   }
  }
 },
 "NetworkPolicy": {
  "id": "NetworkPolicy",
  "method": "GET",
  "path": "/projects/{id}/network",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "NetworkPolicy"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SetNetwork": {
  "id": "SetNetwork",
  "method": "POST",
  "path": "/projects/{id}/network",
  "body": "NetworkDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "NetworkPolicy"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "stale"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "ProjectEnv": {
  "id": "ProjectEnv",
  "method": "GET",
  "path": "/projects/{id}/env",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ProjectEnv"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SetEnv": {
  "id": "SetEnv",
  "method": "POST",
  "path": "/projects/{id}/env",
  "body": "EnvDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "Mend-Operation",
    "in": "header",
    "required": false
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "ProjectEnv"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "stale",
     "other_lane",
     "absent",
     "refused",
     "value_needed",
     "over",
     "operation_reused"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "no_logins"
    ]
   }
  }
 },
 "OpenTerminal": {
  "id": "OpenTerminal",
  "method": "POST",
  "path": "/sessions/{id}/terminals",
  "body": "TerminalDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "TerminalTicket"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid",
     "size"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "not_owner",
     "origin"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_terminal"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_running",
     "too_many"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable",
     "stand_in"
    ]
   }
  }
 },
 "ListTerminals": {
  "id": "ListTerminals",
  "method": "GET",
  "path": "/sessions/{id}/terminals",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "TerminalList"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "not_owner",
     "origin"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "CloseTerminal": {
  "id": "CloseTerminal",
  "method": "POST",
  "path": "/sessions/{id}/terminals/{terminal}/close",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "terminal",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "not_owner",
     "origin"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found",
     "no_terminal"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OpenSsh": {
  "id": "OpenSsh",
  "method": "POST",
  "path": "/sessions/{id}/ssh",
  "body": "SshDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "201": {
    "kind": "json",
    "schema": "SshTicket"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden",
     "not_owner",
     "origin"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "409": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_running",
     "too_many"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "RenameSession": {
  "id": "RenameSession",
  "method": "POST",
  "path": "/sessions/{id}/title",
  "body": "RenameDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "GetBudget": {
  "id": "GetBudget",
  "method": "GET",
  "path": "/org/budget",
  "body": null,
  "params": [
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "BudgetView"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "SetMemberBudget": {
  "id": "SetMemberBudget",
  "method": "POST",
  "path": "/org/members/{id}/budget",
  "body": "BudgetDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorOrgBudget": {
  "id": "OperatorOrgBudget",
  "method": "GET",
  "path": "/operator/organizations/{id}/budget",
  "body": null,
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "BudgetView"
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 },
 "OperatorSetOrgBudget": {
  "id": "OperatorSetOrgBudget",
  "method": "POST",
  "path": "/operator/organizations/{id}/budget",
  "body": "BudgetDraft",
  "params": [
   {
    "name": "id",
    "in": "path",
    "required": true
   },
   {
    "name": "traceparent",
    "in": "header",
    "required": false
   }
  ],
  "answers": {
   "200": {
    "kind": "json",
    "schema": "Done"
   },
   "400": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "invalid"
    ]
   },
   "401": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unauthorized"
    ]
   },
   "403": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "forbidden"
    ]
   },
   "404": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "not_found"
    ]
   },
   "413": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "too_large"
    ]
   },
   "500": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "internal"
    ]
   },
   "503": {
    "kind": "json",
    "schema": "ErrorBody",
    "codes": [
     "unavailable"
    ]
   }
  }
 }
} as const;

export type OperationId = keyof typeof OPERATIONS;

/** Each operation's JSON request body, for those that take one. */
export interface Bodies {
  readonly CreateProject: ProjectDraft;
  readonly CreateSession: SessionDraft;
  readonly SendPrompt: PromptDraft;
  readonly Export: ExportDraft;
  readonly Discard: DiscardDraft;
  readonly DeleteSession: DeleteDraft;
  readonly Recover: RecoverDraft;
  readonly Land: LandDraft;
  readonly SignIn: SignInDraft;
  readonly SwitchOrg: SwitchDraft;
  readonly ChangePassword: PasswordDraft;
  readonly DeleteAccount: AccountDeletionDraft;
  readonly UseReset: ResetDraft;
  readonly LookInvitation: TokenDraft;
  readonly AcceptInvitation: AcceptDraft;
  readonly RenameOrg: RenameDraft;
  readonly DeleteOrg: OrgDeletionDraft;
  readonly CreateInvitation: InvitationDraft;
  readonly ChangeRole: RoleDraft;
  readonly ShareProject: ShareDraft;
  readonly RenameProject: RenameDraft;
  readonly DeleteProject: DeletionDraft;
  readonly ChangeAddress: AddressDraft;
  readonly CheckAddress: AddressCheckDraft;
  readonly CreateKey: KeyDraft;
  readonly StartApproval: ApprovalDraft;
  readonly PollApproval: PollDraft;
  readonly OperatorCreateOrg: OrgDraft;
  readonly OperatorLimit: LimitDraft;
  readonly OperatorDeleteOrg: DeletionDraft;
  readonly OperatorDeletePerson: DeletionDraft;
  readonly SetReports: ReportsDraft;
  readonly AnswerRequest: AnswerDraft;
  readonly ConnectLogin: LoginDraft;
  readonly ChangeMachine: MachineChange;
  readonly MarkSession: MarkDraft;
  readonly ConnectGitLogin: GitLoginDraft;
  readonly AnswerGit: GitAnswerDraft;
  readonly AskPullRequest: PullRequestDraft;
  readonly MergePullRequest: MergeDraft;
  readonly SetNetwork: NetworkDraft;
  readonly SetEnv: EnvDraft;
  readonly OpenTerminal: TerminalDraft;
  readonly OpenSsh: SshDraft;
  readonly RenameSession: RenameDraft;
  readonly SetMemberBudget: BudgetDraft;
  readonly OperatorSetOrgBudget: BudgetDraft;
}

/** Each operation's JSON answer on success, for those that answer JSON. */
export interface Answers {
  readonly Health: Health;
  readonly ListProjects: ProjectList;
  readonly CreateProject: Project;
  readonly ListSessions: SessionList;
  readonly CreateSession: Session;
  readonly GetSession: SessionDetail;
  readonly SendPrompt: Turn;
  readonly Interrupt: InterruptResult;
  readonly StopSession: Saves;
  readonly Saves: Saves;
  readonly Export: ExportStarted;
  readonly Discard: DiscardAnswer;
  readonly DeleteSession: DeleteAnswer;
  readonly Recover: RecoverAnswer;
  readonly ProjectStore: StoreBytes;
  readonly Checkpoints: CheckpointList;
  readonly Land: Landing;
  readonly Landings: LandingList;
  readonly SignIn: Me;
  readonly SignOut: Done;
  readonly Me: Me;
  readonly SwitchOrg: Done;
  readonly ChangePassword: Done;
  readonly AccountDeletion: AccountDeletion;
  readonly DeleteAccount: AccountDeleted;
  readonly UseReset: Done;
  readonly LookInvitation: InvitationLook;
  readonly AcceptInvitation: Accepted;
  readonly GetOrg: Org;
  readonly RenameOrg: Done;
  readonly OrgDeletion: OrgDeletion;
  readonly DeleteOrg: OrgDeleted;
  readonly FirstRun: Done;
  readonly CreateInvitation: Invitation;
  readonly ListInvitations: InvitationList;
  readonly RevokeInvitation: Done;
  readonly ChangeRole: Done;
  readonly RemoveMember: Done;
  readonly Leave: Done;
  readonly ResetLink: Link;
  readonly Audit: AuditPage;
  readonly Departed: Departed;
  readonly ShareProject: Done;
  readonly RenameProject: Done;
  readonly ProjectDeletion: ProjectDeletion;
  readonly DeleteProject: ProjectDeleted;
  readonly ChangeAddress: AddressAnswer;
  readonly CheckAddress: AddressCheck;
  readonly TakeOver: Done;
  readonly ListKeys: KeyList;
  readonly CreateKey: Key;
  readonly RevokeKey: Done;
  readonly StartApproval: ApprovalStarted;
  readonly PollApproval: ApprovalState;
  readonly OperatorOrgs: OperatorOrgList;
  readonly OperatorCreateOrg: OrgMade;
  readonly OperatorLimit: Done;
  readonly OperatorInviteOwner: Link;
  readonly OperatorOrgDeletion: OrgDeletion;
  readonly OperatorDeleteOrg: OrgDeleted;
  readonly OperatorPeople: OperatorPeople;
  readonly OperatorReset: Link;
  readonly OperatorDisable: Done;
  readonly OperatorEnable: Done;
  readonly OperatorPersonDeletion: AccountDeletion;
  readonly OperatorDeletePerson: AccountDeleted;
  readonly ServerReports: ReportsView;
  readonly OperatorReports: OperatorReports;
  readonly SetReports: OperatorReports;
  readonly AnswerRequest: AnswerResult;
  readonly ListLogins: LoginList;
  readonly ConnectLogin: LoginView;
  readonly AgentModels: AgentModels;
  readonly RemoveLogin: LoginList;
  readonly ListMachines: MachineList;
  readonly ChangeMachine: MachineChanged;
  readonly EvictMachine: MachineChanged;
  readonly SessionMachines: SessionMachines;
  readonly ListSummaries: SummaryList;
  readonly MarkSession: SessionSummary;
  readonly ListGitLogins: GitLoginList;
  readonly ConnectGitLogin: GitLoginView;
  readonly RemoveGitLogin: GitLoginList;
  readonly AnswerGit: GitAnswered;
  readonly Record: RecordPage;
  readonly Change: ChangeList;
  readonly AskPullRequest: PullRequest;
  readonly PullRequests: PullRequestList;
  readonly PullRequestPreview: PullRequestPreview;
  readonly MergePullRequest: PullRequest;
  readonly NetworkPolicy: NetworkPolicy;
  readonly SetNetwork: NetworkPolicy;
  readonly ProjectEnv: ProjectEnv;
  readonly SetEnv: ProjectEnv;
  readonly OpenTerminal: TerminalTicket;
  readonly ListTerminals: TerminalList;
  readonly CloseTerminal: Done;
  readonly OpenSsh: SshTicket;
  readonly RenameSession: Done;
  readonly GetBudget: BudgetView;
  readonly SetMemberBudget: Done;
  readonly OperatorOrgBudget: BudgetView;
  readonly OperatorSetOrgBudget: Done;
}

/** Each event kind this version knows, and the schema of its data (`api.read_event`). */
export const EVENTS = {
 "turn.queued": "TurnQueued",
 "turn.running": "TurnOnly",
 "turn.text": "TurnText",
 "turn.stopping": "TurnOnly",
 "turn.step": "TurnStep",
 "turn.settled": "TurnSettled",
 "turn.item": "TurnItem",
 "turn.usage": "TurnUsage",
 "turn.model": "TurnModel",
 "turn.request": "TurnRequest",
 "turn.answer": "TurnAnswer",
 "turn.answered": "TurnAnswered",
 "turn.request_closed": "RequestClosed",
 "session.waiting": "SessionWaiting",
 "session.drained": "SessionStopped",
 "session.idle_stop": "SessionIdleStop",
 "session.stopped_no_access": "SessionStopped",
 "session.deleted": "SessionDeleted",
 "login.refused": "LoginRefused",
 "restore.chosen": "RestoreChosen",
 "workspace.removed": "WorkspaceRemoved",
 "workspace.discarded": "WorkspaceDiscarded",
 "save.settled": "SaveSettled",
 "checkpoint.made": "CheckpointMade",
 "landing.started": "LandingStarted",
 "landing.ended": "LandingEnded",
 "pull_request.changed": "PullRequestChanged",
 "workspace.placed": "WorkspacePlaced",
 "export.changed": "ExportChanged",
 "network.refused": "NetworkRefused",
 "project.env_changed": "EnvChanged",
 "repository.changed": "RepositoryChanged",
 "session.renamed": "SessionRenamed"
} as const;

export type EventKind = keyof typeof EVENTS;

/** Each known kind's data. */
export interface EventData {
  readonly "turn.queued": TurnQueued;
  readonly "turn.running": TurnOnly;
  readonly "turn.text": TurnText;
  readonly "turn.stopping": TurnOnly;
  readonly "turn.step": TurnStep;
  readonly "turn.settled": TurnSettled;
  readonly "turn.item": TurnItem;
  readonly "turn.usage": TurnUsage;
  readonly "turn.model": TurnModel;
  readonly "turn.request": TurnRequest;
  readonly "turn.answer": TurnAnswer;
  readonly "turn.answered": TurnAnswered;
  readonly "turn.request_closed": RequestClosed;
  readonly "session.waiting": SessionWaiting;
  readonly "session.drained": SessionStopped;
  readonly "session.idle_stop": SessionIdleStop;
  readonly "session.stopped_no_access": SessionStopped;
  readonly "session.deleted": SessionDeleted;
  readonly "login.refused": LoginRefused;
  readonly "restore.chosen": RestoreChosen;
  readonly "workspace.removed": WorkspaceRemoved;
  readonly "workspace.discarded": WorkspaceDiscarded;
  readonly "save.settled": SaveSettled;
  readonly "checkpoint.made": CheckpointMade;
  readonly "landing.started": LandingStarted;
  readonly "landing.ended": LandingEnded;
  readonly "pull_request.changed": PullRequestChanged;
  readonly "workspace.placed": WorkspacePlaced;
  readonly "export.changed": ExportChanged;
  readonly "network.refused": NetworkRefused;
  readonly "project.env_changed": EnvChanged;
  readonly "repository.changed": RepositoryChanged;
  readonly "session.renamed": SessionRenamed;
}

/** Each frame of the session list's feed (`GET /summaries/feed`), and the schema of its data. */
export const FEED = {
 "session.summary": "SessionSummary",
 "session.gone": "SessionGone"
} as const;

/** Each feed frame's data. */
export interface FeedData {
  readonly "session.summary": SessionSummary;
  readonly "session.gone": SessionGone;
}

/** Every code this version's `SessionSummary.waiting_reason` says (`api.Waiting`). A newer server may say another: read it as text. */
export const WAITING_REASONS = ["no_login","login_refused","no_logins_kept","git_consent","no_machine","node_silent","node_drained","git_probe","removal_holds","store_slow","network_policy","image_preparing","image_failed","checkpointing"] as const;

export type WaitingReason = (typeof WAITING_REASONS)[number];

/** Every `SessionSummary.waiting_on` this version says. */
export const WAITING_ON = ["request","login","operator","git_consent","machine","server","other"] as const;

export type WaitingOn = (typeof WAITING_ON)[number];

/** Every code this version's audit rows hold (`api.AuditAction`). An older row, or a newer server, may hold another: read it as text. */
export const AUDIT_ACTIONS = ["organization.created","organization.limit_set","organization.budget_set","organization.renamed","organization.deleted","invitation.created","invitation.revoked","invitation.accepted","member.added","member.role_changed","member.budget_set","member.removed","member.left","member.password_reset_issued","recovery.password_reset_issued","account.password_changed","account.disabled","account.enabled","account.deleted","server.error_reporting_changed","access_key.created","access_key.revoked","project.visibility_changed","project.renamed","project.taken_over","project.repository_changed","project.deleted","project.network_changed","project.env_changed","git_login.consented","session.stopped_no_access","machine.paired","machine.renamed","machine.drained","machine.undrained","machine.limited","machine.forgotten","machine.removed","machine.cut_off","terminal.opened","terminal.closed","ssh.opened","ssh.closed","agent.tool_called"] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];
