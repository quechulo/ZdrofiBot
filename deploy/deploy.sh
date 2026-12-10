#!/usr/bin/env bash
# Deploys a commit to the VM, from the Mac:
#
#   deploy/deploy.sh <project> <ref> [--force]
#
# Sends `git archive <ref>` over IAP SSH (the VM needs no git or credentials),
# then deploy/vm/release.sh from that commit builds on the VM, which is amd64,
# switches over and waits until the new workers are running. Only committed
# files are sent. It refuses while a job fires within 30 minutes or is being
# sent (10 minutes at the switch); --force skips that check, so don't.
# Roll back by deploying an older commit, as long as it has the same
# migrations: migrations only go forward.
set -euo pipefail

PROJECT=${1:?Usage: deploy/deploy.sh <project> <ref> [--force]}
REF=${2:?Usage: deploy/deploy.sh <project> <ref> [--force]}
FORCE=${3:-}
case $FORCE in "" | --force) ;; *) echo "Unknown option $FORCE" >&2; exit 2 ;; esac
ZONE=europe-central2-a
REGION=europe-central2
VM=zdrofibot

cd "$(dirname "$0")/.."
sha=$(git rev-parse --verify --quiet "$REF^{commit}") || { echo "No commit $REF." >&2; exit 1; }
git cat-file -e "$sha:deploy/vm/release.sh" 2>/dev/null ||
  { echo "$REF has no deploy/vm/release.sh, so it can't be deployed this way." >&2; exit 1; }
deploy/check-commit.sh "$sha"
echo "Deploying $(git log -1 --format='%h %s' "$sha")"
[ -z "$(git status --porcelain)" ] || echo "(Uncommitted changes here aren't deployed.)"

# One deploy at a time; the new release goes beside the running one.
# shellcheck disable=SC2016 # expanded on the VM
remote='sudo flock -n -E 75 /run/zdrofibot-deploy.lock bash -c "
  set -e
  rm -rf /opt/zdrofibot/app.new
  install -d -m 0755 /opt/zdrofibot/app.new
  tar -xzf - -C /opt/zdrofibot/app.new --no-same-owner
  exec bash /opt/zdrofibot/app.new/deploy/vm/release.sh '"$sha $FORCE"'
" || { status=$?; [ $status -ne 75 ] || echo "Another deploy is running." >&2; exit $status; }'

git archive --format=tar.gz "$sha" |
  gcloud compute ssh "$VM" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap --command "$remote"

# From outside too: the firewall, the certificate and the public address.
ip=$(gcloud compute addresses describe "$VM-ip" --project "$PROJECT" --region "$REGION" --format 'value(address)')
url="https://${ip//./-}.sslip.io/healthz"
curl -fsS --max-time 10 "$url" >/dev/null && echo "$url answers from here too."
