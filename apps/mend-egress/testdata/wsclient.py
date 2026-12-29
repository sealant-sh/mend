"""A WebSocket client that goes through an HTTP proxy with CONNECT, for the container check.

  python3 wsclient.py PROXY_HOST PROXY_PORT HOST PORT [CA_FILE]

With CA_FILE it speaks TLS (wss) inside the tunnel. Prints the echoed text and exits 0.
"""

import base64
import os
import socket
import ssl
import sys

proxy_host, proxy_port, host, port = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
ca = sys.argv[5] if len(sys.argv) > 5 else None

s = socket.create_connection((proxy_host, proxy_port), timeout=10)
s.sendall(f"CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n".encode())
resp = b""
while b"\r\n\r\n" not in resp:
    resp += s.recv(4096)
if b" 200 " not in resp.split(b"\r\n")[0]:
    sys.exit(f"CONNECT refused: {resp[:80]!r}")
if ca:
    ctx = ssl.create_default_context(cafile=ca)
    s = ctx.wrap_socket(s, server_hostname=host)
key = base64.b64encode(os.urandom(16)).decode()
s.sendall((f"GET /ws HTTP/1.1\r\nHost: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
resp = b""
while b"\r\n\r\n" not in resp:
    resp += s.recv(4096)
if b" 101 " not in resp.split(b"\r\n")[0]:
    sys.exit(f"no upgrade: {resp[:80]!r}")
text = b"hello through mend-egress"
mask = os.urandom(4)
s.sendall(bytes([0x81, 0x80 | len(text)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(text)))
got = b""
while len(got) < 2 + len(text):
    got += s.recv(4096)
print(got[2:2 + len(text)].decode())
s.sendall(bytes([0x88, 0x80]) + mask)
