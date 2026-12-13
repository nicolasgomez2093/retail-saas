#!/bin/bash
# Publishes the committed HEAD's web app at a second address that uses the same API and database.
# It does not touch the API, the database or the main site.
# Usage: DEPLOY_HOST=root@203.0.113.10 PREVIEW_HOST=retail2.example.com infra/production/deploy-preview.sh
set -euo pipefail
host=${DEPLOY_HOST:?set DEPLOY_HOST, for example root@203.0.113.10}
preview=${PREVIEW_HOST:?set PREVIEW_HOST, for example retail2.example.com}
[[ $preview =~ ^[a-z0-9.-]+$ ]] || { echo "PREVIEW_HOST no es un nombre de dominio válido." >&2; exit 1; }
name=${preview%%.*}
root=$(git rev-parse --show-toplevel)
cd "$root"
if [ -n "$(git status --porcelain)" ]; then
  echo "Hay cambios sin commit: se publica solo lo commiteado." >&2
  exit 1
fi
revision=$(git rev-parse --short HEAD)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git archive HEAD apps/web infra/production/preview.caddy | tar -x -C "$work"
(cd "$work/apps/web" && npm ci --no-audit --no-fund --silent && npm run build --silent)
echo "$revision" > "$work/apps/web/dist/REVISION"
sed -e "s/__HOST__/$preview/g" -e "s/__NAME__/$name/g" "$work/infra/production/preview.caddy" > "$work/$name.caddy"
ssh "$host" "grep -q '^EXTRA_WEB_ORIGINS=.*https://$preview' /opt/retail/app/infra/production/.env" || {
  echo "Falta https://$preview en EXTRA_WEB_ORIGINS del .env del servidor (y volver a desplegar la API)." >&2
  exit 1
}
rsync -az --delete "$work/apps/web/dist/" "$host:/opt/caddy-sites/$name/"
rsync -az "$work/$name.caddy" "$host:/opt/caddy-sites/$name.caddy"
ssh "$host" 'docker exec retail-web-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile'
echo "Publicado $revision en https://$preview"
