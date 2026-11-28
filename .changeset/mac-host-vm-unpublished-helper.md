---
"@sealant/mend": patch
---

`mend server setup` on an Apple Silicon Mac no longer stops with an error about building a
`sealant-vmd` bundle. Until the macOS host-vm helper is published for download, setup offers host-vm
only when `MEND_MAC_VMD_BUNDLE` names a local bundle or the helper is already installed. Otherwise
it says what it saw and sets up Docker sessions.
