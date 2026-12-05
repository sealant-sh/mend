import { spawn } from "node:child_process";
import * as http from "node:http";

/**
 * A git server over plain smart HTTP, `git http-backend` behind it, serving every repository
 * under `root`. It refuses a request with GitHub's 401 while the matching counter is above zero:
 * `refuse.posts` refuses the request that fetches after the ref listing was answered, which is
 * GitHub's refusal of SLNT-1512 (git prints the username line, then `expected flush after ref
 * listing`); `refuse.gets` refuses the ref listing itself, as GitHub does for a private or
 * missing repository. `requests` holds each request as `<method> <status>`, in order. A backend
 * that could not answer (it would not run, exited non-zero or printed no CGI header) answers 500,
 * recorded as `<method> 500 <why>`, so the git reading it fails and the test says why.
 */
export const serveGitOverHttp = async (
  root: string,
): Promise<{
  readonly url: (repository: string) => string;
  readonly refuse: { posts: number; gets: number };
  readonly requests: Array<string>;
  readonly close: () => Promise<void>;
}> => {
  const refuse = { posts: 0, gets: 0 };
  const requests: Array<string> = [];
  const server = http.createServer((request, response) => {
    const body: Array<Buffer> = [];
    // A client that goes away mid-request (a clone killed by its test) leaves nothing to answer.
    request.on("error", () => undefined);
    request.on("data", (chunk: Buffer) => body.push(chunk));
    request.on("end", () => {
      const method = request.method ?? "GET";
      const counter = method === "POST" ? "posts" : "gets";
      if (refuse[counter] > 0) {
        refuse[counter] -= 1;
        requests.push(`${method} 401`);
        response.writeHead(401, { "WWW-Authenticate": 'Basic realm="GitHub"' });
        response.end();
        return;
      }
      const url = new URL(request.url ?? "/", "http://fixture");
      const backend = spawn("git", ["http-backend"], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: "1",
          PATH_INFO: url.pathname,
          QUERY_STRING: url.search.slice(1),
          REQUEST_METHOD: method,
          CONTENT_TYPE: request.headers["content-type"] ?? "",
          GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        },
      });
      let answered = false;
      /** A backend that could not answer: a 500 with its words, which fails the git reading it. */
      const fail = (why: string) => {
        if (answered) return;
        answered = true;
        requests.push(`${method} 500 ${why}`);
        response.writeHead(500, { "Content-Type": "text/plain" });
        response.end(`git http-backend: ${why}\n`);
      };
      // git or the client gone: no backend outlives its request, or the test.
      response.on("close", () => {
        if (backend.exitCode === null && backend.signalCode === null) backend.kill();
      });
      backend.on("error", (error) => fail(`could not run: ${error.message}`));
      const output: Array<Buffer> = [];
      const errors: Array<Buffer> = [];
      backend.stdout.on("data", (chunk: Buffer) => output.push(chunk));
      backend.stderr.on("data", (chunk: Buffer) => errors.push(chunk));
      // http-backend reads no body for the ref listing and may have answered and exited before
      // this write: its EPIPE is not a failure. How the backend exited decides the answer.
      backend.stdin.on("error", () => undefined);
      backend.stdin.end(Buffer.concat(body));
      backend.on("close", (code, signal) => {
        if (answered) return;
        const all = Buffer.concat(output);
        const split = all.indexOf("\r\n\r\n");
        const said = Buffer.concat(errors).toString("utf8").trim();
        if (code !== 0 || split === -1) {
          fail(
            `${code === 0 ? "answered no CGI header" : `exited ${code ?? signal}`}${said === "" ? "" : `: ${said}`}`,
          );
          return;
        }
        answered = true;
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of all.subarray(0, split).toString("utf8").split("\r\n")) {
          const colon = line.indexOf(":");
          const name = line.slice(0, colon).trim().toLowerCase();
          const value = line.slice(colon + 1).trim();
          if (name === "status") status = Number.parseInt(value, 10);
          else if (name !== "") headers[name] = value;
        }
        requests.push(`${method} ${status}`);
        response.writeHead(status, headers);
        response.end(all.subarray(split + 4));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: (repository) => `http://127.0.0.1:${address.port}/${repository}`,
    refuse,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

/**
 * What a git client needs to meet that server as Mend's does on a packaged server: no prompt, and
 * nothing of the machine running the test (a desktop's askpass program, a credential helper in
 * the global config) answering the 401 in its place.
 */
export const NO_CREDENTIAL_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
