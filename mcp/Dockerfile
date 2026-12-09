# EMA AppHub · servidor MCP (contexto de build: raíz del repositorio)
# Misma versión de Node que backend/Dockerfile y frontend/Dockerfile: cambiarlas juntas
FROM node:24-alpine
RUN apk add --no-cache tini tzdata wget
WORKDIR /app
COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY mcp/server.mjs mcp/oauth.mjs ./
# Guías que entrega la herramienta "guia"
COPY docs ./docs
ENV NODE_ENV=production \
    MCP_TRANSPORT=http \
    PORT=3000 \
    APPHUB_DOCS_DIR=/app/docs \
    TZ=America/Argentina/Buenos_Aires
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/mcp/health >/dev/null || exit 1
USER node
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.mjs"]
