FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/
COPY packages/storage-sqlite/package.json packages/storage-sqlite/
COPY packages/server/package.json packages/server/
COPY packages/mcp-bridge/package.json packages/mcp-bridge/
COPY packages/cli/package.json packages/cli/

RUN npm ci

COPY packages ./packages
RUN npm run build --workspace=@synapse-mcp/core \
  && npm run build --workspace=@synapse-mcp/storage-sqlite \
  && npm run build --workspace=@synapse-mcp/server

FROM node:22-slim AS runtime

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/storage-sqlite/package.json packages/storage-sqlite/
COPY packages/server/package.json packages/server/
COPY packages/mcp-bridge/package.json packages/mcp-bridge/
COPY packages/cli/package.json packages/cli/

RUN npm ci --omit=dev

COPY --from=builder /app/packages/core/dist packages/core/dist
COPY --from=builder /app/packages/storage-sqlite/dist packages/storage-sqlite/dist
COPY --from=builder /app/packages/server/dist packages/server/dist
COPY packages/server/public packages/server/public

ENV SYNAPSE_HOST=0.0.0.0
ENV SYNAPSE_PORT=4747
ENV SYNAPSE_DB_PATH=/data/hub.db

VOLUME ["/data"]
EXPOSE 4747

CMD ["node", "packages/server/dist/bin.js"]
