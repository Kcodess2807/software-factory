# syntax=docker/dockerfile:1.20
# oven/bun:1.4.5-alpine multi-arch index digest, resolved from registry-1.docker.io.
FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS manifests
WORKDIR /app
COPY package.json bun.lock ./
COPY --parents ./apps/*/package.json ./packages/*/package.json ./spikes/*/package.json ./

FROM manifests AS web-build
RUN bun install --frozen-lockfile
COPY --parents ./packages/*/src ./schemas ./tsconfig.base.json ./
COPY --parents ./apps/web/index.html ./apps/web/public ./apps/web/src \
    ./apps/web/tsconfig.json ./apps/web/vite.config.ts ./
# Optional source map upload. The token is a build secret and never reaches an image layer.
ARG SENTRY_ORG
ARG SENTRY_WEB_PROJECT
RUN --mount=type=secret,id=sentry-auth-token \
    SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry-auth-token 2>/dev/null)" bun run web:build

FROM manifests AS production-deps
# The mobile app's Sentry upload tools are build-time only.
RUN bun install --frozen-lockfile --production && \
    find node_modules \( -path '*/@sentry/cli*' -o -path '*/node_modules/sentry' \) -prune -exec rm -rf {} +

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS runtime
WORKDIR /app
RUN addgroup -g 10001 app && \
    adduser -D -u 10001 -G app app && \
    mkdir -p /var/data && chown app:app /var/data

COPY --from=production-deps /app/ ./
COPY --parents ./apps/hosted/src ./packages/*/src ./packages/workflow/templates ./schemas ./
COPY --from=web-build /app/apps/web/dist ./apps/web/dist

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=7347 \
    TRUST_PROXY=1 \
    HOSTED_DATA_DIR=/var/data \
    HOSTED_WEB_DIR=/app/apps/web/dist
USER app
EXPOSE ${PORT}
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
    CMD ["bun", "-e", "const response = await fetch('http://127.0.0.1:' + (process.env.PORT || '7347') + '/healthz'); process.exit(response.ok ? 0 : 1)"]
CMD ["bun", "apps/hosted/src/bin.ts"]
