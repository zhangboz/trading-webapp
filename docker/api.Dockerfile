# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS dependencies

WORKDIR /app/server

# better-sqlite3 has native bindings. These tools also make the build work on
# platforms where a matching prebuilt binding is not available.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev \
  && npm cache clean --force

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3002 \
    TRADING_DB_PATH=/app/data/trading.db \
    TIINGO_SCHEDULER_ENABLED=false

WORKDIR /app/server

COPY --from=dependencies /app/server/node_modules ./node_modules
COPY server/ ./

RUN mkdir --parents /app/data \
  && chown --recursive node:node /app

USER node

EXPOSE 3002

HEALTHCHECK --interval=5s --timeout=5s --start-period=10s --retries=20 \
  CMD node -e "fetch('http://127.0.0.1:3002/api/health').then(response => { if (!response.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "index.js"]
