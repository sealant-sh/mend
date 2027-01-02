/**
 * The browser suite's rig: a Postgres of its own in Docker, a real `mend-server` serving a real
 * build of the console, and people made through the server's own commands and API. Nothing here
 * is a stand-in for the server. Every container and process it starts is its own, by exact name
 * and pid, and it stops them all.
 *
 * MEND_SERVER_BIN names the server to run (`blood build mend.server.main -o …`).
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_BIN = process.env["MEND_SERVER_BIN"] ?? "";

/** Waits for `ok` to hold, asking at once and then every `every` ms, until `ms` have passed. */
export const waitFor = async (what: string, ok: () => Promise<boolean> | boolean, ms = 60_000, every = 100): Promise<void> => {
  const end = Date.now() + ms;
  for (;;) {
    if (await ok()) return;
    if (Date.now() > end) throw new Error(`gave up after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, every));
  }
};

/**
 * A port for a server of the test's own, as `pkg/testport` picks one for the Blood rigs. A port 0
 * listener's number is from the kernel's range for outgoing connections, and closing it hands it
 * back before the server binds it: another worker's server, or an outgoing connection's end, can
 * take it first. So the port is from below that range, out of the ports our jobs use by number,
 * in a slice of the band for this Playwright worker alone (`TEST_PARALLEL_INDEX`), from a start
 * random for this worker, and bound once before it is given, which fails if anything holds it.
 */
const LOW = 12_000;
const FIXED: ReadonlyArray<readonly [number, number]> = [
  [5_000, 5_010],
  [5_432, 5_432],
  [7_070, 7_070],
  [28_990, 29_110],
];
const SLICES = 16;

/** The first port of the kernel's range for outgoing connections: 32768, Linux's default, when it can't be read. */
const ephemeralLow = (): number => {
  try {
    const n = Number(readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/)[0]);
    return Number.isInteger(n) && n > LOW && n <= 65_535 ? n : 32_768;
  } catch {
    return 32_768;
  }
};

const slice = Math.floor((ephemeralLow() - LOW) / SLICES);
const sliceStart = LOW + (Number(process.env["TEST_PARALLEL_INDEX"] ?? "0") % SLICES) * slice;
let nextInSlice = randomInt(slice);

/** Whether nothing holds port `p` on 127.0.0.1 now: bound once, and let go. */
const bindable = (p: number): Promise<boolean> =>
  new Promise((resolve) => {
    const s = createServer();
    s.unref();
    s.once("error", () => resolve(false));
    s.listen(p, "127.0.0.1", () => s.close(() => resolve(true)));
  });

export const freePort = async (): Promise<number> => {
  for (let i = 0; i < slice; i += 1) {
    const p = sliceStart + (nextInSlice % slice);
    nextInSlice += 1;
    if (FIXED.some(([a, b]) => p >= a && p <= b)) continue;
    if (await bindable(p)) return p;
  }
  throw new Error(`no free port in ${sliceStart} to ${sliceStart + slice - 1}`);
};

/** A Postgres container of this run's own. */
export interface Postgres {
  readonly name: string;
  readonly port: number;
  /** A database of its own, made now, and its URL. */
  database(prefix: string): string;
  /** Runs `statement` in database `url` (one `database` made), and says what it printed, one line a row. */
  sql(url: string, statement: string): string;
  stop(): void;
}

export const startPostgres = async (): Promise<Postgres> => {
  const name = `mend-web-e2e-${process.pid}-${randomBytes(3).toString("hex")}`;
  // On the host's network, on a port of this worker's: a container on Docker's bridge adds an
  // interface, and its address comes a moment later, while the other worker's browser is loading;
  // Chromium drops what it loads on any change of the machine's interfaces (ERR_NETWORK_CHANGED).
  // On a Mac, Docker Desktop needs host networking turned on for this (web/README.md).
  const port = await freePort();
  execFileSync("docker", ["run", "-d", "--rm", "--network", "host", "--name", name, "-e", "POSTGRES_USER=mend", "-e", "POSTGRES_PASSWORD=mend-e2e", "-e", "POSTGRES_DB=mend", "postgres:18-alpine", "-c", `port=${port}`, "-c", "listen_addresses=127.0.0.1"], { stdio: "pipe" });
  const stop = () => {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "pipe" });
    } catch {
      // Already gone: --rm took it when it stopped.
    }
  };
  try {
    // Ready on its port, over TCP: the server connects there.
    await waitFor("postgres to take connections", () => {
      try {
        execFileSync("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-p", String(port), "-U", "mend"], { stdio: "pipe" });
        return true;
      } catch {
        return false;
      }
    }, 90_000, 250);
    let n = 0;
    return {
      name,
      port,
      database: (prefix: string) => {
        n += 1;
        const db = `${prefix}_${process.pid}_${n}`.replace(/[^a-z0-9_]/g, "_");
        execFileSync("docker", ["exec", name, "psql", "-h", "127.0.0.1", "-p", String(port), "-U", "mend", "-d", "mend", "-c", `CREATE DATABASE ${db}`], { stdio: "pipe" });
        return `postgres://mend:mend-e2e@127.0.0.1:${port}/${db}`;
      },
      sql: (url: string, statement: string) => {
        const db = new URL(url).pathname.slice(1);
        // A long statement (an ask of 10,000 files) is past what a command line holds: it goes on
        // psql's standard input instead, as one statement still.
        if (statement.length > 64 * 1024) return execFileSync("docker", ["exec", "-i", name, "psql", "-h", "127.0.0.1", "-p", String(port), "-U", "mend", "-d", db, "-v", "ON_ERROR_STOP=1", "-At", "-f", "-"], { encoding: "utf8", input: statement, maxBuffer: 64 * 1024 * 1024 }).trim();
        return execFileSync("docker", ["exec", name, "psql", "-h", "127.0.0.1", "-p", String(port), "-U", "mend", "-d", db, "-v", "ON_ERROR_STOP=1", "-At", "-c", statement], { encoding: "utf8" }).trim();
      },
      stop,
    };
  } catch (e) {
    stop();
    throw e;
  }
};

