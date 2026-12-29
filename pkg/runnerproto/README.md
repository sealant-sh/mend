# runnerproto

What the node and `mend-runner` agree on, pure: the plan a runner starts a monitor from, the
monitor's handle, the guest link's addresses and listener ports, the nft rules of a workspace's
network namespace (`ruleset`), a workspace's MAC (`mac_for`), and the check of a jailed
monitor's `/proc/<pid>/status` (`parse_status`, `violations`). See `apps/mend-runner`.
