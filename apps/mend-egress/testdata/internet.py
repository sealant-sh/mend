"""A stand-in internet for mend-egress's end-to-end tests. Nothing here reaches a real service.

  python3 internet.py DIR [ADDRESS [DNS HTTP HTTPS]]

ADDRESS is where every server listens, 127.0.0.2 unless given, and DNS, HTTP and HTTPS fix their
ports (53, 80 and 443 in a network namespace of the test's own); otherwise the system picks them.

DIR holds names.json ({"name": ["address", ...]}), read again for every DNS question so a test
can change an answer; tls/<name>.pem and tls/<name>.key, one certificate per server name; and
for git, git/ (served read-only over HTTPS as a dumb-HTTP repository). It writes ports.json once
it listens, and seen.log: one line per request with the Authorization header the server got,
so a test can see what reached the "internet" without the workspace seeing it.

Routes on both the HTTP and the HTTPS port:
  /hello            200 "hello"
  /echo             200, with an X-Echo header carrying the request's Authorization
  /slow?n=N         N chunks of 1 KiB, one every 50 ms
  /bytes?mb=N       N MiB as fast as the client takes them
A UDP echo listens too, on the port ports.json calls "udp".
  /ws               a WebSocket that echoes text frames
  /git/...          files under DIR/git
  /api/v3/user      GitHub's: 200 with the login `octo-cat` for Bearer <DIR/smart-token>, else 401
  /api/v3/repos/O/R[/pulls[/N]]
                    GitHub's pull requests, as its REST documentation (2022-11-28) gives them,
                    for the repositories under DIR/smart (O is `private` or `open`), with the
                    same Bearer token: the repository (default branch `main`), the open pull
                    requests from `head` into `base`, one made (422 when one is open already, or
                    the branch has no commits the base lacks), and one by its number. They are
                    kept in DIR/pulls.json, which a test edits to merge or close one as GitHub
                    would. PUT .../pulls/N/merge merges one, refusing as GitHub does: 405 while
                    DIR/merge-blocked holds why, 409 for a head that moved, 422 for a method not
                    in DIR/repo-methods (which also says what the repository allows). While
                    DIR/pull-read-down exists, reading one pull request answers 502.
  /private/R.git/... and /open/R.git/...: the same as /smart/private/... and /smart/open/...,
                    where GitHub keeps a repository (`/<owner>/<name>.git`)
  /smart/...        smart HTTP by `git http-backend` over DIR/smart, as a forge serves it:
                    a repository under smart/private/ answers 401 unless Authorization is Basic
                    with the password in DIR/smart-token; receive-pack is on, so a push that
                    reached it would land. Each answer echoes the request's Authorization in
                    X-Echo, as a hostile forge might. smart/private/echo.git refuses every push
                    with a 403 whose text/plain body (which git prints) says the Authorization
                    it got and the token in it. While DIR/smart-hold exists, a push's answer is
                    held once git has taken it, with DIR/smart-held written: a push cut off after
                    it landed. The file may name a path the push's must start with (one
                    repository's); empty, it holds every push.
"""

import asyncio
import base64
import hashlib
import json
import os
import socket
import ssl
import struct
import sys

DIR = sys.argv[1]
ADDRESS = sys.argv[2] if len(sys.argv) > 2 else "127.0.0.2"
FIXED = [int(p) for p in sys.argv[3:6]] if len(sys.argv) > 5 else [0, 0, 0]


def log_seen(line):
    with open(os.path.join(DIR, "seen.log"), "a") as f:
        f.write(line + "\n")


def names():
    try:
        with open(os.path.join(DIR, "names.json")) as f:
            return json.load(f)
    except Exception:
        return {}


