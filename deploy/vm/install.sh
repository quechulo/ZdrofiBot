#!/usr/bin/env bash
# Sets up the VM, as root. deploy/vm-bootstrap.sh copies this folder over and
# runs it; it's safe to run again. It doesn't start the app: deploy.sh does.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run as root." >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
export DEBIAN_FRONTEND=noninteractive
step() { printf '\n== %s\n' "$*"; }
installed() { [ "$(dpkg-query -W -f '${Status}' "$1" 2>/dev/null)" = "install ok installed" ]; }
# shellcheck source=/dev/null
codename=$(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")

step "Docker Engine, from Docker's repository"
install -m 0755 -d /etc/apt/keyrings
if ! installed docker-ce; then
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $codename stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update -q
  # Installed once, never upgraded here: an upgrade restarts Docker. Upgrade by
  # hand, away from any job.
  apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
# Containers keep running while Docker itself restarts, as in an upgrade.
daemon='{ "live-restore": true }'
if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$daemon" ]; then
  echo "$daemon" >/etc/docker/daemon.json
  systemctl reload docker
fi
docker version --format 'Docker {{.Server.Version}}'
docker compose version

step "Google Cloud Ops Agent: memory, CPU and disk use, and system logs"
if ! installed google-cloud-ops-agent; then
  curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg -o /etc/apt/keyrings/google-cloud-ops-agent.asc
  echo "deb [signed-by=/etc/apt/keyrings/google-cloud-ops-agent.asc] https://packages.cloud.google.com/apt google-cloud-ops-agent-$codename-2 main" \
    >/etc/apt/sources.list.d/google-cloud-ops-agent.list
  apt-get update -q
  apt-get install -y -q google-cloud-ops-agent
fi
installed jq || apt-get install -y -q jq
systemctl is-active google-cloud-ops-agent

step "Clock: chrony, from Google's metadata server"
# The fire worker sends at T to the millisecond, so the clock must be right.
# "^*" marks the source chrony is synced to.
synced() { [[ "$(chronyc -n sources 2>/dev/null)" =~ \^\*\ +169\.254\.169\.254 ]]; }
for _ in $(seq 30); do
  synced && break
  sleep 1
done
if ! synced; then
  chronyc -n sources >&2
  echo "chrony isn't synced to metadata.google.internal." >&2
  exit 1
fi
chronyc tracking | grep -E '^(Reference ID|System time|Last offset)'

step "zdrofibot: env, compose wrapper, CLI, boot service and nightly backup"
install -d -m 0755 /opt/zdrofibot
install -m 0755 "$here/zdrofibot-env" "$here/zdrofibot-backup" /usr/local/sbin/
install -m 0755 "$here/zdrofibot-compose" "$here/zb" /usr/local/bin/
install -m 0644 "$here/zdrofibot.service" "$here/zdrofibot-backup.service" "$here/zdrofibot-backup.timer" /etc/systemd/system/
systemctl daemon-reload
# Starts the app at boot once deploy.sh has put it in /opt/zdrofibot/app.
systemctl enable zdrofibot.service
systemctl enable --now zdrofibot-backup.timer
systemctl list-timers zdrofibot-backup.timer --no-pager

step "Secrets: can the VM read them?"
/usr/local/sbin/zdrofibot-env

step "Done"
echo "Next: deploy/deploy.sh <ref> from the Mac (M6.3 step 3)."
