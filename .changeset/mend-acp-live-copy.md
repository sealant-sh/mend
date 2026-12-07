---
"@sealant/mend": minor
---

`mend acp` keeps the tool's folder equal to the session's files. A few seconds after the agent
writes a file, the copy writes it into the folder bb, Paseo or Zed is showing, so the tool's file
list and Diff tab show the session's change: adds, edits, deletes, the executable bit and symbolic
links. It is one way and runs nothing from the folder. A file you changed locally is moved to
`.git/mend/kept/<time>/<path>` before the session's version lands, and the thread says so; files the
handoff left behind are never written. A file over 64 MiB (`MEND_ACP_FILE_BYTES`) is skipped, and
nothing is written while the session has changed more than 20,000 files. A session opened from the
tool's list is copied only into a folder that already copies it or a clean checkout of its base
commit. `--no-mirror` turns it off.
