# mend-capture

Captures a directory into a store and restores it: the format and the disk alone, to measure and
to try by hand. From step 2 of `docs/blood-capture.md` the guest daemon does this itself.

```sh
blood build mendcap.main -o out/mend-capture
out/mend-capture snap DIR STORE --state STATE   # again: reads only what changed
out/mend-capture restore STORE ID OUT [--resume]
out/mend-capture check STORE ID
```

Each prints one line of `key=value` counts with seconds and peak memory. `MEND_CAPTURE_SLOW_MS`
sleeps that long after each step. The tests tagged `capture-bin` run the built program
(`MEND_CAPTURE_BIN`): a restore killed with SIGKILL at 24 moments and run again, and memory over a
300 MB capture; without the variable they say SKIPPED, which fails CI.
