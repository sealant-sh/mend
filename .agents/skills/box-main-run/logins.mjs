#!/usr/bin/env node
// When the agent logins in the run's saved data expire, and whether each is held against refresh
// (SKILL.md, steps 1 and 6). Reads a pg_dumpall file and the install identity that seals its
// logins, both on this machine, and prints one line per active Codex or Claude login with times
// only: never a token, a key or an email.
//
//   node .agents/skills/box-main-run/logins.mjs [<world.sql> <identity.env>]
//
// Defaults to the data the next master is built from: ~/.local/share/mend-check-vms/box/world.sql
// and identity.env beside it. Each line:
//
//   login <provider> <kind> · <status> · access expires <UTC> (in <h> h) · refreshed <UTC> · held|free
//
// and, on a Codex line, after `refreshed`:
//
//   · refresh on the run of <YYYY-MM-DD> (sealant's window opens <UTC>)
//
// `held` means the data holds the login against refresh (vm save's claim), so only the run's own
// copy, which lifts it (refresher.sh lift), refreshes it. Exit 0; 2 when the files cannot be read.
//
// The refresh's run (SKILL.md, "The logins"): sealant's sweeper refreshes a Codex login only once
// its access token expires within 24 hours, so the earliest refresh is at the window's opening.
// The daily run starts at 02:00 UTC, and the run that refreshes is the first to start less than 30
// hours before expiry: the window opens before 08:00 UTC that night, which lane A waits for, and
// the run before it would leave the next run's token expiring at least 6 hours into that run.
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const box = join(
  process.env.MEND_CHECK_VMS ?? join(homedir(), ".local/share/mend-check-vms"),
  "box",
);
const [dump = join(box, "world.sql"), identity = join(box, "identity.env")] = process.argv.slice(2);

// The dump is read a line at a time, and only up to the end of connected_accounts: the whole file
// passed 512 MiB on 3 Dec 2026, past the longest string Node makes (SLNT-1487).
let key;
let columns;
const rows = [];
try {
  const raw = readFileSync(identity, "utf8").match(/^SEALANT_CREDENTIALS_KEY=(.*)$/m)?.[1] ?? "";
  key = Buffer.from(raw.trim().replace(/^['"]|['"]$/g, ""), "base64");
  const file = await open(dump);
  try {
    for await (const line of file.readLines()) {
      if (columns === undefined) {
        if (line.startsWith("COPY public.connected_accounts "))
          columns = line.slice(line.indexOf("(") + 1, line.indexOf(")")).split(", ");
      } else if (line === "\\.") break;
      else rows.push(line);
    }
  } finally {
    await file.close();
  }
} catch (error) {
  console.error(`logins.mjs: ${error.message}`);
  process.exit(2);
}
if (columns === undefined || key.length !== 32) {
  console.error("logins.mjs: no connected_accounts in the dump, or no credentials key");
  process.exit(2);
}

const unseal = (sealed) => {
  const [, , iv, tag, body] = sealed.split(".");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(
    Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString(),
  );
};
const claims = (jwt) => {
  try {
    return JSON.parse(Buffer.from(String(jwt).split(".")[1], "base64url").toString());
  } catch {
    return {};
  }
};
const at = (ms) =>
  Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16) + "Z" : "unknown";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// The date of the first daily run (02:00 UTC) that starts less than 30 hours before `expires`.
const refreshRun = (expires) => {
  const earliest = expires - 30 * HOUR;
  const day = new Date(earliest);
  let run = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 2);
  if (run <= earliest) run += DAY;
  return new Date(run).toISOString().slice(0, 10);
};
const hours = (ms) =>
  Number.isFinite(ms) ? `${Math.round((ms - Date.now()) / 360_000) / 10} h` : "?";

for (const line of rows) {
  const row = Object.fromEntries(line.split("\t").map((value, n) => [columns[n], value]));
  if (row.archived_at !== "\\N" || !["auth-json", "credentials-json"].includes(row.kind)) continue;
  let expires = Number.NaN;
  let refreshed = Number.NaN;
  try {
    const payload = unseal(row.encrypted_payload);
    if (row.kind === "auth-json") {
      const auth = JSON.parse(payload.authJson);
      expires = (claims(auth.tokens?.access_token).exp ?? Number.NaN) * 1000;
      refreshed = Date.parse(auth.last_refresh);
    } else {
      const grant = JSON.parse(payload.credentialsJson).claudeAiOauth ?? {};
      expires = Number(grant.expiresAt);
      refreshed = Date.parse(`${row.last_synced_at.replace(" ", "T").replace(/\+00$/, "")}Z`);
    }
  } catch {
    // An unreadable payload prints as unknown times.
  }
  const claim = row.refresh_claimed_until;
  const held =
    claim !== "\\N" &&
    Date.parse(claim.replace(" ", "T").replace(/\+00$/, "Z")) > Date.parse("2900-01-01");
  const refresh =
    row.kind === "auth-json" && Number.isFinite(expires)
      ? ` · refresh on the run of ${refreshRun(expires)} (sealant's window opens ${at(expires - DAY)})`
      : "";
  console.log(
    `login ${row.provider} ${row.kind} · ${row.status} · access expires ${at(expires)} (in ${hours(expires)}) · refreshed ${at(refreshed)}${refresh} · ${held ? "held" : "free"}`,
  );
}
