---
"@mend/api-server": minor
"@sealant/mend": minor
---

Add planned session moves between a paired computer and the Mend server
(`POST /api/sessions/:id/move`, `mend move`, and the web Move session dialog across desktop and
phone), plus a home-uplink capture policy that caches bulk dependency data locally on paired
computers while keeping small captures and final flushes unthrottled.