/**
 * A machine of the organization's named `name`, as pairing leaves it, heard from a minute ago, in
 * database `url`: its id, which is what a workspace's row holds of its machine (`node_id`). The row
 * is made in a `WITH` read back by a `SELECT`, so psql prints the id alone: an `INSERT … RETURNING`
 * prints its command tag after it. Anything but one uuid is refused, so no fixture goes on with a
 * machine no row names.
 */
export const machineNamed = (pg: Postgres, url: string, name: string): string => {
  const id = pg.sql(
    url,
    `WITH made AS (
       INSERT INTO nodes (name, token_sha256, organization_id, platform, version, slots, last_seen_at)
       SELECT '${name}', decode(md5(random()::text) || md5(random()::text), 'hex'), (SELECT id FROM organizations ORDER BY created_at LIMIT 1), 'linux/amd64', '0.1.0-blood', 4, now() - interval '1 minute'
       RETURNING id
     ) SELECT id FROM made`,
  );
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new Error(`machineNamed: psql said ${JSON.stringify(id)}, not one machine's id`);
  return id;
};

/** A running server, with the log it wrote. */
export interface Server {
  readonly url: string;
  readonly port: number;
  readonly db: string;
  /** What the server wrote to its standard error so far. */
  log(): string;
  /** Stops it, and starts it again on the same port and database, serving `web`. */
  restart(web: string): Promise<void>;
  stop(): Promise<void>;
}

const stopChild = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });

export interface ServerOptions {
  /** A master key of its own (`--store-key-file`), so the server keeps people's logins. */
  readonly keepsLogins?: boolean;
  /** A stand-in forge the server may ask (`--forge-host`, `--forge-ca-file`), as 4.2b's tests do. */
  readonly forge?: Forge;
  /**
   * What to wait for before the server stops: the page's files still loading (its fonts), so a
   * stop never refuses one in flight and fails the test on the console's error.
   */
  readonly settle?: () => Promise<void>;
  /** A store and repositories of its own (`--store`, `--repos`, with the key), so it answers a session's change. */
  readonly keepsChanges?: boolean;
  /** Terminals answered by the server's stand-in shell, with no node (`MEND_SERVER_TEST_TERMINALS`): it echoes, and obeys `:emit N`, `:skip N`, `:replay N` and `:end WHY [STATUS]`. */
  readonly terminals?: boolean;
  /** Allows creating sessions of projects with several repositories (`MEND_SERVER_TEST_SEVERAL_REPOSITORIES`). */
  readonly severalRepositories?: boolean;
}