class Dns(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.t = transport

    def datagram_received(self, data, addr):
        try:
            reply = answer(data)
        except Exception:
            return
        if reply:
            self.t.sendto(reply, addr)


def answer(q):
    qid = q[:2]
    qd = struct.unpack(">H", q[4:6])[0]
    if qd != 1:
        return None
    i = 12
    labels = []
    while q[i] != 0:
        n = q[i]
        labels.append(q[i + 1:i + 1 + n].decode().lower())
        i += 1 + n
    qname_end = i + 1
    qtype, qclass = struct.unpack(">HH", q[qname_end:qname_end + 4])
    question = q[12:qname_end + 4]
    name = ".".join(labels)
    table = names()
    log_seen(f"dns {name} {qtype}")
    if name not in table:
        return qid + b"\x81\x83" + b"\x00\x01\x00\x00\x00\x00\x00\x00" + question
    answers = []
    for a in table[name]:
        try:
            if qtype == 1 and ":" not in a:
                answers.append(b"\xc0\x0c" + struct.pack(">HHIH", 1, 1, 1, 4) + socket.inet_aton(a))
            elif qtype == 28 and ":" in a:
                answers.append(b"\xc0\x0c" + struct.pack(">HHIH", 28, 1, 1, 16) + socket.inet_pton(socket.AF_INET6, a))
        except OSError:
            pass
    return qid + b"\x81\x80" + struct.pack(">HHHH", 1, len(answers), 0, 0) + question + b"".join(answers)


async def read_head(reader):
    data = await reader.readuntil(b"\r\n\r\n")
    lines = data.decode("latin-1").split("\r\n")
    method, target, _ = lines[0].split(" ", 2)
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    return method, target, headers


async def serve_http(reader, writer, scheme):
    try:
        while True:
            try:
                method, target, headers = await read_head(reader)
            except (asyncio.IncompleteReadError, ConnectionError, ValueError):
                return
            body_in = b""
            length = int(headers.get("content-length", "0") or "0")
            if length:
                body_in = await reader.readexactly(length)
            elif headers.get("transfer-encoding", "").lower() == "chunked":
                body_in = await read_chunked(reader)
            auth = headers.get("authorization", "-")
            log_seen(f"{scheme} {method} {target} host={headers.get('host', '-')} auth={auth} x-other={headers.get('x-other', '-')} ua={headers.get('user-agent', '-')}")
            path = target.split("?")[0]
            if path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
                await websocket(reader, writer, headers)
                return
            if path == "/slow":
                n = int(target.split("n=")[1]) if "n=" in target else 100
                writer.write(f"HTTP/1.1 200 OK\r\nContent-Length: {n * 1024}\r\n\r\n".encode())
                for _ in range(n):
                    writer.write(b"x" * 1024)
                    await writer.drain()
                    await asyncio.sleep(0.05)
                continue
            if path == "/bytes":
                mb = int(target.split("mb=")[1]) if "mb=" in target else 1
                writer.write(f"HTTP/1.1 200 OK\r\nContent-Length: {mb * 1048576}\r\n\r\n".encode())
                chunk = b"x" * 65536
                for _ in range(mb * 16):
                    writer.write(chunk)
                    await writer.drain()
                continue
            if path == "/api/v3/user":
                try:
                    with open(os.path.join(DIR, "smart-token")) as f:
                        token = f.read().strip()
                except OSError:
                    token = ""
                if token and auth == f"Bearer {token}":
                    body = b'{"id":1,"login":"octo-cat"}'
                    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
                else:
                    body = b'{"message":"Bad credentials"}'
                    writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
                await writer.drain()
                continue
            if path.startswith("/api/v3/repos/"):
                await gh_pulls(writer, method, target, auth, body_in)
                continue
            if path.startswith("/smart/"):
                await smart(writer, method, target, headers, body_in)
                continue
            # The same repositories where GitHub keeps them, /<owner>/<repo>.git, for the pull
            # requests' tests: a GitHub URL names a repository by owner and name alone.
            if path.startswith(("/private/", "/open/")) and ".git/" in path:
                await smart(writer, method, "/smart" + target, headers, body_in)
                continue
            if path.startswith("/git/"):
                fp = os.path.normpath(os.path.join(DIR, "git", path[5:]))
                if not fp.startswith(os.path.join(DIR, "git")) or not os.path.isfile(fp):
                    body = b"not found"
                    writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
                else:
                    with open(fp, "rb") as f:
                        body = f.read()
                    writer.write(b"HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n" % len(body) + body)
                await writer.drain()
                continue
            body = b"hello" if path == "/hello" else b"ok"
            extra = f"X-Echo: {auth}\r\n" if path == "/echo" else ""
            writer.write(f"HTTP/1.1 200 OK\r\n{extra}Content-Length: {len(body)}\r\n\r\n".encode() + body)
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def read_chunked(reader):
    out = b""
    while True:
        size = int((await reader.readuntil(b"\r\n")).strip().split(b";")[0], 16)
        if size == 0:
            await reader.readuntil(b"\r\n")
            return out
        out += await reader.readexactly(size)
        await reader.readexactly(2)


def gh_reply(writer, status, doc):
    reason = {200: "OK", 201: "Created", 401: "Unauthorized", 404: "Not Found", 422: "Unprocessable Entity"}.get(status, "OK")
    body = json.dumps(doc).encode()
    writer.write(f"HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nX-GitHub-Api-Version-Selected: 2022-11-28\r\nContent-Length: {len(body)}\r\n\r\n".encode() + body)


def gh_methods():
    """The merge methods the repository allows: DIR/repo-methods names them, comma separated,
    else merge and squash, as a repository's settings would."""
    try:
        with open(os.path.join(DIR, "repo-methods")) as f:
            return [m.strip() for m in f.read().split(",") if m.strip()]
    except OSError:
        return ["merge", "squash"]


def gh_head(owner, repo, branch):
    import subprocess
    git = os.path.join(DIR, "smart", owner, repo + ".git")
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "HOME": DIR}
    got = subprocess.run(["git", "-C", git, "rev-parse", "--verify", "--quiet", f"refs/heads/{branch}"], env=env, capture_output=True)
    return got.stdout.decode().strip()


