# syntax=docker/dockerfile:1

# ---- dependencies -----------------------------------------------------------
FROM node:25-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# ---- runtime ----------------------------------------------------------------
FROM node:25-alpine AS runtime
LABEL org.opencontainers.image.title="Colabridge"
LABEL org.opencontainers.image.description="Self-hosted MCP gateway for Google Colab"
LABEL org.opencontainers.image.source="https://github.com/motaz-darawsha/colabridge"
LABEL org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/data/state.db \
    TRANSFER_ROOT=/data/transfers

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts ./scripts

RUN mkdir -p /data/transfers && chown -R node:node /data /app
USER node
VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "src/index.js"]