/** Where a server with `keepsChanges` keeps its repositories: `<repos>/<project>.git` is a project's. */
export const reposOf = (scratch: string, port: number): string => join(scratch, `repos-${port}`);

/** 4.2b's stand-in forge: GitHub's and GitLab's `/user` over TLS, every token made up. */
const FORGE_PY = fileURLToPath(new URL("../../apps/mend-server/testdata/forge.py", import.meta.url));

/** The made-up tokens the stand-in forge knows, by what it does with each (forge.py says). */
export const FORGE_TOKENS = {
  good: "ghp_made-up-good-for-the-browser-suite-1a2b",
  goodGitLab: "glpat-made-up-good-for-the-browser-suite-3c4d",
  slow: "ghp_made-up-slow-for-the-browser-suite-5e6f",
  sso: "ghp_made-up-sso-for-the-browser-suite-7a8b",
  refused: "ghp_made-up-refused-for-the-browser-suite-9c0d",
} as const;

export interface Forge {
  /** `forge.localhost:PORT` (GitHub's) and `gitlab.localhost:PORT` (GitLab's). */
  readonly github: string;
  readonly gitlab: string;
  readonly caFile: string;
  /** What the forge was asked: a line for each request, with the headers that carry a token. */
  readonly seen: () => string;
  readonly stop: () => Promise<void>;
}

const openssl = (args: ReadonlyArray<string>, cwd: string) => execFileSync("openssl", args, { cwd, stdio: ["ignore", "ignore", "pipe"] });

