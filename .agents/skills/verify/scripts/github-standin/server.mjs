// A stand-in for github.com on a throwaway stack: git over HTTP, and what `gh pr` answers.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const ROOT = "/tmp/standin-repos";
const pulls = new Map();
let next = 40;
const flag = (argv, name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const url = (slug, n) => `https://github.com/${slug}/pull/${n}`;
const wire = (slug, p) => ({
  ...p,
  url: url(slug, p.number),
  isCrossRepository: false,
  headRepositoryOwner: null,
  headRefOid: "",
});
const gh = (argv, body) => {
  if (argv[0] === "auth") return [0, ""];
  if (argv.includes("--help")) return [0, "--attach"];
  const [, verb, ref = ""] = argv;
  const slug = flag(argv, "repo") ?? "";
  const held = pulls.get(slug) ?? [];
  pulls.set(slug, held);
  const one = held.find((p) => ref === String(p.number) || ref === url(slug, p.number));
  if (verb === "list") {
    const head = flag(argv, "head");
    const open = flag(argv, "state") === "open";
    return [
      0,
      JSON.stringify(
        held
          .filter(
            (p) => (head === undefined || p.headRefName === head) && (!open || p.state === "OPEN"),
          )
          .map((p) => wire(slug, p)),
      ),
    ];
  }
  if (verb === "create") {
    next += 1;
    held.push({
      number: next,
      state: "OPEN",
      title: flag(argv, "title"),
      body,
      headRefName: flag(argv, "head"),
      base: flag(argv, "base"),
      createdAt: new Date().toISOString(),
      mergeable: "MERGEABLE",
    });
    return [0, url(slug, next)];
  }
  if (one === undefined) return [1, "no pull requests found"];
  if (verb === "edit") {
    one.body = body;
    one.title = flag(argv, "title") ?? one.title;
    return [0, url(slug, one.number)];
  }
  return [0, JSON.stringify(wire(slug, one))];
};
const read = async (req) => {
  const c = [];
  for await (const x of req) c.push(x);
  return Buffer.concat(c);
};
http
  .createServer(async (req, res) => {
    const at = new URL(req.url, "http://x");
    if (at.pathname === "/gh") {
      const { argv, body } = JSON.parse((await read(req)).toString());
      const args = argv
        .split("\n")
        .filter(Boolean)
        .map((a) => Buffer.from(a, "base64").toString());
      const [code, out] = gh(args, Buffer.from(body, "base64").toString());
      console.log("gh", args.slice(0, 3).join(" "), flag(args, "repo") ?? "", code);
      res.writeHead(code === 0 ? 200 : 422).end(out);
      return;
    }
    if (at.pathname === "/pulls")
      return void res.end(JSON.stringify(Object.fromEntries(pulls), null, 1));
    if (at.pathname === "/set") {
      const p = [...pulls.values()]
        .flat()
        .find((each) => each.number === Number(at.searchParams.get("number")));
      if (at.searchParams.get("state")) p.state = at.searchParams.get("state");
      if (at.searchParams.get("mergeable")) p.mergeable = at.searchParams.get("mergeable");
      if (at.searchParams.get("above")) p.body = `${at.searchParams.get("above")}\n\n${p.body}`;
      return void res.end("ok");
    }
    if (at.pathname === "/move") {
      // someone pushes a commit to a branch
      const dir = path.join(ROOT, `${at.searchParams.get("repo")}.git`);
      const g = (...a) =>
        execFileSync("git", [
          "-C",
          dir,
          "-c",
          "user.name=Bob",
          "-c",
          "user.email=bob@example.com",
          ...a,
        ])
          .toString()
          .trim();
      const branch = at.searchParams.get("branch");
      let from;
      try {
        from = g("rev-parse", `refs/heads/${branch}`);
      } catch {
        from = g("rev-parse", "HEAD");
      }
      const c = g("commit-tree", `${from}^{tree}`, "-p", from, "-m", "Bob's own commit");
      g("update-ref", `refs/heads/${branch}`, c);
      return void res.end(c);
    }
    if (at.pathname === "/unmove") {
      const dir = path.join(ROOT, `${at.searchParams.get("repo")}.git`);
      execFileSync("git", [
        "-C",
        dir,
        "update-ref",
        "-d",
        `refs/heads/${at.searchParams.get("branch")}`,
      ]);
      return void res.end("ok");
    }
    const cgi = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: ROOT,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: at.pathname.replace(/^((?:\/[^/]+){2}?)(?<!\.git)(\/(?:info|git-))/, "$1.git$2"),
        QUERY_STRING: at.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
        REMOTE_USER: "dev",
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(cgi.stdin);
    const out = [];
    cgi.stdout.on("data", (d) => out.push(d));
    cgi.stderr.on("data", (d) => console.error(String(d)));
    cgi.on("close", () => {
      const all = Buffer.concat(out);
      const cut = all.indexOf("\r\n\r\n");
      const headers = all.subarray(0, cut).toString().split("\r\n");
      let status = 200;
      for (const h of headers) {
        const [k, ...v] = h.split(": ");
        if (k === "Status") status = Number.parseInt(v.join(": "), 10);
        else if (k) res.setHeader(k, v.join(": "));
      }
      res.writeHead(status).end(all.subarray(cut + 4));
    });
  })
  .listen(8099, "0.0.0.0", () => console.log("stand-in up"));
fs.mkdirSync(ROOT, { recursive: true });
for (const [slug, branch] of [
  ["northwind/checkout-api", "main"],
  ["northwind/checkout-web", "main"],
  ["northwind/checkout-sdk", "master"],
]) {
  const dir = path.join(ROOT, `${slug}.git`);
  if (fs.existsSync(dir)) continue;
  const work = fs.mkdtempSync("/tmp/standin-");
  const g = (...a) =>
    execFileSync("git", [
      "-C",
      work,
      "-c",
      "user.name=Ada",
      "-c",
      "user.email=ada@example.com",
      ...a,
    ]);
  g("init", "-q", "-b", branch);
  fs.mkdirSync(`${work}/src`);
  fs.writeFileSync(`${work}/README.md`, `# ${slug}\n`);
  fs.writeFileSync(`${work}/src/summary.ts`, "export const total = (cents: number) => cents;\n");
  g("add", "-A");
  g("commit", "-qm", "Start");
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", work, dir]);
  execFileSync("git", ["-C", dir, "config", "http.receivepack", "true"]);
}
