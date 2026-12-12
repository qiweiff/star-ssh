#!/bin/sh
set -eu

mkdir -p /app/data/logs
chown -R appuser:appgroup /app/data
chmod -R u+rwX,g+rwX /app/data

exec su-exec appuser:appgroup /app/star-ssh-sync "$@"
