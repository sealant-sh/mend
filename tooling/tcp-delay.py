# TCP proxy that adds RTT ms per round trip. usage: delay.py LISTEN TARGET RTT
import asyncio,sys
L,T,R=int(sys.argv[1]),int(sys.argv[2]),float(sys.argv[3])/1000; n=0
async def pump(r,w):
    q=asyncio.Queue(); loop=asyncio.get_running_loop()
    async def out():
        while True:
            t,d=await q.get(); await asyncio.sleep(max(0,t-loop.time()))
            if d is None:
                try: w.write_eof()
                except Exception: pass
                return
            w.write(d); await w.drain()
    o=asyncio.create_task(out())
    try:
        while True:
            d=await r.read(262144)
            await q.put((loop.time()+R/2,d or None))
            if not d: break
        await o
    except Exception: o.cancel()
async def h(r,w):
    global n; n+=1
    await asyncio.sleep(R)
    r2,w2=await asyncio.open_connection('127.0.0.1',T)
    await asyncio.gather(pump(r,w2),pump(r2,w)); 
    for x in(w,w2):
        try: x.close()
        except Exception: pass
async def count():
    while True:
        await asyncio.sleep(10); print(n,flush=True)
async def main():
    s=await asyncio.start_server(h,'127.0.0.1',L); asyncio.create_task(count())
    async with s: await s.serve_forever()
asyncio.run(main())
