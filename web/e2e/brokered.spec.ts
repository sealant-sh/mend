import type { Page } from "@playwright/test";

import { signInAs } from "./api.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";
import type { Person, Server } from "./rig.ts";

/**
 * A secret kept from the agent (Brokered), set from the project's page against a real server that
 * keeps secrets: what the agent gets chosen in words, where the value goes, the stand-in shown once
 * it's saved, and where it goes changed without the value while that only narrows it.
 */

test.use({ keepsLogins: true });

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
};

const project = async (server: Server, ada: Person) => {
  const op = await signInAs(server, ada);
  const id = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
  return { op, id };
};

/** Each change the page sends, as sent. */
const sent = async (page: Page, id: string): Promise<unknown[]> => {
  const out: unknown[] = [];
  await page.route(
    (url) => url.pathname === `/projects/${id}/env`,
    (r) => {
      if (r.request().method() === "POST") out.push(r.request().postDataJSON());
      return r.fallback();
    },
  );
  return out;
};

/** Adds secret `name` kept from the agent, to `hosts`, from the page. */
const addStandIn = async (page: Page, name: string, hosts: string) => {
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await env.getByRole("button", { name: "Add a secret" }).click();
  const form = page.getByRole("form", { name: "Add a secret" });
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Value", { exact: true }).fill("sk_test_madeup_0123456789");
  await form.getByRole("radio", { name: /^A stand-in, never the value/ }).check();
  await form.getByLabel("Hosts", { exact: true }).fill(hosts);
  await form.getByRole("button", { name: "Save the secret" }).click();
  await expect(env.getByRole("list", { name: "Secrets" })).toContainText(name);
};

test("a secret kept from the agent: chosen in words, its value's limits said as typed, the example following the header, and the stand-in shown once saved", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  const posts = await sent(page, id);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await env.getByRole("button", { name: "Add a secret" }).click();
  const form = page.getByRole("form", { name: "Add a secret" });
  await form.getByLabel("Name", { exact: true }).fill("STRIPE_API_KEY");
  // The value itself is where it starts; a name like an API key's says what a stand-in does.
  await expect(form.getByRole("radio", { name: /^The value itself/ })).toBeChecked();
  await expect(form).toContainText("This looks like an API key. A stand-in keeps it from the agent.");
  await form.getByRole("radio", { name: /^A stand-in, never the value/ }).check();
  await expect(form).not.toContainText("This looks like an API key.");
  // A value the proxy would refuse is said as it is typed.
  await form.getByLabel("Value", { exact: true }).fill("short");
  await expect(form).toContainText("A value kept from the agent is at least 8 bytes.");
  // Pasted with its line break, as a terminal copies a key: taken off, never said to be a second line.
  await form.getByLabel("Value", { exact: true }).fill("sk_test_madeup_0123456789\n");
  await expect(form).not.toContainText("at least 8 bytes");
  await expect(form).not.toContainText("is one line");
  // The example follows the header: Bearer only in Authorization.
  await expect(form).toContainText("Authorization: Bearer $STRIPE_API_KEY");
  await form.getByLabel("Header", { exact: true }).fill("X-Api-Key");
  await expect(form).toContainText("X-Api-Key: $STRIPE_API_KEY");
  await form.getByLabel("Header", { exact: true }).fill("Authorization");
  // A web address pasted whole gives its host, said; its path is never a limit by itself.
  await form.getByLabel("Hosts", { exact: true }).fill("https://api.stripe.com/v1/charges");
  await expect(form).toContainText("Taken as api.stripe.com.");
  await expect(form).toContainText("As mend_sec_… (made when it's saved), in the Authorization header to api.stripe.com, on port 443, for any method and any path.");
  await expectAccessible(page);
  await form.getByRole("button", { name: "Save the secret" }).click();
  await expect(env.getByRole("status")).toHaveText("STRIPE_API_KEY is saved, kept from the agent. A running agent gets the stand-in from its next message; your app sends it in the Authorization header.");
  expect(posts.at(-1)).toEqual({ changes: [{ name: "STRIPE_API_KEY", lane: "secret", value: "sk_test_madeup_0123456789", delivery: "brokered", header: "authorization", hosts: ["api.stripe.com"] }], revision: 0 });
  // The stand-in itself, to copy: worth nothing anywhere else.
  const standIn = (await env.getByRole("list", { name: "Secrets" }).textContent())?.match(/mend_sec_[a-z0-9]{24}/)?.[0] ?? "";
  expect(standIn).not.toBe("");
  // The variable is what the app sends; the stand-in itself only for a tool that can't read one.
  await expect(env).toContainText("Send it as Authorization: Bearer $STRIPE_API_KEY: your app reads the stand-in from $STRIPE_API_KEY.");
  await expect(env).toContainText("It stops working if the secret is removed and made again.");
  await expect(env.getByRole("button", { name: "Copy the stand-in" })).toBeVisible();
  expect(await page.content()).not.toContain("sk_test_madeup_0123456789");
});

