#!/usr/bin/env bash
set -euo pipefail

[[ "$KEY_FILE" =~ ^[a-zA-Z0-9._/-]+\.json\.sops$ && "$KEY_FILE" != /* && "$KEY_FILE" != *..* ]]
[[ "$CALLER_WORKFLOW_SHA" =~ ^[a-f0-9]{40}$ && -n "$SOPS_AGE_KEY" ]]
case "$RUNNER_OS-$RUNNER_ARCH" in
  Linux-X64)
    platform=linux.amd64
    digest=e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b
    ;;
  Linux-ARM64)
    platform=linux.arm64
    digest=53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77
    ;;
  *)
    echo 'The SOPS credential loader requires a Linux x64 or ARM64 runner.' >&2
    exit 1
    ;;
esac

umask 077
directory="$(mktemp -d "$RUNNER_TEMP/review-sops.XXXXXXXX")"
trap 'rm -rf "$directory"' EXIT
(
  unset SOPS_AGE_KEY
  gh api -H 'Accept: application/vnd.github.raw+json' \
    "repos/$GITHUB_REPOSITORY/contents/$KEY_FILE?ref=$CALLER_WORKFLOW_SHA" > "$directory/key.json.sops"
  unset GH_TOKEN
  version=3.13.3
  curl --fail --silent --show-error --location --retry 2 --max-time 120 \
    "https://github.com/getsops/sops/releases/download/v$version/sops-v$version.$platform" -o "$directory/sops"
  printf '%s  %s\n' "$digest" "$directory/sops" | sha256sum --check --status
  chmod 0700 "$directory/sops"
)
unset GH_TOKEN
"$directory/sops" decrypt --input-type json --output-type json "$directory/key.json.sops" |
  jq -er '.OPENAI_API_KEY | select(type == "string" and test("^[A-Za-z0-9_-]+$"))' |
  (
    unset SOPS_AGE_KEY
    IFS= read -r token
    printf '::add-mask::%s\n' "$token"
    printf 'key=%s\n' "$token" >> "$GITHUB_OUTPUT"
  )
