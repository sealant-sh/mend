---
"@sealant/mend": patch
---

The bundled sealant is 0.40.0-next.1035. A session in a project with a Docker service, on a host
that can't run the workspace's Docker service, now fails as soon as that service exits instead of
after the readiness timeout of several minutes. "The session couldn't start." now gives the
service's exit code, Docker's error and the last lines of its log, with secrets removed, so you can
see why: user namespaces, AppArmor, storage or something else.
