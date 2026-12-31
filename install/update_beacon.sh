#!/usr/bin/env bash
# Update Beacon from its source repository. Goes back to the previous version when the new one does not start.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=install/common.sh
. "$here/common.sh"

started=''
status_file="$HOME_DIR/updates/status.json"

write_status() { # state, message without quotes or backslashes
  local finished=null
  [ "$1" = running ] || finished="\"$(date -u +%FT%TZ)\""
  printf '{"state":"%s","startedAt":"%s","finishedAt":%s,"message":"%s"}\n' "$1" "$started" "$finished" "$2" > "$status_file.tmp"
  mv -f "$status_file.tmp" "$status_file"
}

fail() { write_status failed "$1"; die "$1"; }
source_git() { git -c safe.directory="$SOURCE_DIR" -C "$SOURCE_DIR" "$@"; }

update() {
  local before='' version data_copy="$HOME_DIR/updates/data-previous"
  started="$(date -u +%FT%TZ)"
  write_status running "Updating Beacon."
  say "Update started at $started"

  if [ -d "$SOURCE_DIR/.git" ] && command -v git >/dev/null; then
    [ -z "$(source_git status --porcelain --untracked-files=no)" ] || fail "The program files in $SOURCE_DIR were changed by hand. Undo the changes or reinstall with --upgrade."
    before="$(source_git rev-parse HEAD)"
    say "Downloading the newest version"
    source_git pull --ff-only || fail "The new version could not be downloaded. Beacon keeps running unchanged."
  else
    say "The program files are not a Git copy; rebuilding the installed version."
  fi
  version="$(tr -cd '0-9A-Za-z.+-' < "$SOURCE_DIR/VERSION")"

  docker tag "$IMAGE:local" "$IMAGE:previous" || fail "The current Beacon image was not found. Reinstall with --upgrade."
  install_host_files
  say "Building version $version"
  if ! compose build --pull; then
    undo_source "$before"
    docker tag "$IMAGE:previous" "$IMAGE:local"
    fail "Version $version could not be built. Beacon keeps running unchanged."
  fi

  # A newer version may convert the state files, so keep a copy that matches the old one.
  say "Restarting Beacon"
  compose stop admin
  rm -rf "$data_copy"
  cp -a "$HOME_DIR/data" "$data_copy"
  if compose up -d --no-build && wait_healthy 90; then
    write_status success "Beacon $version is running."
    say "Beacon $version is running."
    docker image prune -f >/dev/null 2>&1 || true
    if [ "$(free_space)" -lt 1500 ]; then clean_builds; fi
    return 0
  fi

  warn "Version $version did not start; going back."
  compose logs --tail 40 admin || true
  compose stop admin || true
  undo_source "$before"
  docker tag "$IMAGE:previous" "$IMAGE:local"
  rm -rf "$HOME_DIR/updates/data-failed"
  mv "$HOME_DIR/data" "$HOME_DIR/updates/data-failed"
  cp -a "$data_copy" "$HOME_DIR/data"
  compose up -d --no-build || true
  if wait_healthy 90; then fail "Version $version did not start. The previous version was put back."; fi
  fail "Version $version did not start and the previous one did not either. See: beacon logs"
}

undo_source() {
  [ -n "$1" ] || return 0
  source_git reset --hard --quiet "$1"
  install_host_files
}

main() {
  case "${1:-}" in
    -h|--help) echo "Usage: sudo beacon update"; exit 0 ;;
    ''|--requested) ;;
    *) die "unknown option: $1" ;;
  esac
  need_root
  need_installed
  # Removed first, or systemd would start this script again and again.
  rm -f "$HOME_DIR/update.requested"
  mkdir -p "$HOME_DIR/updates"
  take_lock
  update > >(tee "$HOME_DIR/updates/update.log") 2>&1
}

main "$@"
exit
