"""Drives `codex app-server` as Mend does (pkg/agent/codex): initialize, initialized, thread/start,
turn/start, one prompt, then waits. Its API is a dead port, so the turn never answers: the point is
what Codex calls besides it. argv[1]: how many seconds to keep it running."""
import json, subprocess, sys, threading, time

secs = int(sys.argv[1]) if len(sys.argv) > 1 else 60
p = subprocess.Popen(["codex", "app-server"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
thread_id = []

def read():
    for line in p.stdout:
        try:
            m = json.loads(line)
        except ValueError:
            continue
        r = m.get("result") or {}
        t = (r.get("thread") or {}).get("id") or r.get("threadId")
        if m.get("id") == 2 and t:
            thread_id.append(t)

threading.Thread(target=read, daemon=True).start()

def send(obj):
    p.stdin.write(json.dumps(obj) + "\n")
    p.stdin.flush()

send({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "mend", "version": "0.1.0"}}})
time.sleep(1)
send({"method": "initialized"})
send({"id": 2, "method": "thread/start", "params": {"cwd": "."}})
deadline = time.time() + 15
while not thread_id and time.time() < deadline:
    time.sleep(0.2)
if thread_id:
    send({"id": 3, "method": "turn/start", "params": {"threadId": thread_id[0], "input": [{"type": "text", "text": "say hi", "text_elements": []}]}})
print("thread started" if thread_id else "no thread", flush=True)
time.sleep(secs)
p.kill()
