/**
 * The browser suite's rig: a Postgres of its own in Docker, a real `mend-server` serving a real
 * build of the console, and people made through the server's own commands and API. Nothing here
 * is a stand-in for the server. Every container and process it starts is its own, by exact name
 * and pid, and it stops them all.
 *
 * MEND_SERVER_BIN names the server to run (`blood build mend.server.main -o …`).
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

/** A port free on 127.0.0.1 now. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (typeof a === "object" && a !== null ? resolve(a.port) : reject(new Error("no port"))));
    });
  });

/** A Postgres container of this run's own. */
export interface Postgres {
  readonly name: string;
  readonly port: number;
  /** A database of its own, made now, and its URL. */
  database(prefix: string): string;
  stop(): void;
}

export const startPostgres = async (): Promise<Postgres> => {
  const name = `mend-web-e2e-${process.pid}-${randomBytes(3).toString("hex")}`;
  execFileSync("docker", ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_USER=mend", "-e", "POSTGRES_PASSWORD=mend-e2e", "-e", "POSTGRES_DB=mend", "-p", "127.0.0.1::5432", "postgres:18-alpine"], { stdio: "pipe" });
  const stop = () => {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "pipe" });
    } catch {
      // Already gone: --rm took it when it stopped.
    }
  };
  try {
    const mapped = execFileSync("docker", ["port", name, "5432/tcp"], { encoding: "utf8" }).trim().split("\n")[0] ?? "";
    const port = Number.parseInt(mapped.split(":").at(-1) ?? "", 10);
    // Ready inside, and through the mapped port: the server connects through the port.
    await waitFor("postgres to take connections", () => {
      try {
        execFileSync("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "mend"], { stdio: "pipe" });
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
        execFileSync("docker", ["exec", name, "psql", "-h", "127.0.0.1", "-U", "mend", "-d", "mend", "-c", `CREATE DATABASE ${db}`], { stdio: "pipe" });
        return `postgres://mend:mend-e2e@127.0.0.1:${port}/${db}`;
      },
      stop,
    };
  } catch (e) {
    stop();
    throw e;
  }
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

export const startServer = async (db: string, web: string, scratch: string): Promise<Server> => {
  if (SERVER_BIN === "") throw new Error("MEND_SERVER_BIN is not set: build the server with `blood build mend.server.main -o out/mend-server` and name it");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const logPath = join(scratch, `server-${port}.log`);
  let child: ChildProcess | null = null;
  const launch = async (dir: string) => {
    const fd = openSync(logPath, "a");
    child = spawn(SERVER_BIN, ["--listen", `127.0.0.1:${port}`, "--database-url", db, "--web", dir], {
      // A clean environment: nothing of the machine's own Mend reaches the server under test.
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", MEND_LOG_FORMAT: "json", HOME: scratch, ...(process.env["LD_LIBRARY_PATH"] === undefined ? {} : { LD_LIBRARY_PATH: process.env["LD_LIBRARY_PATH"] }) },
      stdio: ["ignore", fd, fd],
    });
    closeSync(fd);
    await waitFor(`the server on ${url}`, async () => {
      if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`the server exited with ${child.exitCode}:\n${readFileSync(logPath, "utf8")}`);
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
      if (child !== null) await stopChild(child);
      await launch(dir);
    },
    stop: async () => {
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
