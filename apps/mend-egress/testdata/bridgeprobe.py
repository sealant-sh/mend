"""One CONNECT through a node's bridge (`mend-guest bridge`) to a workspace proxy's own socket, as
the node's git makes it. Starts the bridge as this script's own child, gives it TOKEN on its
standard input, sends `CONNECT TARGET` with the token as Basic, and prints `status=<the status
line>` (`status=closed` when the bridge closed it with nothing said). Then ends the bridge by
closing its standard input, and prints `bridge=<its exit code>`.

  python3 -I bridgeprobe.py GUEST SOCKET GATE_HOST:PORT TOKEN TARGET_HOST:PORT
"""

import base64
import socket
import subprocess
import sys

guest, sock, gate, token, target = sys.argv[1:6]
b = subprocess.Popen([guest, "bridge", "--to", sock, "--gate", gate, "--limit", "100000000"],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env={})
b.stdin.write((token + "\n").encode())
b.stdin.flush()
port = int(b.stdout.readline().decode().strip() or "0")
auth = base64.b64encode(("mend:" + token).encode()).decode()
got = b""
try:
    c = socket.create_connection(("127.0.0.1", port), timeout=10)
    c.sendall(f"CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Authorization: Basic {auth}\r\n\r\n".encode())
    while b"\r\n" not in got:
        d = c.recv(65536)
        if not d:
            break
        got += d
    c.close()
except OSError:
    pass
line = got.split(b"\r\n")[0].decode("latin-1")
print("status=" + (line if line else "closed"))
b.stdin.close()
try:
    print("bridge=%d" % b.wait(timeout=10))
except subprocess.TimeoutExpired:
    b.kill()
    print("bridge=stuck")
