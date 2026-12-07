/**
 * How to start `mend` without a shell. On macOS and Linux the name runs as it is. On Windows, npm
 * installs `mend` as a `mend.cmd` shim, which only a shell can run: the shim's own script is found
 * and run with Node directly, its arguments kept apart, so nothing is read as a command line.
 */
import { accessSync, constants, readFileSync } from "node:fs";
import * as path from "node:path";

export interface Launch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** What resolving a launch reads of the machine; tests pass their own. */
export interface LaunchHost {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  /** pi's own runtime, when it is Node; a Bun-compiled pi's is pi itself, so null. */
  readonly node: string | null;
  readonly exists: (file: string) => boolean;
  readonly read: (file: string) => string | null;
}

const existsOnDisk = (file: string): boolean => {
  try {
    accessSync(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

const readOnDisk = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

export const HOST: LaunchHost = {
  platform: process.platform,
  env: process.env,
  node: process.versions["bun"] === undefined ? process.execPath : null,
  exists: existsOnDisk,
  read: readOnDisk,
};

/** Windows names its search path `Path`, though any spelling works. */
const searchPath = (env: NodeJS.ProcessEnv): ReadonlyArray<string> => {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  return (key === undefined ? "" : (env[key] ?? ""))
    .split(";")
    .filter((directory) => directory !== "");
};

/** The script an npm shim runs: `"%dp0%\node_modules\@sealant\mend\dist\main.js" %*`. */
const SHIM_SCRIPT = /"%~?dp0%?\\([^"%]+?\.[cm]?js)"/iu;

const fromShim = (shim: string, args: ReadonlyArray<string>, host: LaunchHost): Launch | null => {
  const text = host.read(shim);
  const relative = text === null ? undefined : SHIM_SCRIPT.exec(text)?.[1];
  if (relative === undefined) return null;
  const directory = path.win32.dirname(shim);
  const script = path.win32.join(directory, relative);
  // As the shim does: the Node beside it, else the one on the search path, else pi's own.
  const beside = path.win32.join(directory, "node.exe");
  const onPath = searchPath(host.env)
    .map((folder) => path.win32.join(folder, "node.exe"))
    .find(host.exists);
  const node = host.exists(beside) ? beside : (onPath ?? host.node);
  return node === null ? null : { command: node, args: [script, ...args] };
};

/**
 * The program and arguments that start `command` with no shell, or null when it cannot be found or
 * started that way (said as "mend is not installed").
 */
export const resolveLaunch = (
  command: string,
  args: ReadonlyArray<string>,
  host: LaunchHost = HOST,
): Launch | null => {
  if (host.platform !== "win32") return { command, args };
  const extension = path.win32.extname(command).toLowerCase();
  const isPath = command.includes("\\") || command.includes("/");
  const candidates = isPath
    ? [command]
    : searchPath(host.env).flatMap((folder) =>
        extension === ""
          ? [".exe", ".cmd"].map((suffix) => path.win32.join(folder, `${command}${suffix}`))
          : [path.win32.join(folder, command)],
      );
  // An executable before a shim, folder by folder, as Windows itself searches.
  for (const candidate of candidates) {
    if (!host.exists(candidate)) continue;
    const kind = path.win32.extname(candidate).toLowerCase();
    if (kind === ".cmd" || kind === ".bat") return fromShim(candidate, args, host);
    return { command: candidate, args };
  }
  return null;
};
