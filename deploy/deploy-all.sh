#!/bin/bash
# Routine production deploy, run ON the server from /opt/thewired.
#
# Pulls the images that .github/workflows/build-images.yml published from
# `main` and recreates whatever changed. It does NOT update
# docker-compose.prod.yml or .env — those live on the host and are edited by
# hand (docs/DEPLOY.md). `config` runs first so a missing required variable or
# a YAML slip fails here instead of half-way through a restart.
set -euo pipefail
cd /opt/thewired
docker compose -f docker-compose.prod.yml config > /dev/null
# The proxy's Caddyfile ships in its image. A host file mounted over it
# freezes the edge: every new proxy image is then pulled and changes nothing.
# Host-only sites go in caddy-sites/ instead (docs/DEPLOY.md, "Edge config").
# (Captured first: under pipefail, `grep -q` closing the pipe early can make
# the pipeline fail and skip this check.)
compose_json=$(docker compose -f docker-compose.prod.yml config --format json)
if grep -Eq '"target": ?"/etc/caddy/Caddyfile"' <<<"$compose_json"; then
  echo "deploy-all: docker-compose.prod.yml mounts a host file over the proxy's" >&2
  echo "  /etc/caddy/Caddyfile, so new proxy images would not change the edge." >&2
  echo "  Move host-only sites to caddy-sites/ (docs/DEPLOY.md, Edge config)." >&2
  exit 1
fi
docker compose -f docker-compose.prod.yml pull
docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps
