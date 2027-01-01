# The image the network tests run their workspaces from, microVMs and containers alike: the
# workspace image, with the clients a test drives from inside (curl, Python and pip, Python also
# for raw frames, Node and npm, dig, iproute2) and nothing set for a proxy. Node is the upstream
# build, new enough that its `fetch` and `https` read the proxy variables when
# NODE_USE_ENV_PROXY is set (Debian's is not).
#
#   docker build --build-arg BASE=mend-base:dev -t mend-nettest:dev apps/mend-runner/testdata
ARG BASE=mend-base:dev
FROM ${BASE}
ARG NODE_VERSION=24.22.3
ARG NODE_SHA256_AMD64=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb
ARG NODE_SHA256_ARM64=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c
ARG TARGETARCH
USER root
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl python3 python3-pip iproute2 dnsutils xz-utils; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64 sum=$NODE_SHA256_AMD64 ;; \
      arm64) arch=arm64 sum=$NODE_SHA256_ARM64 ;; \
      *) echo "no Node for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 --retry-max-time 60 -o /tmp/node.tar.xz "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$arch.tar.xz"; \
    echo "$sum  /tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner; \
    rm -f /tmp/node.tar.xz; \
    rm -rf /var/lib/apt/lists/*; \
    node --version
USER agent
