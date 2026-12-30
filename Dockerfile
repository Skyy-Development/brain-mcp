# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim AS builder
WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN pnpm run build

# Opt-in deployment gate. Production builds skip this independent stage.
FROM builder AS validation
RUN apt-get update && apt-get install -y --no-install-recommends git python3 \
    && rm -rf /var/lib/apt/lists/*
COPY vitest.config.ts ./
COPY tests ./tests
COPY deploy/auto-update.py ./deploy/auto-update.py
CMD ["sh", "-ec", "pnpm run typecheck && pnpm exec vitest run --maxWorkers=2 && python3 -m unittest discover -s tests -p test_auto_update.py"]

FROM node:24-bookworm-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    VAULT_ROOT=/data/vault \
    VAULT_HTTP_HOST=0.0.0.0 \
    VAULT_HTTP_PORT=4173 \
    VAULT_EMBEDDINGS=none \
    VAULT_WATCH=true \
    OMP_NUM_THREADS=1

RUN corepack enable && mkdir -p /data/vault

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile && pnpm store prune

COPY --from=builder /app/dist ./dist
COPY start.js ./start.js

RUN chown -R node:node /app /data/vault

USER node

EXPOSE 4173
VOLUME ["/data/vault"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.VAULT_HTTP_PORT||process.env.PORT||4173;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "start.js"]
