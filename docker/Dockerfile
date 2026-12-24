# syntax=docker/dockerfile:1.7
#
# Walquor runtime image: one image, three roles (all | server | worker).
# PostgreSQL server binaries are included because verification really starts a
# matching PostgreSQL inside the worker container. No Docker socket is needed.
# npm is removed: nothing installs packages at run time, and its dependencies only add security findings.

# Stages that only produce JavaScript run on the architecture of the builder: no dependency has native code.
ARG NODE_VERSION=24.21.0

FROM node:${NODE_VERSION}-trixie-slim AS runtime
ARG PG_VERSIONS="14 15 16 17 18 19"
ENV LANG=C.UTF-8 LC_ALL=C.UTF-8
# locales-all: a restored cluster starts only if the operating system knows the locale it was created with.
RUN set -eux; \
    apt-get update; \
    apt-get upgrade -y; \
    apt-get install -y --no-install-recommends locales-all ca-certificates curl jq tini zstd age tzdata postgresql-common; \
    install -d /etc/postgresql-common; \
    printf 'create_main_cluster = false\n' > /etc/postgresql-common/createcluster.conf; \
    . /etc/os-release; \
    install -d /usr/share/postgresql-common/pgdg; \
    curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc; \
    echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    for v in ${PG_VERSIONS}; do pkgs="${pkgs:-} postgresql-$v postgresql-client-$v"; done; \
    apt-get install -y --no-install-recommends ${pkgs} pgbackrest; \
    rm -rf /var/lib/apt/lists/* /var/lib/postgresql/* /usr/share/man/*; \
    rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn* /opt/yarn*; \
    find /usr/share/doc -type f ! -name copyright -delete; \
    groupadd --system --gid 10001 walquor; \
    useradd --system --uid 10001 --gid walquor --home-dir /var/lib/walquor --shell /usr/sbin/nologin walquor; \
    install -d -o walquor -g walquor -m 0750 /var/lib/walquor /backups; \
    install -d -o walquor -g walquor -m 0750 /var/log/pgbackrest /var/lib/pgbackrest /tmp/pgbackrest

FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/server/package.json packages/server/
COPY apps/web/package.json apps/web/
COPY apps/site/package.json apps/site/
COPY apps/lab/package.json apps/lab/
RUN npm ci --no-audit --no-fund --ignore-scripts -w packages/server -w apps/web --include-workspace-root
COPY packages/server packages/server
COPY apps/web apps/web
RUN npm run build -w packages/server && npm run build -w apps/web
# Production dependencies only, resolved from the same lockfile.
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts -w packages/server

FROM runtime AS walquor
ARG VERSION=0.1.0
ARG REVISION=unknown
LABEL org.opencontainers.image.title="Walquor" \
      org.opencontainers.image.description="Open-source PostgreSQL backup and disaster recovery platform" \
      org.opencontainers.image.source="https://github.com/dev-break/walquor" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
ENV NODE_ENV=production WALQUOR_BUILD_VERSION=${VERSION} HOME=/var/lib/walquor
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/packages/server/package.json ./package.json
COPY --from=build /src/packages/server/dist ./dist
COPY --from=build /src/apps/web/dist ./public
COPY LICENSE ./
# Works without the application: docker run --rm --entrypoint walquor-recover … 
COPY tools/walquor-recover /usr/local/bin/walquor-recover
RUN printf '#!/bin/sh\nexec node /app/dist/main.js "$@"\n' > /usr/local/bin/walquor && chmod 0755 /usr/local/bin/walquor
USER walquor
VOLUME ["/var/lib/walquor", "/backups"]
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 CMD ["node", "/app/dist/main.js", "healthcheck"]
# tini forwards signals and reaps PostgreSQL helper processes.
ENTRYPOINT ["tini", "--", "walquor"]
CMD ["start"]

# ── Disaster Recovery Lab ──────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS lab-deps
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/
COPY apps/web/package.json apps/web/
COPY apps/site/package.json apps/site/
COPY apps/lab/package.json apps/lab/
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts -w apps/lab

FROM node:${NODE_VERSION}-trixie-slim AS lab
ENV NODE_ENV=production
WORKDIR /app
COPY --from=lab-deps /src/node_modules ./node_modules
COPY apps/lab/package.json ./
COPY apps/lab/src ./src
COPY apps/lab/public ./public
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* && install -d -o node -g node /data /enroll
USER node
EXPOSE 8090
HEALTHCHECK --interval=15s --timeout=5s --start-period=180s CMD ["node", "-e", "fetch('http://127.0.0.1:8090/health').then(async r=>process.exit((await r.json()).status==='ready'?0:1),()=>process.exit(1))"]
CMD ["node", "src/main.ts"]

FROM walquor AS lab-worker
COPY apps/lab/src/supervisor.ts /lab/supervisor.ts
ENTRYPOINT ["tini", "--", "node", "/lab/supervisor.ts"]
CMD []

# ── Website ────────────────────────────────────────────────────────────────────
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-trixie-slim AS site-build
WORKDIR /src
COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/
COPY apps/web/package.json apps/web/
COPY apps/site/package.json apps/site/
COPY apps/lab/package.json apps/lab/
RUN npm ci --no-audit --no-fund -w apps/site
COPY docs docs
COPY CHANGELOG.md ./
COPY apps/site apps/site
ARG SITE_URL=http://localhost:8092
ARG PUBLIC_LAB_URL=
ENV SITE_URL=${SITE_URL} PUBLIC_LAB_URL=${PUBLIC_LAB_URL} ASTRO_TELEMETRY_DISABLED=1
RUN npm run build -w apps/site

# The official image receives fixes sooner than nginx-unprivileged; two settings let it run without root.
FROM nginx:stable-alpine AS site
RUN apk upgrade --no-cache && sed -i -e '/^user /d' -e 's|^pid .*|pid /tmp/nginx.pid;|' /etc/nginx/nginx.conf
USER nginx
COPY deploy/site/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=site-build /src/apps/site/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q --spider http://127.0.0.1:8080/ || exit 1
