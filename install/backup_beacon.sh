#!/usr/bin/env bash
# Create a backup while Beacon is stopped, so that nothing changes halfway.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=install/common.sh
. "$here/common.sh"

main() {
  local -a options=()
  case "${1:-}" in
    -h|--help) echo "Usage: sudo beacon backup [--full]    --full also includes the library, maps and app data"; exit 0 ;;
    --full) options=(--full) ;;
    '') ;;
    *) die "unknown option: $1" ;;
  esac
  need_root
  need_installed
  take_lock
  trap 'compose up -d --no-build >/dev/null 2>&1 || warn "Beacon could not be started again. Try: beacon start"' EXIT
  compose stop admin
  compose run --rm --no-deps -T admin node server/src/maintenance.js backup "${options[@]}"
  echo "Saved in $HOME_DIR/backups. Backups contain private data: keep copies on another disk, in a safe place."
}

main "$@"
