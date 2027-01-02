# The workspace image Mend runs agents in: Debian with git, curl, CA certificates, OpenSSH server
# (`sshd -i` for workspace SSH, with no baked host keys), and what a person at its terminal reaches
# for (less, vi, nano, ps and top); a pinned Codex CLI with the code-mode host it runs its tools
# through, and a pinned Claude Code, each checked against its release's SHA-256; and an
# unprivileged user, `agent`, that the agent runs as. The agents page with `cat` (mend-node's
# `agent_env`), so no command of theirs waits in less.
# mend-guest is not in it: mend-node copies a static one into each container at launch and runs
# it as the main process. No login is in it: each session's comes from the server
# (docs/blood-agents.md).
#
#   docker build -t mend-base:dev images/base
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

ARG CODEX_VERSION=0.180.0
ARG CLAUDE_VERSION=2.1.358
ARG CLAUDE_SHA256_AMD64=b4867406bbf4053e627d466a46dde08b509962e4f0cd240deefc08ed440617d5
ARG CLAUDE_SHA256_ARM64=8e28298e689f84b8fbe66f09ecf9acade601a50383a2bf4631bb33dd1c21c401
ARG CODEX_SHA256_AMD64=5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008
ARG CODEX_SHA256_ARM64=4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c
ARG HOST_SHA256_AMD64=2de8c46ca180946201e04e0ccbdadc595c859b95a4530310ae07b9e6a9636c98
ARG HOST_SHA256_ARM64=e8bf862489d767f387807ddfd3b1c2c5fd51ecfba38d9fc432a35c83b92590e8
ARG TARGETARCH

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git curl less vim-tiny nano procps openssh-server; \
    rm -f /etc/ssh/ssh_host_*; \
    case "${TARGETARCH:-amd64}" in \
      amd64) triple=x86_64-unknown-linux-musl sum=$CODEX_SHA256_AMD64 host=$HOST_SHA256_AMD64 claude=linux-x64 csum=$CLAUDE_SHA256_AMD64 ;; \
      arm64) triple=aarch64-unknown-linux-musl sum=$CODEX_SHA256_ARM64 host=$HOST_SHA256_ARM64 claude=linux-arm64 csum=$CLAUDE_SHA256_ARM64 ;; \
      *) echo "no Codex for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    base="https://github.com/openai/codex/releases/download/rust-v$CODEX_VERSION"; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 60 -o /tmp/codex.tar.gz "$base/codex-$triple.tar.gz"; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 60 -o /tmp/host.tar.gz "$base/codex-code-mode-host-$triple.tar.gz"; \
    echo "$sum  /tmp/codex.tar.gz" | sha256sum -c -; \
    echo "$host  /tmp/host.tar.gz" | sha256sum -c -; \
    mkdir /tmp/codex; \
    tar -xzf /tmp/codex.tar.gz -C /tmp/codex; \
    tar -xzf /tmp/host.tar.gz -C /tmp/codex; \
    install -m 0755 "/tmp/codex/codex-$triple" /usr/local/bin/codex; \
    install -m 0755 "/tmp/codex/codex-code-mode-host-$triple" /usr/local/bin/codex-code-mode-host; \
    rm -rf /tmp/codex /tmp/codex.tar.gz /tmp/host.tar.gz; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 60 -o /tmp/claude "https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/$CLAUDE_VERSION/$claude/claude"; \
    echo "$csum  /tmp/claude" | sha256sum -c -; \
    install -m 0755 /tmp/claude /usr/local/bin/claude; \
    rm -f /tmp/claude; \
    rm -rf /var/lib/apt/lists/*; \
    codex --version; \
    HOME=/tmp claude --version

RUN useradd --create-home --uid 1000 --user-group --shell /bin/bash agent \
 && install -d -o agent -g agent -m 0755 /workspace

USER agent
WORKDIR /workspace
