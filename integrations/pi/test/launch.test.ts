import { describe, expect, it } from "vitest";

import { type LaunchHost, resolveLaunch } from "../src/launch.ts";

/** npm's shim for a global `@sealant/mend`, as `npm install -g` writes it on Windows. */
const NPM_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@sealant\\mend\\dist\\main.js" %*',
  "",
].join("\r\n");

const windows = (
  files: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv,
  node: string | null = "C:\\Program Files\\nodejs\\node.exe",
): LaunchHost => ({
  platform: "win32",
  env,
  node,
  exists: (file) => file in files,
  read: (file) => files[file] ?? null,
});

const NPM = "C:\\Users\\p\\AppData\\Roaming\\npm";

describe("starting mend without a shell", () => {
  it("runs the name as it is on macOS and Linux", () => {
    for (const platform of ["linux", "darwin"] as const)
      expect(
        resolveLaunch("mend", ["acp", "--client", "pi"], {
          platform,
          env: {},
          node: "/usr/bin/node",
          exists: () => false,
          read: () => null,
        }),
      ).toEqual({ command: "mend", args: ["acp", "--client", "pi"] });
  });

  it("runs npm's mend.cmd as its own script under Node on Windows, arguments kept apart", () => {
    const host = windows(
      { [`${NPM}\\mend.cmd`]: NPM_SHIM, "C:\\Program Files\\nodejs\\node.exe": "" },
      { Path: `C:\\Windows\\system32;${NPM};C:\\Program Files\\nodejs` },
    );
    expect(resolveLaunch("mend", ["acp", "--client", "pi", "a & calc"], host)).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        `${NPM}\\node_modules\\@sealant\\mend\\dist\\main.js`,
        "acp",
        "--client",
        "pi",
        "a & calc",
      ],
    });
  });

  it("prefers the Node beside the shim, as the shim does", () => {
    const host = windows(
      { [`${NPM}\\mend.cmd`]: NPM_SHIM, [`${NPM}\\node.exe`]: "" },
      { PATH: NPM },
    );
    expect(resolveLaunch("mend", ["acp"], host)?.command).toBe(`${NPM}\\node.exe`);
  });

  it("uses pi's own Node when no other is found, and nothing when pi is not Node", () => {
    const files = { [`${NPM}\\mend.cmd`]: NPM_SHIM };
    expect(resolveLaunch("mend", [], windows(files, { PATH: NPM }, "C:\\pi\\node.exe"))).toEqual({
      command: "C:\\pi\\node.exe",
      args: [`${NPM}\\node_modules\\@sealant\\mend\\dist\\main.js`],
    });
    expect(resolveLaunch("mend", [], windows(files, { PATH: NPM }, null))).toBeNull();
  });

  it("runs an executable directly, before a shim in the same folder", () => {
    const host = windows(
      { "C:\\tools\\mend.exe": "", "C:\\tools\\mend.cmd": NPM_SHIM },
      { PATH: "C:\\tools" },
    );
    expect(resolveLaunch("mend", ["acp"], host)).toEqual({
      command: "C:\\tools\\mend.exe",
      args: ["acp"],
    });
  });

  it("never runs a shim it cannot read as npm's, and says mend is missing when there is none", () => {
    const odd = windows(
      { "C:\\tools\\mend.cmd": "@echo off\r\nmend-real.exe %*\r\n" },
      { PATH: "C:\\tools" },
    );
    expect(resolveLaunch("mend", [], odd)).toBeNull();
    expect(resolveLaunch("mend", [], windows({}, { PATH: "C:\\tools" }))).toBeNull();
  });
});
