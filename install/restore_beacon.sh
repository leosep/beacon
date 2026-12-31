#!/usr/bin/env bash
# Restore a backup of any size. The archive is checked before anything is replaced.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=install/common.sh
. "$here/common.sh"

main() {
  local file='' yes=0 name
  for argument in "$@"; do
    case "$argument" in
      -h|--help) echo "Usage: sudo beacon restore FILE.tar.gz [--yes]"; exit 0 ;;
      --yes) yes=1 ;;
      -*) die "unknown option: $argument" ;;
      *) file="$argument" ;;
    esac
  done
  need_root
  need_installed
  [ -n "$file" ] || die "name the backup file. Available: $(find "$HOME_DIR/backups" -maxdepth 1 -name '*.tar.gz' -printf '%f ')"
  [ -f "$file" ] || file="$HOME_DIR/backups/$file"
  [ -f "$file" ] || die "the backup file was not found."
  [ "$yes" -eq 1 ] || confirm "Replace the current state of Beacon with $(basename "$file")? Current files are kept in $HOME_DIR/restore-previous." || exit 1
  take_lock
  name="$(basename "$file")"
  if [ "$(readlink -f "$file")" != "$HOME_DIR/backups/$name" ]; then
    name="beacon-upload-$(date -u +%Y%m%d-%H%M%S).tar.gz"
    install -m 0600 "$file" "$HOME_DIR/backups/$name"
  fi
  trap 'compose up -d --no-build >/dev/null 2>&1 || warn "Beacon could not be started again. Try: beacon start"' EXIT
  compose stop admin
  compose run --rm --no-deps -T admin node server/src/maintenance.js restore "$name"
}

main "$@"
