#!/bin/sh
# Container entry point.
# With a backup location, Litestream first restores the database if this
# machine's disk is empty (a new or replaced server), then runs the app and
# streams every change to the backup. Without one, the app runs unprotected.
set -e

# Hosting providers mount volumes owned by root; the app runs as "node".
mkdir -p "$DATA_DIR"
chown node:node "$DATA_DIR"

# `fly storage create` sets BUCKET_NAME; build the backup address from it.
if [ -z "$BACKUP_URL" ] && [ -n "$BUCKET_NAME" ]; then
  export BACKUP_URL="s3://$BUCKET_NAME/tandem.db?endpoint=fly.storage.tigris.dev&region=auto"
fi

if [ -n "$BACKUP_URL" ]; then
  exec su-exec node:node litestream replicate -config /app/deploy/litestream.yml -restore-if-db-not-exists -exec "node /app/server.js"
fi

echo "WARNING: no BACKUP_URL or BUCKET_NAME is set. The database is NOT backed up off this machine." >&2
exec su-exec node:node node /app/server.js
