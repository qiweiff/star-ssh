#!/bin/sh
set -eu

umask 077
mkdir -p /app/data
chown appuser:appgroup /app/data

exec su-exec appuser:appgroup /app/star-ssh-sync "$@"