test("a value given as the value itself keeps its own last line break, as a PEM file's must", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  const posts = await sent(page, id);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await env.getByRole("button", { name: "Add a secret" }).click();
  const form = page.getByRole("form", { name: "Add a secret" });
  await form.getByLabel("Name", { exact: true }).fill("SIGNING_PEM");
  await form.getByLabel("Value", { exact: true }).fill("-----BEGIN PRIVATE KEY-----\nMIIBmadeup\n-----END PRIVATE KEY-----\n");
  await form.getByRole("button", { name: "Save the secret" }).click();
  await expect(env.getByRole("list", { name: "Secrets" })).toContainText("SIGNING_PEM");
  expect(posts.at(-1)).toEqual({ changes: [{ name: "SIGNING_PEM", lane: "secret", value: "-----BEGIN PRIVATE KEY-----\nMIIBmadeup\n-----END PRIVATE KEY-----\n" }], revision: 0 });
});

test("where a secret goes narrows with no value, and widening asks for it again, saying why", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  const posts = await sent(page, id);
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  const env = page.getByRole("region", { name: "Variables and secrets" });
  await addStandIn(page, "STRIPE_SECRET_KEY", "api.stripe.com, files.stripe.com");
  const secrets = env.getByRole("list", { name: "Secrets" });
  await expect(secrets).toContainText("api.stripe.com, files.stripe.com");
  // Narrowing: a host taken away, no value asked, the value kept.
  await secrets.getByRole("button", { name: "Where it goes, STRIPE_SECRET_KEY…" }).click();
  const form = page.getByRole("form", { name: "Where STRIPE_SECRET_KEY goes" });
  await expect(form.getByLabel("Hosts", { exact: true })).toBeFocused();
  await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com");
  await expect(form).toContainText("It only narrows where the value goes, so the value is kept.");
  await expect(form.getByLabel("Its value, given again")).toHaveCount(0);
  await expectAccessible(page);
  await form.getByRole("button", { name: "Save where it goes" }).click();
  await expect(env.getByRole("status")).toHaveText("Where STRIPE_SECRET_KEY goes is changed, its value kept. It reaches running workspaces at once.");
  expect(posts.at(-1)).toEqual({ changes: [{ name: "STRIPE_SECRET_KEY", lane: "secret", delivery: "brokered", header: "authorization", hosts: ["api.stripe.com"], keep: true }], revision: 1 });
  await expect(secrets).not.toContainText("files.stripe.com");
  // Widening: another host needs the value given again, and says why.
  await secrets.getByRole("button", { name: "Where it goes, STRIPE_SECRET_KEY…" }).click();
  await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com, files.example.com");
  await expect(form).toContainText("This sends the value somewhere it doesn't go now (it would go to another host, files.example.com): give it again.");
  await form.getByRole("button", { name: "Save where it goes" }).click();
  await expect(form.getByLabel("Its value, given again")).toBeFocused();
  await form.getByLabel("Its value, given again").fill("sk_test_madeup_9876543210");
  await form.getByRole("button", { name: "Save where it goes" }).click();
  await expect(env.getByRole("status")).toHaveText("Where STRIPE_SECRET_KEY goes is changed. It reaches running workspaces at once.");
  expect(posts.at(-1)).toEqual({ changes: [{ name: "STRIPE_SECRET_KEY", lane: "secret", delivery: "brokered", header: "authorization", hosts: ["api.stripe.com", "files.example.com"], value: "sk_test_madeup_9876543210" }], revision: 2 });
  await expect(secrets).toContainText("files.example.com");
});

test("a host a Restricted policy doesn't list: an owner is offered the policy's change, where it's allowed", async ({ page, server, ada }) => {
  const { id } = await project(server, ada);
  await page.route(
    (url) => url.pathname === `/projects/${id}/network`,
    (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ project: id, mode: "restricted", hosts: [{ host: "pypi.org" }], revision: 3 }) }) : r.fallback()),
  );
  await signIn(page, server, ada);
  await page.goto(`${server.url}/p/${id}`);
  await page.getByRole("button", { name: "Add a secret" }).click();
  const form = page.getByRole("form", { name: "Add a secret" });
  await form.getByRole("radio", { name: /^A stand-in, never the value/ }).check();
  await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com");
  await expect(form).toContainText("api.stripe.com isn't in the project's network policy, so the value would go nowhere there.");
  await form.getByRole("button", { name: "Allow it under Network…" }).click();
  await expect(page.getByRole("form", { name: "Change the network policy" })).toBeVisible();
});
