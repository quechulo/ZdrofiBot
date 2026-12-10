#!/usr/bin/env bash
# One-time Google Cloud setup for the production VM. Run from the Mac, and read
# it first: it creates billed resources (about $35 a month for the VM, plus a
# few dollars for the IP, disk, KMS and backups).
#
#   deploy/gcp-setup.sh <project> <alert-email>
#
# The project must exist with billing enabled; a project of its own is best,
# since this creates a network, firewall rules and a service account in it.
# Safe to run again: everything that exists is left as it is. Run it once more
# after the first deploy, which adds the uptime check (it needs a live site).
#
# Secrets are generated or typed at a hidden prompt and go straight into Secret
# Manager. Nothing secret is printed.
set -euo pipefail

PROJECT=${1:?Usage: deploy/gcp-setup.sh <project> <alert-email>}
ALERT_EMAIL=${2:?Usage: deploy/gcp-setup.sh <project> <alert-email>}

REGION=europe-central2
ZONE=europe-central2-a
NAME=zdrofibot
VM=zdrofibot
NETWORK=zdrofibot
SUBNET_RANGE=10.10.0.0/24
SA="zdrofibot-vm@${PROJECT}.iam.gserviceaccount.com"
KEYRING=zdrofibot
KEY=secrets
BUCKET="${PROJECT}-zdrofibot-backups"
# Generated here; the bot token is typed in.
DB_SECRETS=(postgres-password migrator-db-password worker-db-password api-db-password)
TOKEN_SECRET=telegram-bot-token

g() { gcloud --project "$PROJECT" --quiet "$@"; }
exists() { "$@" >/dev/null 2>&1; }
step() { printf '\n== %s\n' "$*"; }
# IAM can take a few seconds to see a new service account.
retry() {
  local _
  for _ in 1 2 3 4 5 6; do
    if "$@" >/dev/null; then return 0; fi
    sleep 5
  done
  echo "Failed after retries: $*" >&2
  return 1
}

step "APIs"
g services enable compute.googleapis.com iap.googleapis.com cloudkms.googleapis.com \
  secretmanager.googleapis.com storage.googleapis.com monitoring.googleapis.com logging.googleapis.com

step "Service account for the VM"
exists g iam service-accounts describe "$SA" ||
  g iam service-accounts create zdrofibot-vm --display-name "zdrofibot VM"
# Logs and metrics from the Ops Agent (memory use decides whether e2-medium is enough).
for role in roles/logging.logWriter roles/monitoring.metricWriter; do
  retry g projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role "$role" --condition None
done

step "Network: 443 from anywhere, SSH only through IAP"
# A network of its own, so the default network's open SSH rule doesn't apply.
exists g compute networks describe "$NETWORK" ||
  g compute networks create "$NETWORK" --subnet-mode custom
exists g compute networks subnets describe "$NETWORK-$REGION" --region "$REGION" ||
  g compute networks subnets create "$NETWORK-$REGION" --network "$NETWORK" --region "$REGION" --range "$SUBNET_RANGE"
exists g compute firewall-rules describe "$NAME-https" ||
  g compute firewall-rules create "$NAME-https" --network "$NETWORK" --direction INGRESS \
    --allow tcp:443 --source-ranges 0.0.0.0/0 --target-tags "$NAME"
exists g compute firewall-rules describe "$NAME-iap-ssh" ||
  g compute firewall-rules create "$NAME-iap-ssh" --network "$NETWORK" --direction INGRESS \
    --allow tcp:22 --source-ranges 35.235.240.0/20 --target-tags "$NAME"

step "Static IP"
exists g compute addresses describe "$NAME-ip" --region "$REGION" ||
  g compute addresses create "$NAME-ip" --region "$REGION"
IP=$(g compute addresses describe "$NAME-ip" --region "$REGION" --format 'value(address)')
SITE_HOST="${IP//./-}.sslip.io"
echo "IP $IP, site https://$SITE_HOST"

step "KMS key that wraps every secret"
# Key rings can't be deleted, only left unused.
exists g kms keyrings describe "$KEYRING" --location "$REGION" ||
  g kms keyrings create "$KEYRING" --location "$REGION"
exists g kms keys describe "$KEY" --keyring "$KEYRING" --location "$REGION" ||
  g kms keys create "$KEY" --keyring "$KEYRING" --location "$REGION" --purpose encryption
KMS_KEY_NAME="projects/$PROJECT/locations/$REGION/keyRings/$KEYRING/cryptoKeys/$KEY"
retry g kms keys add-iam-policy-binding "$KEY" --keyring "$KEYRING" --location "$REGION" \
  --member "serviceAccount:$SA" --role roles/cloudkms.cryptoKeyEncrypterDecrypter

step "Secrets"
ensure_secret() {
  exists g secrets describe "$1" ||
    g secrets create "$1" --replication-policy user-managed --locations "$REGION"
  retry g secrets add-iam-policy-binding "$1" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor
}
has_version() {
  [ -n "$(g secrets versions list "$1" --filter 'state=ENABLED' --limit 1 --format 'value(name)' 2>/dev/null)" ]
}
for secret in "${DB_SECRETS[@]}"; do
  ensure_secret "$secret"
  if has_version "$secret"; then
    echo "$secret: kept"
  else
    # Hex, because the passwords go into connection URLs.
    openssl rand -hex 32 | tr -d '\n' | g secrets versions add "$secret" --data-file - >/dev/null
    echo "$secret: generated"
  fi
done
ensure_secret "$TOKEN_SECRET"
if has_version "$TOKEN_SECRET"; then
  echo "$TOKEN_SECRET: kept"
