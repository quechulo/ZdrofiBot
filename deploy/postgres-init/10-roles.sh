#!/bin/sh
# Runs once, as the superuser, when Postgres initialises an empty volume.
# Creates the roles in libs/db/src/roles.ts; `cli migrate` then grants their
# table access after every migration. To change a password later:
#   docker compose exec postgres psql -U postgres -c "ALTER ROLE zb_worker PASSWORD '...'"
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --set=db="$POSTGRES_DB" \
  --set=migrator_pw="$MIGRATOR_DB_PASSWORD" \
  --set=worker_pw="$WORKER_DB_PASSWORD" \
  --set=api_pw="$API_DB_PASSWORD" <<'SQL'
CREATE ROLE zb_migrator LOGIN PASSWORD :'migrator_pw';
CREATE ROLE zb_worker LOGIN PASSWORD :'worker_pw';
CREATE ROLE zb_api LOGIN CONNECTION LIMIT 10 PASSWORD :'api_pw';
-- For backups and looking around. No password, so only the socket inside this
-- container lets it in.
CREATE ROLE zb_readonly LOGIN;
GRANT pg_read_all_data TO zb_readonly;

-- The database's owner also owns its public schema, so only migrations can
-- create or change tables there.
ALTER DATABASE :"db" OWNER TO zb_migrator;
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO zb_worker, zb_api, zb_readonly;

-- pg-boss adds tables here as queues appear, so the worker owns this schema
-- instead of being allowed to create schemas.
CREATE SCHEMA pgboss AUTHORIZATION zb_worker;
SQL

# The superuser and zb_readonly never log in over the network, only through
# `docker compose exec postgres psql`. The first matching line wins.
hba="$PGDATA/pg_hba.conf"
{ echo "host all postgres,zb_readonly all reject"; cat "$hba"; } > "$hba.new"
mv "$hba.new" "$hba"
