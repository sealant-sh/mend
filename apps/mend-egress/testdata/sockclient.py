"""One request to an explicit proxy on a Unix socket, as a program in a container could make
it without the forwarder. Prints `status=<the status line>` and `body=<the body, one line>`.

  python3 sockclient.py SOCKET GET http://web.test/hello
  python3 sockclient.py SOCKET CONNECT api.test:443
  python3 sockclient.py SOCKET HEALTH        # what the admin socket would answer to
"""

import socket
import sys

path, method = sys.argv[1], sys.argv[2]
target = sys.argv[3] if len(sys.argv) > 3 else ""
if method == "HEALTH":
    req = "GET /v1/health HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\n\r\n"
elif method == "CONNECT":
    req = f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n"
else:
    host = target.split("/")[2]
    req = f"{method} {target} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
got = b""
try:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(5)
    s.connect(path)
    s.sendall(req.encode())
    while b"\r\n\r\n" not in got or method != "CONNECT":
        d = s.recv(65536)
        if not d:
            break
        got += d
except Exception as e:
    if not got:
        print(f"status=unreachable {type(e).__name__}")
        sys.exit(0)
text = got.decode("latin1")
head, _, body = text.partition("\r\n\r\n")
print("status=" + head.split("\r\n")[0])
print("body=" + body.replace("\n", " ").strip())
