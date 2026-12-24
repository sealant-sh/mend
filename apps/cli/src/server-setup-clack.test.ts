import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { clackGuideUi, wrapped } from "./server-setup-clack.ts";
import {
  type GuideIo,
  type GuideObservations,
  type GuideOutcome,
  type GuideUi,
  runGuide,
} from "./server-setup-guide.ts";
import { nodeServerRuntime, resolveSetupSettings, type ServerConfig } from "./server-setup.ts";
import { redactCredentials } from "./shared.ts";

const DOWN = "\u001b[B";
/** A 24-bit or 256-colour escape: a colour of its own, not the terminal's palette. */
const TRUE_OR_256_COLOUR = new RegExp(String.raw`\x1b\[[34]8;[25];`);
const RIGHT = "\u001b[C";
const ENTER = "\r";
const CTRL_C = "\u0003";
const ESCAPE = "\u001b";
const BACKSPACE = "\u007f";

/** A terminal for Clack: keys go in, every frame it draws is kept. */
const terminal = () => {
  const input = new PassThrough();
  let drawn = "";
  const output = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      drawn += chunk.toString();
      done();
    },
  });
  return {
    ui: clackGuideUi({ input, output, redact: (text) => text.replaceAll("hunter2", "[redacted]") }),
    /** Each key once the prompt has drawn: Clack reads keys only while a prompt listens. */
    press: (...keys: ReadonlyArray<string>) => {
      let at = 0;
      const next = () => {
        const key = keys[at];
        if (key === undefined) return;
        at += 1;
        input.write(key);
        setTimeout(next, 15);
      };
      setTimeout(next, 15);
    },
    raw: () => drawn,
    text: () => stripVTControlCharacters(drawn),
    input,
  };
};

let open: Array<PassThrough> = [];
const opened = () => {
  const term = terminal();
  open.push(term.input);
  return term;
};
afterEach(() => {
  for (const input of open) input.destroy();
  open = [];
});

