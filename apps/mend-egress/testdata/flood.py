"""A workspace that takes every connection it can: opens up to N connections to its proxy and
holds them for SECONDS, through the forwarder (`tcp`, 127.0.0.1:3128) or straight to the
proxy's socket (`unix`), or opens and closes them as fast as it can (`churn`). Writes the
count it holds to OUT once it has them all, or has been refused.

  python3 flood.py tcp|unix|churn N SECONDS OUT
"""

import os
import resource
import socket
import sys
import time

mode, n, secs, out = sys.argv[1], int(sys.argv[2]), float(sys.argv[3]), sys.argv[4]
held = []
end = time.time() + secs
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (min(hard, n + 64), hard))


def dial():
    if mode == "unix":
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(2)
        s.connect("/run/mend/net/proxy.sock")
    else:
        s = socket.create_connection(("127.0.0.1", 3128), timeout=2)
    # Half a request head: the proxy waits for the rest, and keeps the connection.
    s.sendall(b"GET http://web.test/hello HTTP/1.1\r\n")
    return s


if mode == "churn":
    count = 0
    while time.time() < end:
        try:
            dial().close()
            count += 1
        except Exception:
            pass
    with open(out + ".tmp", "w") as f:
        f.write(str(count))
    os.rename(out + ".tmp", out)
    sys.exit(0)

for _ in range(n):
    try:
        held.append(dial())
    except Exception:
        break
with open(out + ".tmp", "w") as f:
    f.write(str(len(held)))
os.rename(out + ".tmp", out)
while time.time() < end:
    time.sleep(0.2)
