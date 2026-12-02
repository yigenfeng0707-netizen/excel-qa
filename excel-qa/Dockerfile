# excel-qa 一体化服务镜像
# 构建上下文: excel-qa/   用法: docker build -t excel-qa . （在 excel-qa 目录下）

FROM node:22-alpine

WORKDIR /app

# 仅复制运行所需文件（.dockerignore 进一步缩减构建上下文）
COPY package.json ./
COPY server/ ./server/
COPY public/ ./public/

# 非 root 用户运行
RUN addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1

CMD ["node", "server/server.js"]
