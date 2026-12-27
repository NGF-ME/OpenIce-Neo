FROM node:24-slim

# 容器里必须监听 0.0.0.0，端口映射才进得来。对外映射到哪里由 compose.yaml 决定，默认只有本机能访问。
ENV NODE_ENV=production \
    OPENICE_HOST=0.0.0.0 \
    OPENICE_PORT=3000 \
    OPENICE_API_PORT=3001 \
    OPENICE_DATA_DIR=/app/data \
    OPENICE_SECRETS_DIR=/app/secrets

WORKDIR /app
COPY package.json LICENSE NOTICE ./
COPY src ./src
COPY public ./public
COPY scripts ./scripts
COPY examples ./examples
COPY docs/API.md ./docs/API.md

# 新建的卷会沿用 data 和 secrets 的归属和权限，所以不用 root 也能写。
RUN mkdir -p data secrets backups && chown node:node data secrets backups && chmod 700 data secrets backups
USER node

EXPOSE 3000 3001

# 首页在“设置中”和“已完成”两种状态下都返回 200。这里不检查模型服务：它出故障时，重启容器没有用。
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.OPENICE_PORT + '/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "src/server.mjs"]
