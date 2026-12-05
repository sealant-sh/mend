---
"@sealant/mend": patch
---

Adding a public GitHub repository by its HTTPS address, as a project, a reference or your dotfiles,
no longer calls it private when GitHub stops answering the read part-way. GitHub sometimes refuses
reads without a credential for a while, part-way through a read. Mend now reads once more over
HTTP/1.1 when that happens, which GitHub answered when it refused the same read over HTTP/2. If
GitHub refuses again, Mend says that GitHub refused the read part-way and that the repository is
public, and tells you to try again in a few minutes or use the SSH URL. A repository GitHub refuses
from the first request keeps today's message: it is private, or the URL is wrong.
