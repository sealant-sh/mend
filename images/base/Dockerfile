# The workspace image Mend runs agents in: Debian with git, CA certificates and a pinned Codex CLI,
# and an unprivileged user, `agent`, that the agent runs as. mend-guest is not in it: mend-node
# copies a static one into each container at launch and runs it as the main process.
#
#   docker build -t mend-base:dev images/base
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c

ARG CODEX_VERSION=0.180.0
ARG CODEX_SHA256_AMD64=5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008
ARG CODEX_SHA256_ARM64=4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c
ARG TARGETARCH

RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git curl; \
    case "${TARGETARCH:-amd64}" in \
      amd64) triple=x86_64-unknown-linux-musl sum=$CODEX_SHA256_AMD64 ;; \
      arm64) triple=aarch64-unknown-linux-musl sum=$CODEX_SHA256_ARM64 ;; \
      *) echo "no Codex for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 -o /tmp/codex.tar.gz \
      "https://github.com/openai/codex/releases/download/rust-v$CODEX_VERSION/codex-$triple.tar.gz"; \
    echo "$sum  /tmp/codex.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/codex.tar.gz -C /tmp; \
    install -m 0755 "/tmp/codex-$triple" /usr/local/bin/codex; \
    rm -f /tmp/codex.tar.gz "/tmp/codex-$triple"; \
    apt-get purge -y curl; \
    apt-get autoremove -y; \
    rm -rf /var/lib/apt/lists/*; \
    codex --version

RUN useradd --create-home --uid 1000 --user-group --shell /bin/bash agent \
 && install -d -o agent -g agent -m 0755 /workspace

USER agent
WORKDIR /workspace