/** Starts the stand-in forge in a directory of `scratch`'s, with a CA and a certificate for each name of its own. */
export const startForge = async (scratch: string): Promise<Forge> => {
  const dir = mkdtempSync(join(scratch, "forge-"));
  mkdirSync(join(dir, "tls"));
  const ec = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
  openssl(["req", "-x509", ...ec, "-keyout", "ca.key", "-out", "ca.pem", "-days", "7", "-subj", "/CN=made-up forge CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"], dir);
  for (const name of ["forge.localhost", "gitlab.localhost"]) {
    writeFileSync(join(dir, `${name}.ext`), `subjectAltName=DNS:${name}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`);
    openssl(["req", ...ec, "-keyout", `tls/${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=${name}`], dir);
    openssl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "7", "-extfile", `${name}.ext`, "-out", `tls/${name}.pem`], dir);
  }
  const t = FORGE_TOKENS;
  writeFileSync(join(dir, "tokens.json"), JSON.stringify({ [t.good]: "good", [t.goodGitLab]: "good", [t.slow]: "slow", [t.sso]: "sso" }));
  const fd = openSync(join(dir, "forge.out"), "a");
  const child = spawn("python3", ["-I", FORGE_PY, dir], { env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  let port = 0;
  try {
    await waitFor("the stand-in forge", () => {
      if (child.exitCode !== null) throw new Error(`the stand-in forge exited with ${child.exitCode}:\n${readFileSync(join(dir, "forge.out"), "utf8")}`);
      try {
        port = Number(readFileSync(join(dir, "port"), "utf8").trim());
      } catch {
        return false;
      }
      return port > 0;
    });
  } catch (e) {
    await stopChild(child);
    throw e;
  }
  return {
    github: `forge.localhost:${port}`,
    gitlab: `gitlab.localhost:${port}`,
    caFile: join(dir, "ca.pem"),
    seen: () => {
      try {
        return readFileSync(join(dir, "seen.log"), "utf8");
      } catch {
        return "";
      }
    },
    stop: () => stopChild(child),
  };
};

export const startServer = async (db: string, web: string, scratch: string, options: ServerOptions = {}): Promise<Server> => {
  if (SERVER_BIN === "") throw new Error("MEND_SERVER_BIN is not set: build the server with `blood build mend.server.main -o out/mend-server` and name it");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const logPath = join(scratch, `server-${port}.log`);
  let child: ChildProcess | null = null;
  const launch = async (dir: string) => {
    const fd = openSync(logPath, "a");
    // What this launch writes starts here: a restart appends to the same log.
    const logFrom = readFileSync(logPath, "utf8").length;
    const keyArgs = options.keepsLogins === true || options.keepsChanges === true ? ["--store-key-file", join(scratch, `master-${port}.key`)] : [];
    const changeArgs = options.keepsChanges === true ? ["--store", join(scratch, `store-${port}`), "--repos", reposOf(scratch, port)] : [];
    const forgeArgs = options.forge === undefined ? [] : ["--forge-host", "forge.localhost", "--forge-host", "gitlab.localhost", "--forge-ca-file", options.forge.caFile];
    child = spawn(SERVER_BIN, ["--listen", `127.0.0.1:${port}`, "--database-url", db, "--web", dir, ...keyArgs, ...changeArgs, ...forgeArgs], {
      // A clean environment: nothing of the machine's own Mend reaches the server under test.
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", MEND_LOG_FORMAT: "json", HOME: scratch, ...(options.terminals === true ? { MEND_SERVER_TEST_TERMINALS: "1" } : {}), ...(options.severalRepositories === true ? { MEND_SERVER_TEST_SEVERAL_REPOSITORIES: "1" } : {}), ...(process.env["LD_LIBRARY_PATH"] === undefined ? {} : { LD_LIBRARY_PATH: process.env["LD_LIBRARY_PATH"] }) },
      stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    // `freePort` hands the port back before this server binds it, so another worker's server may
    // take it first. Then this one fails to bind, but `/health` answers, from the other: a test
    // would sign in to a server whose people have other passwords. So this server's own log must
    // say it listens on the port, in what this launch wrote, before its answer counts.
    const listening = `listening on http://127.0.0.1:${port}`;
    await waitFor(`the server on ${url}`, async () => {
      if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`the server exited with ${child.exitCode}:\n${readFileSync(logPath, "utf8")}`);
      if (!readFileSync(logPath, "utf8").slice(logFrom).includes(listening)) return false;
      try {
        return (await fetch(`${url}/health`)).ok;
      } catch {
        return false;
      }
    });
  };
  await launch(web);
  return {
    url,
    port,
    db,
    log: () => readFileSync(logPath, "utf8"),
    restart: async (dir: string) => {
      await options.settle?.();
      if (child !== null) await stopChild(child);
      await launch(dir);
    },
    stop: async () => {
      await options.settle?.();
      if (child !== null) await stopChild(child);
    },
  };
};

/** Runs a `mend-server` command on database `db`, with `input` on its standard input. */
export const serverCommand = (db: string, args: ReadonlyArray<string>, input = ""): string =>
  execFileSync(SERVER_BIN, [...args, "--database-url", db], {
    input,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...(process.env["LD_LIBRARY_PATH"] === undefined ? {} : { LD_LIBRARY_PATH: process.env["LD_LIBRARY_PATH"] }) },
  });

/** A person made by the rig: their login, password, and an access key of theirs. */
export interface Person {
  readonly name: string;
  readonly login: string;
  readonly password: string;
  readonly key: string;
}

/** A made-up password, unlike any real one: the rig's people only. */
export const madeUpPassword = (): string => `rig-${randomBytes(9).toString("hex")}`;

/** The server's first account, the operator, with a password to sign in with. */
export const makeOperator = (db: string, scratch: string, name = "Ada Lovelace", login = "ada"): Person => {
  const key = `mend_${randomBytes(32).toString("hex")}`;
  const keyFile = join(scratch, `${login}.key`);
  writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  serverCommand(db, ["create-person", "--name", name, "--key-file", keyFile]);
  const password = madeUpPassword();
  serverCommand(db, ["set-password", "--key-file", keyFile, "--login", login], `${password}\n`);
  return { name, login, password, key };
};

/** A scratch directory of this run's own. */
export const scratchDir = (): string => {
  const base = join(tmpdir(), "mend-web-e2e");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, "run-"));
};
