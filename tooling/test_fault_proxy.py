"""tooling/fault-proxy.py: a fault takes effect when CONTROLFILE.applied says so, and not before.

Stops the proxy by its own `exit` control: no signal to any process.
usage: python3 -I tooling/test_fault_proxy.py
"""
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PROXY = os.path.join(HERE, "fault-proxy.py")


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class Target:
    """A store that answers `ok` to anything at once."""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.port = self.sock.getsockname()[1]
        self.done = False
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        self.sock.settimeout(0.2)
        while not self.done:
            try:
                c, _ = self.sock.accept()
            except OSError:
                continue
            threading.Thread(target=self.answer, args=(c,), daemon=True).start()

    def answer(self, c):
        try:
            if c.recv(100):
                c.sendall(b"ok")
        except OSError:
            pass


def ask(port, wait):
    """What the proxy on `port` passes back for one request within `wait` s: b"" for nothing."""
    c = socket.create_connection(("127.0.0.1", port), timeout=5)
    c.settimeout(wait)
    c.sendall(b"hello")
    try:
        return c.recv(100)
    except socket.timeout:
        return b""
    finally:
        c.close()


def play(control, lines):
    """Plays `lines` and waits until the proxy says it applies them."""
    with open(control, "w") as f:
        f.write(lines)
    want = "".join(f"{l}\n" for l in sorted(l.strip() for l in lines.split("\n") if l.strip()))
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            with open(control + ".applied") as f:
                if f.read() == want:
                    return True
        except OSError:
            pass
        time.sleep(0.02)
    return False


class FaultProxy(unittest.TestCase):
    def test_a_freeze_holds_from_when_applied_says_so(self):
        target = Target()
        d = tempfile.mkdtemp(prefix="fault-proxy-")
        control = os.path.join(d, "control")
        open(control, "w").close()
        port = free_port()
        p = subprocess.Popen([sys.executable, "-I", PROXY, f"127.0.0.1:{port}", str(target.port), control], stdin=subprocess.DEVNULL)
        try:
            self.assertTrue(play(control, ""), "the proxy says what it applies from the start")
            deadline = time.time() + 10
            while True:
                try:
                    self.assertEqual(ask(port, 5), b"ok")
                    break
                except OSError:
                    if time.time() > deadline:
                        raise
                    time.sleep(0.05)
            self.assertTrue(play(control, "freeze-down"))
            # Once it says so, a request at once gets no answer.
            self.assertEqual(ask(port, 1), b"")
            self.assertTrue(play(control, ""))
            self.assertEqual(ask(port, 5), b"ok")
        finally:
            target.done = True
            with open(control, "w") as f:
                f.write("exit\n")
            p.wait(timeout=10)


if __name__ == "__main__":
    unittest.main()