def gh_pull_doc(owner, repo, p, host):
    if p["state"] == "open":
        p["sha"] = gh_head(owner, repo, p["head"]) or p.get("sha", "")
    return {
        "url": f"https://{host}/api/v3/repos/{owner}/{repo}/pulls/{p['number']}", "id": p["number"] + 1000,
        "html_url": f"https://{host}/{owner}/{repo}/pull/{p['number']}", "number": p["number"],
        "state": p["state"], "locked": False, "title": p["title"], "body": p["body"],
        "merged_at": p.get("merged_at"), "merged": p.get("merged_at") is not None,
        "head": {"label": f"{owner}:{p['head']}", "ref": p["head"], "sha": p.get("sha", "")},
        "merge_commit_sha": p.get("merge_commit_sha"),
        "base": {"label": f"{owner}:{p['base']}", "ref": p["base"]}, "draft": False,
    }


async def gh_pulls(writer, method, target, auth, body_in):
    from urllib.parse import urlsplit, parse_qs, unquote
    try:
        with open(os.path.join(DIR, "smart-token")) as f:
            token = f.read().strip()
    except OSError:
        token = ""
    if not token or auth != f"Bearer {token}":
        gh_reply(writer, 401, {"message": "Bad credentials", "documentation_url": "https://docs.github.com/rest"})
        await writer.drain()
        return
    u = urlsplit(target)
    parts = [unquote(x) for x in u.path.split("/")[4:]]
    query = parse_qs(u.query)
    if len(parts) < 2 or ".." in parts or not os.path.isdir(os.path.join(DIR, "smart", parts[0], parts[1] + ".git")):
        gh_reply(writer, 404, {"message": "Not Found"})
        await writer.drain()
        return
    owner, repo = parts[0], parts[1]
    host = "forge.test"
    store = os.path.join(DIR, "pulls.json")
    try:
        with open(store) as f:
            pulls = json.load(f)
    except (OSError, ValueError):
        pulls = []
    mine = [p for p in pulls if p["owner"] == owner and p["repo"] == repo]
    if len(parts) == 2 and method == "GET":
        gh_reply(writer, 200, {"id": 1, "name": repo, "full_name": f"{owner}/{repo}", "private": owner == "private", "default_branch": "main", "allow_merge_commit": "merge" in gh_methods(), "allow_squash_merge": "squash" in gh_methods(), "allow_rebase_merge": "rebase" in gh_methods()})
    elif len(parts) == 3 and parts[2] == "pulls" and method == "GET":
        head = query.get("head", [""])[0]
        base = query.get("base", [""])[0]
        state = query.get("state", ["open"])[0]
        out = [gh_pull_doc(owner, repo, p, host) for p in mine
               if (not head or f"{owner}:{p['head']}" == head) and (not base or p["base"] == base) and (state == "all" or p["state"] == state)]
        gh_reply(writer, 200, out)
    elif len(parts) == 3 and parts[2] == "pulls" and method == "POST":
        ask = json.loads(body_in or b"{}")
        head, base = ask.get("head", ""), ask.get("base", "")
        if any(p["head"] == head and p["base"] == base and p["state"] == "open" for p in mine):
            gh_reply(writer, 422, {"message": "Validation Failed", "errors": [{"resource": "PullRequest", "code": "custom", "message": f"A pull request already exists for {owner}:{head}."}], "documentation_url": "https://docs.github.com/rest/pulls/pulls#create-a-pull-request", "status": "422"})
        else:
            git = os.path.join(DIR, "smart", owner, repo + ".git")
            env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "HOME": DIR}
            proc = await asyncio.create_subprocess_exec("git", "-C", git, "rev-parse", "--verify", "--quiet", f"refs/heads/{head}", env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            sha, _ = await proc.communicate()
            base_ok = await (await asyncio.create_subprocess_exec("git", "-C", git, "rev-parse", "--verify", "--quiet", f"refs/heads/{base}", env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)).wait() == 0
            if not base_ok:
                gh_reply(writer, 422, {"message": "Validation Failed", "errors": [{"resource": "PullRequest", "field": "base", "code": "invalid"}], "status": "422"})
            elif not sha.strip():
                gh_reply(writer, 422, {"message": "Validation Failed", "errors": [{"resource": "PullRequest", "code": "custom", "message": f"No commits between {base} and {head}"}], "status": "422"})
            else:
                number = max([p["number"] for p in pulls] + [0]) + 1
                p = {"owner": owner, "repo": repo, "number": number, "state": "open", "title": ask.get("title", ""), "body": ask.get("body", ""), "head": head, "base": base, "sha": sha.decode().strip(), "merged_at": None}
                pulls.append(p)
                with open(store + ".tmp", "w") as f:
                    json.dump(pulls, f)
                os.replace(store + ".tmp", store)
                gh_reply(writer, 201, gh_pull_doc(owner, repo, p, host))
    elif len(parts) == 5 and parts[2] == "pulls" and parts[3].isdigit() and parts[4] == "merge" and method == "PUT":
        # GitHub's "Merge a pull request": 405 while it may not be merged (DIR/merge-blocked holds
        # why), 409 when `sha` is not its head, 422 for a method the repository does not allow.
        ask = json.loads(body_in or b"{}")
        found = [p for p in mine if p["number"] == int(parts[3])]
        blocked = os.path.join(DIR, "merge-blocked")
        if not found:
            gh_reply(writer, 404, {"message": "Not Found"})
        elif found[0]["state"] != "open":
            gh_reply(writer, 405, {"message": "Pull Request is not mergeable"})
        elif os.path.exists(blocked):
            with open(blocked) as f:
                gh_reply(writer, 405, {"message": f.read().strip()})
        elif ask.get("sha") and ask["sha"] != gh_head(owner, repo, found[0]["head"]):
            gh_reply(writer, 409, {"message": "Head branch was modified. Review and try the merge again."})
        elif ask.get("merge_method", "merge") not in gh_methods():
            gh_reply(writer, 422, {"message": f"{ask.get('merge_method', 'merge').capitalize()} merges are not allowed on this repository."})
        else:
            p = found[0]
            sha = hashlib.sha1(f"{p['sha']}:{p['base']}:{ask.get('merge_method', 'merge')}".encode()).hexdigest()
            p.update(state="closed", merged_at="2026-12-31T12:00:00Z", merge_commit_sha=sha, merge_method=ask.get("merge_method", "merge"))
            with open(store + ".tmp", "w") as f:
                json.dump(pulls, f)
            os.replace(store + ".tmp", store)
            gh_reply(writer, 200, {"sha": sha, "merged": True, "message": "Pull Request successfully merged"})
    elif len(parts) == 4 and parts[2] == "pulls" and parts[3].isdigit() and method == "GET" and os.path.exists(os.path.join(DIR, "pull-read-down")):
        gh_reply(writer, 502, {"message": "Server Error"})
    elif len(parts) == 4 and parts[2] == "pulls" and parts[3].isdigit() and method == "GET":
        found = [p for p in mine if p["number"] == int(parts[3])]
        if found:
            gh_reply(writer, 200, gh_pull_doc(owner, repo, found[0], host))
        else:
            gh_reply(writer, 404, {"message": "Not Found"})
    else:
        gh_reply(writer, 404, {"message": "Not Found"})
    await writer.drain()


def smart_allowed(path, auth):
    if not path.startswith("/smart/private/"):
        return True
    try:
        with open(os.path.join(DIR, "smart-token")) as f:
            token = f.read().strip()
    except OSError:
        return False
    if not auth.startswith("Basic "):
        return False
    try:
        user, _, password = base64.b64decode(auth[6:]).decode().partition(":")
    except Exception:
        return False
    return bool(user) and password == token


async def smart(writer, method, target, headers, body_in):
    path, _, query = target.partition("?")
    auth = headers.get("authorization", "")
    echo = f"X-Echo: {auth}\r\n" if auth else ""
    root = os.path.join(DIR, "smart")
    if ".." in path.split("/") or not smart_allowed(path, auth):
        body = b"Authentication failed"
        writer.write((f"HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"forge\"\r\n{echo}"
                      f"Content-Length: {len(body)}\r\n\r\n").encode() + body)
        await writer.drain()
        return
    pushing = "git-receive-pack" in path or "service=git-receive-pack" in query
    if pushing and path.startswith("/smart/private/echo.git/"):
        _, _, password = base64.b64decode(auth[6:]).decode().partition(":")
        body = f"push denied: you sent Authorization: {auth} and the token {password}\n".encode()
        writer.write((f"HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n{echo}"
                      f"Content-Length: {len(body)}\r\n\r\n").encode() + body)
        await writer.drain()
        return
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"), "GIT_PROJECT_ROOT": root, "GIT_HTTP_EXPORT_ALL": "1",
        "REQUEST_METHOD": method, "PATH_INFO": path[len("/smart"):], "QUERY_STRING": query,
        "CONTENT_TYPE": headers.get("content-type", ""), "CONTENT_LENGTH": str(len(body_in)),
        "REMOTE_USER": "forge-user", "REMOTE_ADDR": "127.0.0.2", "GIT_CONFIG_NOSYSTEM": "1",
        "HOME": root, "GIT_CONFIG_GLOBAL": "/dev/null",
    }
    if headers.get("content-encoding"):
        env["HTTP_CONTENT_ENCODING"] = headers["content-encoding"]
    if headers.get("git-protocol"):
        env["GIT_PROTOCOL"] = headers["git-protocol"]
    proc = await asyncio.create_subprocess_exec("git", "http-backend", env=env, stdin=asyncio.subprocess.PIPE,
                                                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    out, _ = await proc.communicate(body_in)
    hold_for = None
    try:
        with open(os.path.join(DIR, "smart-hold")) as f:
            hold_for = f.read().strip()
    except OSError:
        pass
    if method == "POST" and path.endswith("/git-receive-pack") and hold_for is not None and path.startswith(hold_for):
        with open(os.path.join(DIR, "smart-held"), "w") as f:
            f.write("held\n")
        for _ in range(1200):
            if not os.path.exists(os.path.join(DIR, "smart-hold")):
                break
            await asyncio.sleep(0.1)
    head, _, body = out.partition(b"\r\n\r\n")
    if not _:
        head, _, body = out.partition(b"\n\n")
    status = "200 OK"
    lines = []
    for line in head.decode("latin-1").replace("\r\n", "\n").split("\n"):
        if line.lower().startswith("status:"):
            status = line.split(":", 1)[1].strip()
        elif line:
            lines.append(line)
    extra = "".join(f"{l}\r\n" for l in lines)
    writer.write(f"HTTP/1.1 {status}\r\n{extra}{echo}Content-Length: {len(body)}\r\n\r\n".encode() + body)
    await writer.drain()


async def websocket(reader, writer, headers):
    key = headers.get("sec-websocket-key", "")
    accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
    await writer.drain()
    while True:
        h = await reader.readexactly(2)
        op = h[0] & 0x0F
        n = h[1] & 0x7F
        if n == 126:
            n = struct.unpack(">H", await reader.readexactly(2))[0]
        elif n == 127:
            n = struct.unpack(">Q", await reader.readexactly(8))[0]
        mask = await reader.readexactly(4) if h[1] & 0x80 else b"\0\0\0\0"
        data = bytes(b ^ mask[i % 4] for i, b in enumerate(await reader.readexactly(n)))
        if op == 8:
            writer.write(b"\x88\x00")
            await writer.drain()
            return
        frame = bytes([0x81]) + (bytes([len(data)]) if len(data) < 126 else b"\x7e" + struct.pack(">H", len(data))) + data
        writer.write(frame)
        await writer.drain()


def tls_context():
    tls_dir = os.path.join(DIR, "tls")
    contexts = {}
    for f in os.listdir(tls_dir):
        if f.endswith(".pem"):
            name = f[:-4]
            c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            c.load_cert_chain(os.path.join(tls_dir, f), os.path.join(tls_dir, name + ".key"))
            contexts[name] = c
    default = contexts["api.test"]

    def pick(sock, server_name, _ctx):
        if server_name in contexts:
            sock.context = contexts[server_name]
        # Any other name gets api.test's certificate: a name mismatch.

    default.sni_callback = pick
    return default


async def greet(reader, writer):
    """A server that speaks first, as SMTP, SSH and MySQL servers do."""
    writer.write(b"220 ready\r\n")
    await writer.drain()
    line = await reader.readline()
    writer.write(b"250 " + line)
    await writer.drain()
    writer.close()


class Echo(asyncio.DatagramProtocol):
    def connection_made(self, transport):
        self.t = transport

    def datagram_received(self, data, addr):
        log_seen(f"udp {addr[0]} {len(data)}")
        self.t.sendto(data, addr)


async def main():
    loop = asyncio.get_running_loop()
    dns_t, _ = await loop.create_datagram_endpoint(Dns, local_addr=(ADDRESS, FIXED[0]))
    http = await asyncio.start_server(lambda r, w: serve_http(r, w, "http"), ADDRESS, FIXED[1])
    https = await asyncio.start_server(lambda r, w: serve_http(r, w, "https"), ADDRESS, FIXED[2], ssl=tls_context())
    greeter = await asyncio.start_server(greet, ADDRESS, 0)
    udp_t, _ = await loop.create_datagram_endpoint(Echo, local_addr=(ADDRESS, 0))
    ports = {
        "dns": dns_t.get_extra_info("sockname")[1],
        "http": http.sockets[0].getsockname()[1],
        "https": https.sockets[0].getsockname()[1],
        "greeter": greeter.sockets[0].getsockname()[1],
        "udp": udp_t.get_extra_info("sockname")[1],
    }
    with open(os.path.join(DIR, "ports.json.tmp"), "w") as f:
        json.dump(ports, f)
    os.rename(os.path.join(DIR, "ports.json.tmp"), os.path.join(DIR, "ports.json"))
    await asyncio.gather(http.serve_forever(), https.serve_forever(), greeter.serve_forever())


asyncio.run(main())
