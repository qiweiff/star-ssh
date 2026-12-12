#!/usr/bin/env bash
set -euo pipefail

version=$1
shift
[[ $# -gt 0 && "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
[[ "$STAR_SSH_UPDATER_PUBKEY" =~ ^[A-Za-z0-9+/]+=*$ ]]

work=$(mktemp -d)
trap 'rm -f -- "$work/key.pub" "$work/signature"; rmdir -- "$work"' EXIT
printf '%s' "$STAR_SSH_UPDATER_PUBKEY" | base64 --decode > "$work/key.pub"
for file in "$@"; do
  base64 --decode "$file.sig" > "$work/signature"
  minisign -Vm "$file" -p "$work/key.pub" -x "$work/signature" -q
  # The trusted comment is authenticated by Minisign and contains tab-separated fields.
  sed -n '3p' "$work/signature" | tr '\t' '\n' | grep -Fxq "version:$version"
done
