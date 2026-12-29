# The image the network tests run their microVMs from: the workspace image, with the clients a
# test drives from inside (curl, Python, also for raw frames, Node, dig, iproute2) and nothing set
# for a proxy.
#
#   docker build --build-arg BASE=mend-base:dev -t mend-nettest:dev apps/mend-runner/testdata
ARG BASE=mend-base:dev
FROM ${BASE}
USER root
RUN set -eu; \
    apt-get update; \
    apt-get install -y --no-install-recommends curl python3 iproute2 dnsutils nodejs; \
    rm -rf /var/lib/apt/lists/*
USER agent
