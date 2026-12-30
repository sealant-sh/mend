#!/usr/bin/env python3
"""Prints the last value of mend.telemetry.dropped{signal="logs"} in an OpenTelemetry
Collector file exporter's output (one JSON document a line). Fails on a line that is not JSON."""
import json
import sys

last = None
for line in open(sys.argv[1]):
    doc = json.loads(line)
    for rm in doc.get("resourceMetrics", []):
        for sm in rm.get("scopeMetrics", []):
            for m in sm.get("metrics", []):
                if m["name"] != "mend.telemetry.dropped":
                    continue
                for p in m["sum"]["dataPoints"]:
                    attrs = {a["key"]: a["value"]["stringValue"] for a in p["attributes"]}
                    if attrs.get("signal") == "logs":
                        last = int(p["asInt"])
print(last)
