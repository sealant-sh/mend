"""A proxy that refuses every request and logs the host each one asked for: one line per request,
`CONNECT host:port` or the request line, then `| host=` its Host header. Used by measure.sh to see
which hosts an agent calls by itself. Listens on 127.0.0.1:3128; argv[1] is the log file."""
import socket, sys, threading, time
log = open(sys.argv[1], "a", buffering=1)
s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", 3128)); s.listen(64)
def serve(c):
    try:
        data = b""
        while b"\r\n\r\n" not in data and len(data) < 65536:
            chunk = c.recv(4096)
            if not chunk: break
            data += chunk
        line = data.split(b"\r\n", 1)[0].decode("latin-1")
        host = ""
        for h in data.split(b"\r\n")[1:]:
            if h.lower().startswith(b"host:"): host = h[5:].strip().decode("latin-1")
        log.write(f"{line} | host={host}\n")
        c.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    except Exception as e:
        log.write(f"error {e}\n")
    finally:
        c.close()
while True:
    c, _ = s.accept()
    threading.Thread(target=serve, args=(c,), daemon=True).start()
