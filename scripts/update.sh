#!/usr/bin/env bash
# Actualiza EMA AppHub a la última versión del repositorio (las migraciones se aplican al iniciar)
set -euo pipefail
cd "$(dirname "$0")/.."
./scripts/backup-platform.sh
git pull --ff-only
# Conector MCP por usuario: las instalaciones anteriores no tienen la clave interna; se genera una sola vez
if [ -f .env ] && ! grep -Eq '^MCP_INTERNAL_KEY=.+' .env && command -v openssl >/dev/null; then
  sed -i '/^MCP_INTERNAL_KEY=/d' .env
  printf '\n# Clave interna entre el backend y el servicio "mcp" (conector MCP por usuario)\nMCP_INTERNAL_KEY=%s\n' "$(openssl rand -hex 32)" >> .env
  echo "✔ Se agregó MCP_INTERNAL_KEY a .env (conector MCP por usuario)"
fi
docker compose build --pull
docker compose up -d
docker image prune -f >/dev/null
echo "✔ Plataforma actualizada"
