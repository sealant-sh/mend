"""A stand-in forge for the server's Git login tests: GitHub's and GitLab's `/user`, over TLS.
Nothing here reaches a real service, and every token it knows is made up.

  python3 -I forge.py DIR

DIR holds tls/<name>.pem and tls/<name>.key for each name it answers (chosen by SNI), and
tokens.json: {"<token>": "<what it does>"}, read again for every request. What a token does:

  good       200 with the account: GitHub's login `octo-cat`, with scopes and an expiry in its
             headers, or GitLab's username `tanuki`
  slow       the same, after three seconds
  garbage    200 with a page that is not JSON
  redirect   302 to another host
  sso        403 with X-GitHub-SSO, as GitHub answers for an organization that enforces SSO
  limited    403 with Retry-After and requests left: GitHub's secondary rate limit
  anything else, or no token: 401

It writes DIR/port once it listens, and DIR/seen.log: one line for each request, with the path,
the Authorization header and the PRIVATE-TOKEN header it got, so a test sees exactly where a
token went.
"""

import http.server
import json
import os
import socketserver
import ssl
import sys
import time

DIR = sys.argv[1]


def tokens():
    try:
        with open(os.path.join(DIR, "tokens.json")) as f:
            return json.load(f)
    except Exception:
        return {}


def seen(line):
    with open(os.path.join(DIR, "seen.log"), "a") as f:
        f.write(line + "\n")


class Forge(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def answer(self, status, body, headers=()):
        data = body.encode()
        self.send_response(status)
        for k, v in headers:
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        auth = self.headers.get("Authorization", "-")
        private = self.headers.get("PRIVATE-TOKEN", "-")
        seen(f"GET {self.path} host={self.headers.get('Host', '-')} auth={auth} private={private}")
        # A repository under expired/ stands for one the forge no longer takes the login for: 401
        # to any login, as GitHub answers a token that expired or was revoked, and 401 to none.
        if "/info/refs" in self.path and self.path.startswith("/expired/"):
            return self.answer(401, "Bad credentials", [("Content-Type", "text/plain")])
        if self.path == "/api/v3/user":
            token = auth[len("Bearer "):] if auth.startswith("Bearer ") else ""
            gitlab = False
        elif self.path == "/api/v4/user":
            token = private if private != "-" else ""
            gitlab = True
        else:
            return self.answer(404, '{"message":"Not Found"}')
        what = tokens().get(token, "") if token else ""
        if what == "slow":
            time.sleep(3)
            what = "good"
        if what == "garbage":
            return self.answer(200, "<html>a page, not an API</html>", [("Content-Type", "text/html")])
        if what == "redirect":
            return self.answer(302, "", [("Location", "https://elsewhere.example/user")])
        if what == "sso":
            return self.answer(403, '{"message":"Resource protected by organization SAML enforcement."}', [("X-GitHub-SSO", "required; url=https://forge.localhost/orgs/acme/sso?authorization_request=made-up")])
        if what == "limited":
            return self.answer(403, '{"message":"You have exceeded a secondary rate limit."}', [("Retry-After", "60"), ("X-RateLimit-Remaining", "4990")])
        if what != "good":
            return self.answer(401, '{"message":"Bad credentials"}', [("Content-Type", "application/json")])
        if gitlab:
            return self.answer(200, '{"id":2,"username":"tanuki"}', [("Content-Type", "application/json")])
        return self.answer(200, '{"id":1,"login":"octo-cat"}', [
            ("Content-Type", "application/json"),
            ("X-OAuth-Scopes", "repo, read:org"),
            ("github-authentication-token-expiration", "2027-06-30 12:00:00 UTC"),
        ])


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def context():
    tls = os.path.join(DIR, "tls")
    contexts = {}
    for f in sorted(os.listdir(tls)):
        if f.endswith(".pem"):
            name = f[:-4]
            c = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            c.load_cert_chain(os.path.join(tls, f), os.path.join(tls, name + ".key"))
            contexts[name] = c
    default = contexts[sorted(contexts)[0]]

    def pick(sock, server_name, _ctx):
        if server_name in contexts:
            sock.context = contexts[server_name]

    default.sni_callback = pick
    return default


server = Server(("127.0.0.1", 0), Forge)
server.socket = context().wrap_socket(server.socket, server_side=True)
with open(os.path.join(DIR, "port.tmp"), "w") as f:
    f.write(str(server.server_address[1]))
os.rename(os.path.join(DIR, "port.tmp"), os.path.join(DIR, "port"))
server.serve_forever()