describe("the guide drawn with Clack", () => {
  it("picks with the arrow keys, from the preferred choice, with each detail as its hint", async () => {
    const term = opened();
    const picked = term.ui.select(
      "How will people reach this Mend?",
      [
        { label: "just this machine", hint: "a browser here", value: "machine" },
        { label: "my private network", hint: "a tailnet you control who joins", value: "network" },
        { label: "the public internet", value: "public" },
      ],
      1,
    );
    term.press(DOWN, ENTER);
    expect(await picked).toBe("public");
    const shown = term.text();
    expect(shown).toContain("How will people reach this Mend?");
    expect(shown).toContain("a tailnet you control who joins");
    expect(shown).not.toMatch(/\d-\d \[\d\]/);
  });

  it("takes the preferred choice on Enter", async () => {
    const term = opened();
    const picked = term.ui.select(
      "One organization on this server, or several?",
      [
        { label: "one organization", value: "single" },
        { label: "several organizations", value: "multi" },
      ],
      1,
    );
    term.press(ENTER);
    expect(await picked).toBe("multi");
  });

  it("answers Yes or No with a toggle, Enter taking the preferred answer", async () => {
    const kept = opened();
    const keep = kept.ui.confirm("Keep the mirrors as they are?", true);
    kept.press(ENTER);
    expect(await keep).toBe(true);
    expect(kept.text()).toMatch(/Yes/);

    const flipped = opened();
    const apply = flipped.ui.confirm("Apply?", true);
    flipped.press(RIGHT, ENTER);
    expect(await apply).toBe(false);
    expect(flipped.text()).not.toContain("[Y/n]");
  });

  it("takes the preferred text on Enter, and shows a refusal under the answer until it is fixed", async () => {
    const preferred = opened();
    const port = preferred.ui.text("Mend's web port", {
      preferred: "3106",
      validate: (input) => (input === "" || /^\d+$/.test(input) ? undefined : "A whole number."),
    });
    preferred.press(ENTER);
    expect(await port).toBe("3106");

    const fixed = opened();
    const origin = fixed.ui.text("The origin", {
      preferred: undefined,
      validate: (input) =>
        /^https?:\/\//.test(input) ? undefined : "An http:// or https:// origin.",
    });
    fixed.press(
      ..."mend",
      ENTER,
      BACKSPACE,
      BACKSPACE,
      BACKSPACE,
      BACKSPACE,
      ..."https://mend.lan",
      ENTER,
    );
    expect(await origin).toBe("https://mend.lan");
    expect(fixed.text()).toContain("An http:// or https:// origin.");
  });

  it("returns null on Ctrl+C and on Esc, for every kind of question", async () => {
    const select = opened();
    const picked = select.ui.select("Which one?", [{ label: "a", value: "a" }], 0);
    select.press(CTRL_C);
    expect(await picked).toBeNull();

    const confirm = opened();
    const yes = confirm.ui.confirm("Apply?", true);
    confirm.press(ESCAPE);
    expect(await yes).toBeNull();

    const text = opened();
    const typed = text.ui.text("Your domain for Mend", {
      preferred: undefined,
      validate: () => undefined,
    });
    text.press(CTRL_C);
    expect(await typed).toBeNull();
  });

  it("draws notes and observations along one rail, in the terminal's own colours, redacted", () => {
    const term = opened();
    term.ui.intro("Mend server setup");
    term.ui.info("Observed: Tailscale is up; this machine is mend-box.");
    term.ui.warn("mend.example.com did not resolve from this machine.");
    term.ui.note("Setup will install", [
      "reached          this machine only",
      "",
      "Same as: mend server setup --exposure loopback --token hunter2",
    ]);
    term.ui.cancel("Nothing changed.");
    const shown = term.text();
    for (const words of [
      "Mend server setup",
      "Observed: Tailscale is up",
      "did not resolve",
      "Setup will install",
      "Same as: mend server setup --exposure loopback --token [redacted]",
      "Nothing changed.",
    ])
      expect(shown).toContain(words);
    expect(shown).not.toContain("hunter2");
    expect(shown).toContain("│");
    // No 24-bit or 256-colour escapes: only the terminal's own palette, which its theme sets.
    expect(term.raw()).not.toMatch(TRUE_OR_256_COLOUR);
  });

  it("redacts each line of a note independently so a URL on one line never swallows an email on the next", () => {
    const input = new PassThrough();
    open.push(input);
    let drawn = "";
    const output = new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        drawn += chunk.toString();
        done();
      },
    });
    const ui = clackGuideUi({ input, output, redact: redactCredentials });
    ui.note("Ready to install", [
      "Domain          https://alpha.mend.run",
      "T3 Code         https://t3.alpha.mend.run",
      "Admin           Yiannis Panagidis <ypanagidis@gmail.com>",
      "Secret leak     https://oauth2:secret-token@example.com/repo.git",
    ]);
    const shown = stripVTControlCharacters(drawn);
    expect(shown).toContain("https://t3.alpha.mend.run");
    expect(shown).toContain("Yiannis Panagidis <ypanagidis@gmail.com>");
    expect(shown).not.toContain("https://gmail.com>");
    expect(shown).not.toContain("secret-token");
    expect(shown).toContain("https://example.com/repo.git");
  });

  it("supports multiselect with pre-checked defaults and masked password input", async () => {
    const multi = opened();
    const picked = multi.ui.multiselect?.(
      "Extras to include",
      [
        { label: "T3 Code", hint: "t3.alpha.mend.run", value: "t3" },
        { label: "Workspace SSH", hint: "port 2222", value: "ssh" },
        { label: "Live previews", hint: "*.previews.mend.run", value: "previews" },
      ],
      [0, 1, 2],
    );
    // Toggle off the first option (T3 Code) with Space, then confirm with Enter.
    multi.press(" ", ENTER);
    expect(await picked).toEqual(["ssh", "previews"]);

    const pw = opened();
    const secret = pw.ui.password?.("Your password", {
      validate: (value) => (value.length < 8 ? "At least 8 chars" : undefined),
    });
    pw.press(..."my-secret-password", ENTER);
    expect(await secret).toBe("my-secret-password");
    expect(pw.text()).not.toContain("my-secret-password");
  });
});

/** A private install served over https by Tailscale, without previews. */
const TAILNET_HTTPS: ServerConfig = {
  schemaVersion: 1,
  assetContract: "mend-docker-v2",
  serverVersion: "0.36.0",
  dockerContext: "default",
  dockerEndpoint: "unix:///var/run/docker.sock",
  dockerSocket: "/var/run/docker.sock",
  dockerSocketSource: "detected",
  bind: "127.0.0.1",
  appUrl: "https://mend-box.tailc79e49.ts.net",
  allowedOrigins: [],
  appPort: 3105,
  sshPort: 2222,
  bucket: "garage",
  exposure: "private",
  tenancy: "single",
  declared: [],
  mirrors: { npm: { maxSize: "10g" }, docker: { maxSize: "20g" } },
};

const quiet: GuideObservations = {
  tailscale: async () => null,
  lookupHost: async () => null,
  localAddresses: () => [],
  portTaken: async () => false,
  portHolder: async () => null,
};

