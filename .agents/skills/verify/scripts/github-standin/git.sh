# In Mend's container: git, with github.com/northwind sent to the stand-in. Mend runs git with no
# system or global config, so the rewrite rides on the command line.
[ -e /usr/bin/git.real ] || mv /usr/bin/git /usr/bin/git.real
cat > /usr/bin/git <<'GIT'
#!/bin/sh
exec /usr/bin/git.real \
  -c url.http://127.0.0.1:8099/northwind/.insteadOf=https://github.com/northwind/ \
  -c url.http://127.0.0.1:8099/northwind/.insteadOf=git@github.com:northwind/ "$@"
GIT
chmod 755 /usr/bin/git
