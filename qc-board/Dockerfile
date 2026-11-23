# QC Board: クライアントをビルドし、Node 22 でサーバーを動かす 1 コンテナ構成
# ビルド: docker build -t qc-board .
# 実行:   docker run -p <ホストのポート>:3000 -v qc-data:/data qc-board   (実運用は deploy/docker-compose.yml を使う)
#         ホストのポートは決め打ちせず、~/.claude/PORTS.md の台帳から採番する。コンテナの中の 3000 は、コンテナの中だけの値(下の ENV PORT)
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.server.json tsconfig.build.json vite.config.ts ./
COPY client ./client
COPY shared ./shared
COPY server ./server
# 型検査は client と、server/src・shared だけ(server/test は scripts/ を読むが、ビルド段には scripts/ が無い。試験は CI の check ジョブが流す)
RUN npx tsc --noEmit -p tsconfig.json && npx tsc --noEmit -p tsconfig.build.json && npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    QC_HOST=0.0.0.0 \
    QC_DATA_DIR=/data \
    QC_BACKUP_DIR=/backups
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY tsconfig.json tsconfig.server.json ./
COPY shared ./shared
COPY server ./server
COPY scripts/backup.mjs ./scripts/
COPY config/README.md ./config/
RUN mkdir -p /data /backups && chown -R node:node /app /data /backups
USER node
EXPOSE 3000
VOLUME ["/data", "/backups"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1
CMD ["node", "node_modules/tsx/dist/cli.mjs", "server/src/index.ts"]
