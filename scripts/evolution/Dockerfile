FROM oven/bun:1.4.2-slim
USER root
RUN apt-get -o Acquire::Retries=4 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 update \
 && DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=4 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 install -y --no-install-recommends bash ca-certificates git iptables procps python3 ripgrep util-linux \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /deps
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts \
 && chmod -R a-w /deps/node_modules
ENV PATH="/deps/node_modules/.bin:/usr/local/bin:/usr/bin:/bin"
ENV NODE_PATH="/deps/node_modules"
COPY scripts/evolution/public-egress-entrypoint.sh /usr/local/bin/svelka-public-egress
RUN chmod 0555 /usr/local/bin/svelka-public-egress
WORKDIR /candidate
