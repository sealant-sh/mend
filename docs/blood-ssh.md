# Workspace SSH (`mend ssh`)

`mend ssh` lets developers connect their local OpenSSH client, `sftp`/`scp`, VS Code Remote-SSH,
Zed, and JetBrains IDEs directly to a session's running workspace without exposing node IP
addresses or opening host ports.

## Commands

- `mend ssh <session> [--] [<command>...]`: opens an interactive login shell in `/workspace/repo`
  (when no command is given) or runs `<command>` directly through local `ssh` over
  `mend ssh --stdio`.
- `mend ssh --stdio <session>`: OpenSSH `ProxyCommand` byte bridge over
  `GET /sessions/{id}/ssh` (`mend.ssh.v1`). Accepts either a raw session ID/prefix or a
  `mend-<session>` host name from `~/.ssh/config`.
- `mend ssh config [--install]`: prints or idempotently installs the managed `Host mend-*` block
  in `~/.ssh/config` using a dedicated `0600` Ed25519 key in `MEND_CONFIG_DIR` (by default
  `~/.config/mend-blood/ssh_ed25519`).

## Transport & Security

1. **Access control:** `POST /sessions/{id}/ssh` checks `access.Action.OpenSsh` (session owner
   only), validates the single OpenSSH public key (rejecting `authorized_keys` options, control
   characters, and mismatched wire blobs), records `ssh.opened` in `audit_events`, and mints a
   one-time ticket bound to the caller's credential, session, and `mend.ssh.v1` subprotocol.
   Cross-protocol tickets (`/terminal` vs `/ssh`) are rejected and burned on mismatch. Cookie
   upgrades enforce `Origin`. `feeder.blood` rechecks `OpenSsh` every second and terminates active
   tunnels with WebSocket close code `4004` if access is revoked.
2. **Lossless relay:** `relay.blood` forwards raw SSH bytes over binary WebSocket frames with
   lossless backpressure (pausing reads from `mend-node` when the client falls behind instead of
   dropping bytes), translates client `{"t":"eof"}` frames into `TermIn.CloseInput` half-close,
   updates `sessions.active_at` on traffic so active SSH sessions do not idle out, and tears down
   `sshd -i` on client close or disconnect (SSH tunnels never detach).
3. **Unprivileged in-workspace `sshd -i`:** `mend-node` runs `/usr/sbin/sshd -i -e -f ...` as
   `agent` over `guestproto.Io.Stream` (separate `Stdout`/`Stderr` pipes, no PTY, no listening
   socket). `/run/mend-ssh` is created `0700 agent:agent` on tmpfs so keys never enter workspace
   saves or checkpoints. `/run/mend-ssh/host_ed25519` is generated atomically once per workspace
   incarnation; per-connection `0600` `auth-<id>` and `config-<id>` files are removed on exit,
   disconnect, workspace stop, final save, or sweep.
4. **Hardened `sshd_config`:** disables password/PAM/keyboard-interactive auth,
   `PermitUserEnvironment`, agent/X11 forwarding, `GatewayPorts`, and `AcceptEnv`; enables
   `internal-sftp`, `AllowTcpForwarding`, and `AllowStreamLocalForwarding`; propagates workspace
   proxy/CA and single-line project variables via one quoted `SetEnv` line (never agent logins).
