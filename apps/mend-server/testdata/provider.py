"""A stand-in for a provider's OAuth token endpoint, as Codex's refresh uses it: each refresh
token works once, and a refresh returns a new pair. Made-up tokens only.

    python3 -I provider.py STATE_DIR

It listens on 127.0.0.1 on a port it writes to STATE_DIR/port, keeps the refresh token it will
accept in STATE_DIR/live, and logs one line per request to STATE_DIR/log: the refresh token it
was given and what it answered. STATE_DIR/mode says how it answers: `ok`, `refuse` (the
refresh token is refused, as a spent one is), `down` (the connection is closed with no answer),
or `slow` (it answers after 5 s).
"""
import base64, http.server, json, os, sys, threading, time

state = sys.argv[1]
lock = threading.Lock()


def path(name):
    return os.path.join(state, name)


def read(name, default=""):
    try:
        with open(path(name)) as f:
            return f.read().strip()
    except OSError:
        return default


def write(name, text):
    tmp = path(name + ".tmp")
    with open(tmp, "w") as f:
        f.write(text)
    os.replace(tmp, path(name))


def jwt(claims):
    enc = lambda d: base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()
    return enc({"alg": "none", "typ": "JWT"}) + "." + enc(claims) + ".c2lnbmF0dXJl"


def log(line):
    with open(path("log"), "a") as f:
        f.write(line + "\n")


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def answer(self, status, body):
        b = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_POST(self):
        n = int(self.headers.get("content-length", "0"))
        body = json.loads(self.rfile.read(n) or b"{}")
        given = body.get("refresh_token", "")
        mode = read("mode", "ok")
        if mode == "down":
            log(f"down {given}")
            self.close_connection = True
            self.connection.close()
            return
        if mode == "slow":
            time.sleep(5)
        with lock:
            live = read("live")
            if mode == "refuse" or given != live:
                log(f"refused {given}")
                code = "refresh_token_reused" if given and given != live else "invalid_grant"
                self.answer(400, {"error": code, "error_description": "the refresh token was already used or is not known"})
                return
            n = int(read("count", "0")) + 1
            write("count", str(n))
            fresh = f"rt-made-up-{n + 1}"
            write("live", fresh)
            log(f"refreshed {given} -> {fresh}")
        exp = int(time.time()) + 3600
        claims = {"exp": exp, "https://api.openai.com/auth": {"chatgpt_account_id": "acct-made-up", "chatgpt_plan_type": "pro"}}
        self.answer(200, {"id_token": jwt(dict(claims, email="made-up@example.com")), "access_token": jwt(dict(claims, n=n)), "refresh_token": fresh})


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
write("port", str(srv.server_address[1]))
if not read("live"):
    write("live", "rt-made-up-1")
srv.serve_forever()
