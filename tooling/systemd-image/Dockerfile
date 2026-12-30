# A machine with systemd as PID 1, for the tests of `mend node install` and `mend server start
# --boot`: two users, ada and bob, neither lingering until a test says so. The programs under test
# are mounted at /opt/mend (and, on NixOS, /nix/store with them). Restarting the container is a
# reboot.
FROM ubuntu:24.04
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd libssl3 ca-certificates procps >/dev/null && rm -rf /var/lib/apt/lists/*
RUN userdel -r ubuntu 2>/dev/null; useradd -m -u 1000 -s /bin/bash ada && useradd -m -u 1001 -s /bin/bash bob
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
