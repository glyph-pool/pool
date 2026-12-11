# syntax=docker/dockerfile:1.7

# Dependency layer: only manifests, so application edits reuse the install.
FROM oven/bun:1.4-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

# Migration stage: includes dev dependencies (drizzle-kit), never serves traffic.
FROM oven/bun:1.4-slim AS migrator
WORKDIR /app
COPY --chown=bun:bun package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY --chown=bun:bun drizzle.config.ts tsconfig.json ./
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun scripts ./scripts
COPY --chown=bun:bun drizzle ./drizzle

USER bun
CMD ["bun", "run", "db:migrate"]

# Runtime layer: unprivileged, no toolchain, no secrets baked in.
FROM oven/bun:1.4-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000
WORKDIR /app

COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
COPY --chown=bun:bun package.json bun.lock tsconfig.json ./
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun scripts ./scripts
COPY --chown=bun:bun drizzle ./drizzle

USER bun
EXPOSE 4000

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:4000/readyz', { signal: AbortSignal.timeout(3000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

STOPSIGNAL SIGTERM
CMD ["bun", "run", "start"]
