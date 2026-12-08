---
"@sealant/mend": patch
---

`mend node` names each workspace image it loads from your server (`mend-node/…`) instead of leaving
it as `<none>`, finds it again after a restart without downloading it, removes an older image of a
project once a newer one has run and no container uses it, and removes the images it loaded when you
run `mend node revoke`. It never removes an image it did not load.
