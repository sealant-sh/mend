# A TCP proxy on 127.0.0.1 that adds a round trip of RTT ms to every connection: half of it each
# way on every piece of data, and a whole one before it connects onward, as a store far away
# would. It counts the connections made through it, and writes the count to COUNTFILE on each
# one when given, so a test can read how many requests went to the store. While CUTFILE exists,
# every connection through it is cut and new ones are refused, as a network that went away: a
# test cuts a node off from its server and brings it back.
#
# usage: python3 -I tooling/tcp-delay.py LISTEN_PORT TARGET_PORT RTT_MS [COUNTFILE [CUTFILE]]
import asyncio
import os
import sys

LISTEN, TARGET, RTT = int(sys.argv[1]), int(sys.argv[2]), float(sys.argv[3]) / 1000
COUNTFILE = sys.argv[4] if len(sys.argv) > 4 else ""
CUTFILE = sys.argv[5] if len(sys.argv) > 5 else ""
count = 0
live = set()


def cut():
    return bool(CUTFILE) and os.path.exists(CUTFILE)


def write_count():
    if not COUNTFILE:
        return
    tmp = COUNTFILE + ".tmp"
    with open(tmp, "w") as f:
        f.write(f"{count}\n")
    os.replace(tmp, COUNTFILE)


async def pump(reader, writer):
    """Copies reader to writer, each piece RTT/2 later than it came."""
    queue = asyncio.Queue()
    loop = asyncio.get_running_loop()

    async def out():
        while True:
            due, data = await queue.get()
            await asyncio.sleep(max(0, due - loop.time()))
            if data is None:
                try:
                    writer.write_eof()
                except Exception:
                    pass
                return
            # Cut while it was being set up, or since: nothing more goes either way.
            if cut():
                writer.transport.abort()
                return
            writer.write(data)
            await writer.drain()

    task = asyncio.create_task(out())
    try:
        while True:
            data = await reader.read(262144)
            await queue.put((loop.time() + RTT / 2, data or None))
            if not data:
                break
        await task
    except Exception:
        task.cancel()


async def handle(reader, writer):
    global count
    if cut():
        writer.close()
        return
    count += 1
    write_count()
    await asyncio.sleep(RTT)
    try:
        r2, w2 = await asyncio.open_connection("127.0.0.1", TARGET)
    except Exception:
        writer.close()
        return
    live.add(writer)
    live.add(w2)
    if cut():
        for w in (writer, w2):
            w.transport.abort()
        return
    await asyncio.gather(pump(reader, w2), pump(r2, writer))
    live.discard(writer)
    live.discard(w2)
    for w in (writer, w2):
        try:
            w.close()
        except Exception:
            pass


async def report():
    while True:
        await asyncio.sleep(10)
        print(count, flush=True)


async def cutter():
    while True:
        await asyncio.sleep(0.1)
        if cut():
            for w in list(live):
                try:
                    w.transport.abort()
                except Exception:
                    pass
            live.clear()


async def main():
    write_count()
    asyncio.create_task(cutter())
    server = await asyncio.start_server(handle, "127.0.0.1", LISTEN)
    asyncio.create_task(report())
    async with server:
        await server.serve_forever()


asyncio.run(main())
