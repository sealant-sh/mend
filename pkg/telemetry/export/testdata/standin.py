#!/usr/bin/env python3
"""A collector and a Sentry, stand-ins over TLS, for telemetry.export's tests.

Usage: standin.py DIR OWNER_PID

It ends itself once OWNER_PID (the test) is gone, so a test stopped by its time limit leaves
nothing running.

Serves HTTPS on 127.0.0.1 with DIR/cert.pem and DIR/key.pem, writes its port to DIR/port, and
keeps every request it reads under DIR/got/ (NNNNNN.path holding the path, NNNNNN.head the
headers, NNNNNN.body the body). How it answers is read from DIR/mode before each request:

  ok      200 and an empty OTLP answer (the default)
  refuse  503
  slow    200 after 1 second (inside the tests' 2 s timeout)
  hang    reads the request and never answers
  busy    429 with Retry-After: 2
  drop    closes a kept connection as its next request arrives, answering nothing: as a collector
          that ends idle connections does when one is used at that moment

Dead and frozen are a kill and a SIGSTOP of this process, made by the test.
"""
import http.server
import os
import ssl
import sys
import threading
import time

DIR = sys.argv[1]
OWNER = int(sys.argv[2])
GOT = os.path.join(DIR, "got")
os.makedirs(GOT, exist_ok=True)
LOCK = threading.Lock()
DROPPED = [0]
COUNT = [0]


def mode():
    try:
        with open(os.path.join(DIR, "mode")) as f:
            return f.read().strip() or "ok"
    except OSError:
        return "ok"


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(n)
        served = getattr(self, "served", 0)
        self.served = served + 1
        if served > 0 and mode() == "drop":
            with LOCK:
                DROPPED[0] += 1
            with open(os.path.join(DIR, "dropped"), "w") as f:
                f.write(str(DROPPED[0]))
            self.close_connection = True
            self.connection.shutdown(2)
            return
        with LOCK:
            COUNT[0] += 1
            i = COUNT[0]
        base = os.path.join(GOT, "%06d" % i)
        with open(base + ".head", "w") as f:
            f.write(str(self.headers))
        with open(base + ".body", "wb") as f:
            f.write(body)
        # The path last: a test that sees it sees the rest.
        with open(base + ".path.tmp", "w") as f:
            f.write(self.path)
        os.rename(base + ".path.tmp", base + ".path")
        m = mode()
        if m == "hang":
            time.sleep(3600)
            return
        if m == "slow":
            time.sleep(1)
        status = 503 if m == "refuse" else 429 if m == "busy" else 200
        reply = b"" if status == 200 else b"busy"
        self.send_response(status)
        if status == 429:
            self.send_header("Retry-After", "2")
        ctype = "application/json" if "envelope" in self.path else "application/x-protobuf"
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)


class Server(http.server.ThreadingHTTPServer):
    daemon_threads = True


def watch_owner():
    while True:
        try:
            # kill: signal 0 to its owner, the test, to know when it has ended: it sends nothing
            os.kill(OWNER, 0)
        except OSError:
            os._exit(0)
        time.sleep(1)


threading.Thread(target=watch_owner, daemon=True).start()
srv = Server(("127.0.0.1", 0), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(os.path.join(DIR, "cert.pem"), os.path.join(DIR, "key.pem"))
srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
with open(os.path.join(DIR, "port.tmp"), "w") as f:
    f.write(str(srv.server_address[1]))
os.rename(os.path.join(DIR, "port.tmp"), os.path.join(DIR, "port"))
srv.serve_forever()
