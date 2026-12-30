#!/usr/bin/env python3
"""Reads each file named as a Sentry envelope, as Sentry's envelope format says: a header line
with the event's id, an item header whose length is the event's, the event as JSON, with an
exception and a fingerprint. Exits 1 naming the first that is not."""
import json
import re
import sys

for path in sys.argv[1:]:
    data = open(path, "rb").read()
    head, rest = data.split(b"\n", 1)
    h = json.loads(head)
    item_line, rest = rest.split(b"\n", 1)
    item = json.loads(item_line)
    event = rest[: item["length"]]
    if item["type"] != "event" or rest[item["length"] :] not in (b"", b"\n"):
        sys.exit("%s: the item's length is not the event's" % path)
    ev = json.loads(event)
    if not re.fullmatch(r"[0-9a-f]{32}", ev["event_id"]) or ev["event_id"] != h["event_id"]:
        sys.exit("%s: bad event_id" % path)
    if not isinstance(ev["timestamp"], (int, float)) or ev["level"] != "error":
        sys.exit("%s: bad timestamp or level" % path)
    values = ev["exception"]["values"]
    if not values or not values[0]["type"] or not ev["fingerprint"]:
        sys.exit("%s: no exception or fingerprint" % path)
    print(values[0]["type"])