elif [ -t 0 ]; then
  echo "The production bot's token, from @BotFather (a new bot, not the development one)."
  printf 'Token (hidden, Enter to skip): '
  read -rs token
  echo
  if [ -n "$token" ]; then
    printf '%s' "$token" | g secrets versions add "$TOKEN_SECRET" --data-file - >/dev/null
    echo "$TOKEN_SECRET: stored"
  else
    echo "$TOKEN_SECRET: skipped. Run this script again to add it."
  fi
  unset token
else
  echo "$TOKEN_SECRET: no terminal for the prompt. Run this script again in a terminal to add it."
fi

step "Backup bucket: the VM can add dumps but not read or delete them"
if ! exists g storage buckets describe "gs://$BUCKET"; then
  g storage buckets create "gs://$BUCKET" --location "$REGION" \
    --uniform-bucket-level-access --public-access-prevention
fi
lifecycle=$(mktemp)
trap 'rm -f "$lifecycle"' EXIT
echo '{"rule": [{"action": {"type": "Delete"}, "condition": {"age": 30}}]}' >"$lifecycle"
g storage buckets update "gs://$BUCKET" --lifecycle-file "$lifecycle" >/dev/null
retry g storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectCreator

step "VM"
if exists g compute instances describe "$VM" --zone "$ZONE"; then
  echo "$VM: kept"
else
  # The VM reads the secrets as this service account, through the metadata
  # server. The scope is broad; what the VM may do is set by the roles above.
  g compute instances create "$VM" --zone "$ZONE" --machine-type e2-medium \
    --network-interface "subnet=$NETWORK-$REGION,address=$IP" \
    --image-family ubuntu-2404-lts-amd64 --image-project ubuntu-os-cloud \
    --boot-disk-size 30GB --boot-disk-type pd-balanced \
    --service-account "$SA" --scopes cloud-platform \
    --tags "$NAME" \
    --shielded-secure-boot --shielded-vtpm --shielded-integrity-monitoring \
    --deletion-protection \
    --metadata "enable-oslogin=TRUE,block-project-ssh-keys=TRUE,site-host=$SITE_HOST,kms-key-name=$KMS_KEY_NAME"
fi

step "Uptime check on /healthz, emailing $ALERT_EMAIL"
# A dead VM can't send its own Telegram alert, so Google checks from outside.
if ! curl -fsS --max-time 10 -o /dev/null "https://$SITE_HOST/healthz" 2>/dev/null; then
  echo "https://$SITE_HOST/healthz isn't answering yet. Run this script again after the first deploy to add the check."
else
  token=$(gcloud auth print-access-token)
  api="https://monitoring.googleapis.com/v3/projects/$PROJECT"
  channel=$(curl -fsS -H "Authorization: Bearer $token" "$api/notificationChannels" |
    jq -r --arg email "$ALERT_EMAIL" 'first(.notificationChannels[]? | select(.type == "email" and .labels.email_address == $email) | .name) // empty')
  if [ -z "$channel" ]; then
    channel=$(curl -fsS -H "Authorization: Bearer $token" -H "Content-Type: application/json" -X POST "$api/notificationChannels" \
      -d "$(jq -n --arg email "$ALERT_EMAIL" '{type: "email", displayName: "zdrofibot alerts", labels: {email_address: $email}}')" |
      jq -r .name)
  fi
  unset token
  check=$(g monitoring uptime list-configs --filter "displayName=\"$NAME healthz\"" --limit 1 --format 'value(name)')
  if [ -z "$check" ]; then
    g monitoring uptime create "$NAME healthz" --resource-type uptime-url \
      --resource-labels "host=$SITE_HOST,project_id=$PROJECT" \
      --protocol https --path /healthz --status-codes 200 --period 1 --timeout 10 >/dev/null
    check=$(g monitoring uptime list-configs --filter "displayName=\"$NAME healthz\"" --limit 1 --format 'value(name)')
  fi
  if [ -z "$(g monitoring policies list --filter "displayName=\"$NAME down\"" --format 'value(name)')" ]; then
    policy=$(mktemp)
    # Down for 5 minutes from more than one region, so a deploy or a single
    # checker's hiccup doesn't send mail.
    jq -n --arg check "${check##*/}" --arg channel "$channel" '{
      displayName: "zdrofibot down",
      combiner: "OR",
      notificationChannels: [$channel],
      documentation: {mimeType: "text/markdown", content: "/healthz failed: the VM, Caddy, the API or a worker heartbeat is down."},
      conditions: [{
        displayName: "/healthz failing",
        conditionThreshold: {
          filter: ("metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND resource.type=\"uptime_url\" AND metric.label.check_id=\"" + $check + "\""),
          aggregations: [{alignmentPeriod: "300s", perSeriesAligner: "ALIGN_NEXT_OLDER", crossSeriesReducer: "REDUCE_COUNT_FALSE", groupByFields: ["resource.label.host"]}],
          comparison: "COMPARISON_GT",
          thresholdValue: 1,
          duration: "300s",
          trigger: {count: 1}
        }
      }]
    }' >"$policy"
    g monitoring policies create --policy-from-file "$policy" >/dev/null
    rm -f "$policy"
  fi
  echo "Uptime check and alert in place."
fi

step "Done"
cat <<EOF
Site:         https://$SITE_HOST
KMS key:      $KMS_KEY_NAME
Backups:      gs://$BUCKET (kept 30 days)
SSH:          gcloud compute ssh $VM --project $PROJECT --zone $ZONE --tunnel-through-iap
Next:         deploy/vm-bootstrap.sh $PROJECT, then deploy/deploy.sh $PROJECT <ref>
              (once it's deployed, run this again for the uptime check)
EOF
