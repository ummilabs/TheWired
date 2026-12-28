#!/usr/bin/env bash
# Starts the Postgres a test job uses, on localhost:5432, and waits until it
# takes connections.
#
#   tools/ci/start-postgres.sh <database>
#
# Not a `services:` container: that is pulled from one registry, before any
# step runs, and registries refuse anonymous pulls from shared runners now and
# then ("429", "Data limit exceeded"), which fails the job before a test has
# run. These are three mirrors of the same official image, tried in turn.
set -euo pipefail

database="${1:?usage: start-postgres.sh <database>}"
images=(
  public.ecr.aws/docker/library/postgres:16-alpine
  mirror.gcr.io/library/postgres:16-alpine
  docker.io/library/postgres:16-alpine
)

pulled=""
for attempt in 1 2 3; do
  for image in "${images[@]}"; do
    if docker pull --quiet "$image"; then
      pulled="$image"
      break 2
    fi
    echo "::warning::could not pull $image (attempt $attempt)"
  done
  sleep $((attempt * 10))
done
if [ -z "$pulled" ]; then
  echo "::error::no registry served the Postgres image"
  exit 1
fi

# Without a password: it holds nothing, lives for one job, and only this
# machine can reach it. A password in a connection string is ignored.
docker run --detach --name postgres --publish 127.0.0.1:5432:5432 \
  --env POSTGRES_USER=thewired \
  --env POSTGRES_HOST_AUTH_METHOD=trust \
  --env POSTGRES_DB="$database" \
  "$pulled" > /dev/null

# Asked over TCP: while the image creates the database it runs a temporary
# server that listens on the Unix socket only, and that one is about to stop.
for _ in $(seq 60); do
  if docker exec postgres pg_isready --quiet --host 127.0.0.1 --username thewired --dbname "$database"; then
    echo "Postgres is ready ($pulled)"
    exit 0
  fi
  sleep 1
done
echo "::error::Postgres did not become ready"
docker logs postgres
exit 1