/** The guide through real Clack prompts: each prompt answered with its keys once it draws. */
const drivenGuide = async (
  keys: ReadonlyArray<ReadonlyArray<string>>,
  saved: ServerConfig | null,
  extra: Partial<Parameters<typeof runGuide>[1]> = {},
): Promise<{ readonly outcome: GuideOutcome; readonly shown: string; readonly raw: string }> => {
  const term = opened();
  const answers = [...keys];
  const answering = <A extends ReadonlyArray<unknown>, R>(
    prompt: (...args: A) => Promise<R>,
  ): ((...args: A) => Promise<R>) => {
    return (...args) => {
      const next = answers.shift();
      if (next === undefined) throw new Error("the guide asked more than the script answers");
      const answered = prompt(...args);
      term.press(...next);
      return answered;
    };
  };
  const ui: GuideUi = {
    ...term.ui,
    select: (question, options, initial) =>
      answering(() => term.ui.select(question, options, initial))(),
    multiselect: (question, options, initial) =>
      answering(() => term.ui.multiselect!(question, options, initial))(),
    confirm: answering(term.ui.confirm),
    text: answering(term.ui.text),
    password: (question, options) => answering(() => term.ui.password!(question, options))(),
  };
  const io: GuideIo = {
    write: (line) => ui.message(line),
    ask: async () => {
      throw new Error("a drawn guide never asks for a typed line");
    },
    ui,
  };
  const outcome = await runGuide(io, {
    saved: saved === null ? null : resolveSetupSettings(saved, []),
    defaults: resolveSetupSettings(null, []),
    observe: quiet,
    resolve: (flags) => resolveSetupSettings(saved, flags),
    ...extra,
  });
  expect(answers).toEqual([]);
  return { outcome, shown: term.text(), raw: term.raw() };
};

describe("the guided server setup on a terminal that draws", () => {
  it("installs fresh on Enter alone: arrow-key choices, pre-checked extras and Yes / No", async () => {
    // access (This computer only) · extras (T3 Code pre-checked) · Install Mend now?
    const { outcome, shown, raw } = await drivenGuide([[ENTER], [ENTER], [ENTER]], null);
    expect(outcome).toEqual({ _tag: "apply", flags: ["--exposure", "loopback", "--t3-gateway"] });
    expect(shown).toContain("Mend server setup");
    expect(shown).toContain("Ready to install");
    expect(shown).toContain("Same as: mend server setup --exposure loopback --t3-gateway");
    expect(shown).not.toMatch(/\[Y\/n\]|\[y\/N\]|\d-\d \[\d\]/);
    expect(raw).not.toMatch(TRUE_OR_256_COLOUR);
  });

  it("stops on Ctrl+C mid-way, changing nothing", async () => {
    const { outcome } = await drivenGuide([[ENTER], [CTRL_C]], null);
    expect(outcome).toEqual({ _tag: "stopped" });
  });

  it("shows a saved install in a box and keeps it on Enter", async () => {
    const { outcome, shown } = await drivenGuide([[ENTER], [ENTER]], TAILNET_HTTPS);
    expect(outcome).toEqual({ _tag: "apply", flags: [] });
    expect(shown).toContain("Currently");
    expect(shown).toContain("Nothing changes");
    expect(shown).toContain("Same as: mend server setup --yes");
  });

  it("turns live previews on over the tailnet, where Mend's URL is https", async () => {
    const tailnet = {
      _tag: "Observed",
      hostname: "mend-preview.tailc79e49.ts.net",
      self: "mend-box.tailc79e49.ts.net",
      served: [],
    } as const;
    // change something · live previews (third topic) · yes · nothing else · apply
    const { outcome, shown } = await drivenGuide(
      [[DOWN, ENTER], [DOWN, DOWN, ENTER], ["y"], [ENTER], [ENTER]],
      TAILNET_HTTPS,
      {
        previewTailnet: async () => ({ hostname: tailnet.hostname, self: tailnet.self }),
        resolve: (flags) => resolveSetupSettings(TAILNET_HTTPS, flags, null, tailnet),
      },
    );
    expect(outcome).toEqual({ _tag: "apply", flags: ["--preview-tailnet"] });
    expect(shown).toContain("https://mend-preview.tailc79e49.ts.net:<port>");
  });
});

describe("wrapping for the rail", () => {
  it("breaks at words, and an indented line keeps its indent", () => {
    expect(wrapped("Docker: Mend runs in default, the one engine here", 20)).toEqual([
      "Docker: Mend runs in",
      "default, the one",
      "engine here",
    ]);
    expect(wrapped("  reached  this machine only", 16)).toEqual([
      "  reached  this",
      "  machine only",
    ]);
    expect(wrapped("a-word-longer-than-the-width", 8)).toEqual(["a-word-longer-than-the-width"]);
  });
});

describe("where setup asks", () => {
  it("asks in typed lines when standard input is not a terminal", () => {
    // Tests run with no terminal: scripts and CI get the typed questions, or none at all.
    const runtime = nodeServerRuntime();
    expect(runtime.prompter).toBeUndefined();
    expect(runtime.guideUi).toBeUndefined();
  });
});
