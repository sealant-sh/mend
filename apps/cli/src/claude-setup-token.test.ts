import { describe, expect, it } from "vitest";

import { claudeSecretOf, setupTokenIn } from "./claude-setup-token.ts";

const TOKEN = `sk-ant-oat01-${"Zx9_Qw-8".repeat(12)}`;
const URL = "https://claude.ai/oauth/authorize?public-challenge";

/** What Claude Code 2.1.347 writes into a pipe: whole frames drawn one after another. */
const frame = (body: string) =>
  `\u001b[?2004hWelcome to Claude Code v2.1.347\n\n \u001b]8;id=1;${URL}\u0007${URL}\u001b]8;;\u0007\n\n${body}`;

describe("the token claude setup-token printed", () => {
  it("is read from the last frame, without its colours or the lines around it", () => {
    const output =
      frame(" Paste code here if prompted\n > \n") +
      frame(" Paste code here if prompted\n > abc\n") +
      frame(
        ` \u001b[32m✓\u001b[39m Long-lived authentication token created successfully!\n\n` +
          ` Your OAuth token (valid for 1 year):\n\n \u001b[33m${TOKEN}\u001b[39m\n\n` +
          ` Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>\n`,
      );
    expect(setupTokenIn(output)).toBe(TOKEN);
  });

  it("is absent until Claude has printed one", () => {
    expect(setupTokenIn(frame(" Paste code here if prompted\n > \n"))).toBeNull();
    // A prefix alone, or a token cut short mid-chunk, is no token.
    expect(setupTokenIn("export CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-\n")).toBeNull();
    expect(setupTokenIn("sk-ant-oat01-Zx9_Qw")).toBeNull();
  });
});

describe("a pasted Claude credential", () => {
  it("travels as its setup token alone, whatever was pasted around it", () => {
    // A terminal's bracketed paste, and a pipe of the command's whole output.
    expect(claudeSecretOf(`\u001b[200~${TOKEN}\u001b[201~\n`)).toBe(TOKEN);
    expect(claudeSecretOf(frame(` Your OAuth token (valid for 1 year):\n\n ${TOKEN}\n`))).toBe(
      TOKEN,
    );
  });

  it("is otherwise left as it was", () => {
    const document = `{"claudeAiOauth":{"accessToken":"${TOKEN}","refreshToken":"r"}}`;
    expect(claudeSecretOf(`${document}\n`)).toBe(document);
    expect(claudeSecretOf("  sk-ant-api03-key  ")).toBe("sk-ant-api03-key");
  });
});
