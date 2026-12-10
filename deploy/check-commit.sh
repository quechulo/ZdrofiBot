#!/usr/bin/env bash
# Refuses a commit that holds secret-looking files or contents, before
# deploy.sh sends it to the VM:
#
#   deploy/check-commit.sh <commit>
#
# git archive sends only tracked files, so a secret gets out this way only if
# it was committed. If this fires, the secret is in git history too: rotate
# it, then remove it from history, not just from the next commit.
set -euo pipefail
commit=$(git rev-parse --verify --quiet "${1:?Usage: deploy/check-commit.sh <commit>}^{commit}") ||
  { echo "No commit $1." >&2; exit 1; }

# Paths: env files (the example aside), keys and certificates, cloud
# credentials, and the MVP's and recon's live session data.
bad_paths=$(git ls-tree -r --name-only "$commit" | grep -E \
  -e '(^|/)\.env(\.[^/]+)?$' \
  -e '\.(pem|key|p12|pfx|jks|keystore|kdbx)$' \
  -e '(^|/)id_(rsa|dsa|ecdsa|ed25519)$' \
  -e '(^|/)(credentials|application_default_credentials|client_secret[^/]*)\.json$' \
  -e '(^|/)\.(npmrc|netrc|pgpass)$' \
  -e '(^|/)\.state/' \
  -e '(^|/)recon/\.out/' \
  -e '(^|/)state-[^/]*\.json$' \
  -e '(^|/)profile-[^/]+/' |
  grep -v -E '(^|/)\.env\.example$' || true)

# Contents: private keys, Google service account keys, Telegram bot tokens.
bad_contents=$(git grep -I -l -E \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' \
  -e '"type": *"service_account"' \
  -e '[0-9]{6,}:AA[A-Za-z0-9_-]{30,}' \
  "$commit" -- . | sed "s/^$commit://" || true)

if [ -n "$bad_paths$bad_contents" ]; then
  echo "Not deploying: $(git rev-parse --short "$commit") holds what looks like secrets." >&2
  [ -z "$bad_paths" ] || while IFS= read -r path; do echo "  file:     $path"; done <<<"$bad_paths" >&2
  [ -z "$bad_contents" ] || while IFS= read -r path; do echo "  contents: $path"; done <<<"$bad_contents" >&2
  echo "If one is real, rotate it and remove it from git history." >&2
  exit 1
fi
