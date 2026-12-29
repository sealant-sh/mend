"""Runs a command in the user and network namespaces of a process, keeping the capabilities their
owner has there, for the network tests:

  python3 enter.py PID COMMAND...

It is `nsenter --keep-caps`, which Ubuntu 24.04's util-linux does not have.
"""
import ctypes
import os
import struct
import sys

libc = ctypes.CDLL(None, use_errno=True)
CLONE_NEWUSER, CLONE_NEWNET = 0x10000000, 0x40000000
PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE = 47, 2
CAP_NET_ADMIN = 12


def check(r, what):
    if r < 0:
        sys.exit(f"{what}: {os.strerror(ctypes.get_errno())}")


fd = os.pidfd_open(int(sys.argv[1]))
check(libc.setns(fd, CLONE_NEWUSER | CLONE_NEWNET), "setns")
# The capability becomes inheritable, then ambient, so that it lives through exec.
bit = 1 << CAP_NET_ADMIN
header = struct.pack("Ii", 0x20080522, 0)
check(libc.capset(header, struct.pack("6I", bit, bit, bit, 0, 0, 0)), "capset")
check(libc.prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE, CAP_NET_ADMIN, 0, 0), "ambient")
os.execvp(sys.argv[2], sys.argv[2:])
