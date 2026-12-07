---
"@sealant/mend": patch
---

Pin the macOS `host-vm` helper (`sealant-vmd` `0.21.0-next.247`) with its verified SHA-256 digest so
`mend server setup` can download and verify it automatically on Apple Silicon Macs, and keep an
already-installed or healthy running `sealant-vmd` at or above the pinned version without
downloading or failing.
