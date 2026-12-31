# A TCP proxy on 127.0.0.1 for the faults a network on the way plays: it passes every connection
# from LISTEN_PORT to TARGET (a port on 127.0.0.1, or HOST:PORT), and reads CONTROLFILE every
# 50 ms. Each line of it is one fault, played while the line is there:
#
#   freeze-up       bytes from the client are kept, not passed on: the connection stays open
#   freeze-down     the same for bytes from the target
#   idle-close=S    a connection that carried nothing for S seconds is closed, as a NAT or a
#                   proxy that forgets idle connections does
#   close-every=S   every connection is closed every S seconds, busy or not
#   cut             every connection is closed and new ones are refused
#   target=PORT     new connections go to PORT instead: the server's address changed
#   exit            the proxy ends, closing everything: a test stops it so, with no signal
#
# A frozen direction holds what it was given and passes it on, in order, once the line goes.
# Nothing is closed by a freeze: a machine that loses power, or a link that stalls, closes
# nothing either. STATSFILE, when given, gets the number of connections made through it.
#
# CONTROLFILE.applied says what is played now: the faults it read, one a line in sorted order
# (`key=value` for those with a value), written beside and renamed into place once they have taken
# effect, a `cut`'s closing included. A test waits for it before it relies on a fault: the file is
# read every 50 ms, and a request sent in between meets what was played before.
#
# usage: python3 -I tooling/fault-proxy.py [LISTEN_HOST:]LISTEN_PORT TARGET CONTROLFILE [STATSFILE]
import asyncio
import os
import sys
import time

LISTEN_HOST, _, _port = sys.argv[1].rpartition(":")
LISTEN_HOST = LISTEN_HOST or "127.0.0.1"
LISTEN = int(_port)
TARGET = sys.argv[2]
CONTROL = sys.argv[3]
STATS = sys.argv[4] if len(sys.argv) > 4 else ""
faults = set()
values = {}
conns = set()
made = 0


def target():
    t = values.get("target", TARGET)
    if ":" in t:
        h, p = t.rsplit(":", 1)
        return h, int(p)
    return "127.0.0.1", int(t)


def read_control():
    global faults, values
    try:
        with open(CONTROL) as f:
            lines = [l.strip() for l in f if l.strip()]
    except OSError:
        lines = []
    fs, vs = set(), {}
    for l in lines:
        if "=" in l:
            k, v = l.split("=", 1)
            fs.add(k)
            vs[k] = v
        else:
            fs.add(l)
    faults, values = fs, vs


class Conn:
    def __init__(self, cr, cw, tr, tw):
        self.cr, self.cw, self.tr, self.tw = cr, cw, tr, tw
        self.last = time.monotonic()
        self.born = time.monotonic()
        self.closed = False

    def close(self):
        if self.closed:
            return
        self.closed = True
        for w in (self.cw, self.tw):
            try:
                w.transport.abort()
            except Exception:
                pass


async def pump(c, reader, writer, frozen_by):
    held = []
    while not c.closed:
        try:
            data = await asyncio.wait_for(reader.read(65536), 0.05)
        except asyncio.TimeoutError:
            data = None
        except Exception:
            break
        if data == b"":
            # Pass on what was held, then the end.
            while frozen_by in faults and not c.closed:
                await asyncio.sleep(0.05)
            for d in held:
                writer.write(d)
            try:
                await writer.drain()
                writer.write_eof()
            except Exception:
                pass
            break
        if data:
            c.last = time.monotonic()
            held.append(data)
        if frozen_by not in faults and held:
            for d in held:
                writer.write(d)
            held = []
            try:
                await writer.drain()
            except Exception:
                break
    c.close()


async def handle(cr, cw):
    global made
    if "cut" in faults:
        cw.transport.abort()
        return
    try:
        h, p = target()
        tr, tw = await asyncio.open_connection(h, p)
    except Exception:
        cw.transport.abort()
        return
    made += 1
    if STATS:
        with open(STATS + ".tmp", "w") as f:
            f.write(f"{made}\n")
        os.replace(STATS + ".tmp", STATS)
    c = Conn(cr, cw, tr, tw)
    conns.add(c)
    await asyncio.gather(pump(c, cr, tw, "freeze-up"), pump(c, tr, cw, "freeze-down"))
    conns.discard(c)


def played():
    """What is played now, as CONTROLFILE.applied says it."""
    return "".join(f"{k}={values[k]}\n" if k in values else f"{k}\n" for k in sorted(faults))


async def watch():
    last_cycle = time.monotonic()
    said = None
    while True:
        read_control()
        now = time.monotonic()
        for c in list(conns):
            if "cut" in faults:
                c.close()
            elif "idle-close" in faults and now - c.last >= float(values["idle-close"]):
                c.close()
        if "close-every" in faults and now - last_cycle >= float(values["close-every"]):
            last_cycle = now
            for c in list(conns):
                c.close()
        if "exit" in faults:
            for c in list(conns):
                c.close()
            os._exit(0)
        # Said once it has taken effect: new connections, and the ones a cut ended, meet it now.
        now_played = played()
        if now_played != said:
            tmp = CONTROL + ".applied.tmp"
            with open(tmp, "w") as f:
                f.write(now_played)
            os.replace(tmp, CONTROL + ".applied")
            said = now_played
        await asyncio.sleep(0.05)


async def main():
    server = await asyncio.start_server(handle, LISTEN_HOST, LISTEN)
    asyncio.get_running_loop().create_task(watch())
    async with server:
        await server.serve_forever()


asyncio.run(main())
