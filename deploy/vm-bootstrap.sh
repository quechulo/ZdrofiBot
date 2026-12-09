#!/usr/bin/env bash
# Sets up the VM made by gcp-setup.sh: Docker, the Ops Agent, a clock check,
# the boot service that reads the secrets and starts the stack, the nightly
# backup, and the zb and zdrofibot-compose commands. Run from the Mac; safe to
# run again after changing anything in deploy/vm/.
#
#   deploy/vm-bootstrap.sh <project>
#
# It copies deploy/vm/ as it is in this checkout, runs install.sh there as root,
# then deletes the copy.
set -euo pipefail

PROJECT=${1:?Usage: deploy/vm-bootstrap.sh <project>}
ZONE=europe-central2-a
VM=zdrofibot

cd "$(dirname "$0")/vm"
# COPYFILE_DISABLE: no macOS ._ files in the archive.
# shellcheck disable=SC2016 # the command runs, and expands, on the VM
COPYFILE_DISABLE=1 tar -czf - . |
  gcloud compute ssh "$VM" --project "$PROJECT" --zone "$ZONE" --tunnel-through-iap --command '
    set -e
    dir=$(mktemp -d)
    trap "rm -rf \"$dir\"" EXIT
    tar -xzf - -C "$dir" --warning=no-unknown-keyword
    sudo bash "$dir/install.sh"
  '
