#!/bin/sh
# Writes deploy/.env.local for compose.local.yaml: a random password for each
# database role. Gitignored, readable only by you, and never overwritten, since
# the passwords are fixed into the database volume on its first start.
set -eu
file="$(dirname "$0")/.env.local"
if [ -e "$file" ]; then
  echo "$file already exists; keeping it."
  exit 0
fi
umask 077
{
  for name in POSTGRES_PASSWORD MIGRATOR_DB_PASSWORD WORKER_DB_PASSWORD API_DB_PASSWORD; do
    echo "$name=$(openssl rand -hex 32)"
  done
  echo "SITE_HOST=localhost"
} > "$file"
echo "Wrote $file."
