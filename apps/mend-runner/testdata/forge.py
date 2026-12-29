"""Sends one TCP SYN as a raw Ethernet frame on eth0, as root in a guest, for the network tests:

  python3 forge.py good|mac|ip|v6 DST_IP DST_PORT

good: the guest's own MAC and address. mac: another source MAC. ip: another source address.
v6: an IPv6 frame. The frame goes to the gateway's MAC, so only the host end's rules stand
between it and the namespace. Prints "sent".
"""
import socket
import struct
import sys

mode, dst, port = sys.argv[1], sys.argv[2], int(sys.argv[3])


def checksum(b):
    if len(b) % 2:
        b += b"\0"
    s = sum(struct.unpack("!%dH" % (len(b) // 2), b))
    while s >> 16:
        s = (s & 0xFFFF) + (s >> 16)
    return ~s & 0xFFFF


def mac_bytes(text):
    return bytes(int(x, 16) for x in text.split(":"))


own_mac = open("/sys/class/net/eth0/address").read().strip()
gateway = None
for line in open("/proc/net/arp").read().splitlines()[1:]:
    f = line.split()
    if f[0] == "10.200.0.1" and f[3] != "00:00:00:00:00:00":
        gateway = f[3]
if gateway is None:
    # Make the guest ask for the gateway's MAC first.
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.sendto(b"x", ("10.200.0.1", 53))
    import time

    time.sleep(0.5)
    for line in open("/proc/net/arp").read().splitlines()[1:]:
        f = line.split()
        if f[0] == "10.200.0.1":
            gateway = f[3]
src_mac = own_mac if mode != "mac" else "02:de:ad:be:ef:01"
src_ip = "10.200.0.3" if mode == "ip" else "10.200.0.2"
sport = 40000 + (hash(mode) % 1000)
tcp = struct.pack("!HHIIBBHHH", sport, port, 1, 0, 5 << 4, 0x02, 64240, 0, 0)
if mode == "v6":
    src6 = socket.inet_pton(socket.AF_INET6, "fd00::2")
    dst6 = socket.inet_pton(socket.AF_INET6, "fd88::1")
    pseudo = src6 + dst6 + struct.pack("!I3xB", len(tcp), 6)
    tcp = tcp[:16] + struct.pack("!H", checksum(pseudo + tcp)) + tcp[18:]
    ip = struct.pack("!IHBB", 6 << 28, len(tcp), 6, 64) + src6 + dst6
    ethertype = 0x86DD
else:
    s4, d4 = socket.inet_aton(src_ip), socket.inet_aton(dst)
    pseudo = s4 + d4 + struct.pack("!BBH", 0, 6, len(tcp))
    tcp = tcp[:16] + struct.pack("!H", checksum(pseudo + tcp)) + tcp[18:]
    head = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(tcp), 1, 0, 64, 6, 0, s4, d4)
    head = head[:10] + struct.pack("!H", checksum(head)) + head[12:]
    ip = head
    ethertype = 0x0800
frame = mac_bytes(gateway) + mac_bytes(src_mac) + struct.pack("!H", ethertype) + ip + tcp
raw = socket.socket(socket.AF_PACKET, socket.SOCK_RAW)
raw.bind(("eth0", 0))
raw.send(frame)
print("sent")
