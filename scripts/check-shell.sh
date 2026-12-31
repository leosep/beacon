#!/usr/bin/env bash
# Syntax check for every shell script; adds shellcheck when it is installed.
set -euo pipefail
cd "$(dirname "$0")/.."
files=(install/*.sh install/beacon scripts/*.sh)
for file in "${files[@]}"; do bash -n "$file"; done
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -x "${files[@]}"
else
  echo "shellcheck is not installed; only syntax was checked."
fi
echo "Checked ${#files[@]} shell scripts."
