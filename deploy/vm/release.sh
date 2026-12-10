#!/usr/bin/env bash
# The VM half of deploy.sh, run as root from the new release it just unpacked
# into /opt/zdrofibot/app.new:
#   release.sh <commit> [--force]
# Builds the images beside the running stack, then switches over and waits
# until the new workers are beating. Nothing running changes if the build fails.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run as root." >&2; exit 1; }
sha=${1:?Usage: release.sh <commit> [--force]}
force=${2:-}

root=/opt/zdrofibot
new=$root/app.new
app=$root/app
step() { printf '\n== %s\n' "$*"; }
started=$(date +%s)

# Refuses while a job fires within the window or is being sent: a restart then
# could delay or lose a booking. The check runs on the stack being replaced.
check_jobs() {
  if [ "$force" = --force ]; then
    echo "--force: jobs not checked."
    return
  fi
  if [ ! -f "$app/deploy/compose.yaml" ] || [ -z "$(zdrofibot-compose ps -q --status running postgres)" ]; then
    echo "Nothing running, so no job can fire."
    return
  fi
  local status=0
  zdrofibot-compose run --rm --no-deps -T session-worker node dist/cli.js jobs --due-within "$1" || status=$?
  case $status in
    0) ;;
    3)
      echo "Not deploying: the jobs above fire within $1 or are in progress. Try again after them." >&2
      exit 3
      ;;
    *)
      echo "Couldn't check the jobs (exit $status). Not deploying; --force skips the check." >&2
      exit 1
      ;;
  esac
}

step "Release ${sha:0:12}"
echo "$sha" >"$new/REVISION"
# Fresh, in case a secret changed since boot.
/usr/local/sbin/zdrofibot-env >/dev/null
# Building takes minutes of CPU, so leave room before any job.
check_jobs 30m

step "Build"
docker compose -f "$new/deploy/compose.yaml" --env-file /run/zdrofibot/env build

step "Switch"
check_jobs 10m
rm -rf "$root/app.prev"
if [ -d "$app" ]; then
  mv "$app" "$root/app.prev"
  kept="; the previous release, $(cat "$root/app.prev/REVISION" 2>/dev/null | cut -c1-12), is in $root/app.prev"
else
  kept=" (the first release)"
fi
mv "$new" "$app"
echo "$app is now ${sha:0:12}$kept."

step "Start"
# The first deploy starts the boot service; later ones find it active and
# recreate only what changed. migrate runs before the apps either way.
if ! systemctl start zdrofibot.service; then
  journalctl -u zdrofibot.service -n 40 --no-pager >&2
  exit 1
fi
zdrofibot-compose up -d --remove-orphans

step "Waiting for both workers to beat and /healthz to answer"
host=$(sed -n 's/^SITE_HOST=//p' /run/zdrofibot/env)
beats() {
  zdrofibot-compose exec -T postgres psql -U zb_readonly -d zdrofibot -Atc \
    "select count(distinct kind) from worker_heartbeats where beat_at > to_timestamp($started)" 2>/dev/null || echo 0
}
# The first deploy also waits for Let's Encrypt's certificate.
deadline=$((SECONDS + 300))
until [ "$(beats)" = 2 ] &&
  curl -fsS --max-time 5 -o /dev/null --resolve "$host:443:127.0.0.1" "https://$host/healthz" 2>/dev/null; do
  if [ $SECONDS -ge $deadline ]; then
    zdrofibot-compose ps -a >&2
    echo "Not healthy after 5 minutes. See zdrofibot-compose logs; deploy the previous commit to roll back." >&2
    exit 1
  fi
  sleep 5
done
echo "Both workers beat after the switch, and https://$host/healthz answers."

# A container that crashes restarts, which shows here as a change.
states() {
  local service
  for service in postgres fire-worker session-worker api caddy; do
    docker inspect -f "$service {{.State.Status}} {{.RestartCount}}" "$(zdrofibot-compose ps -q "$service")"
  done
}
before=$(states)
sleep 30
after=$(states)
if [ "$before" != "$after" ] || grep -qv ' running ' <<<"$after"; then
  printf 'Something restarted or stopped in 30 s:\n%s\n' "$after" >&2
  exit 1
fi
echo "Stable for 30 s."

step "Tidying up"
docker image prune -f | tail -n 1
echo "Deployed ${sha:0:12} in $(($(date +%s) - started)) s."
