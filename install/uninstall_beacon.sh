#!/usr/bin/env bash
# Remove Beacon. Content, settings and backups are kept unless --purge is given.
set -euo pipefail
here="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
# shellcheck source=install/common.sh
. "$here/common.sh"

main() {
  local purge=0 yes=0
  for argument in "$@"; do
    case "$argument" in
      -h|--help) echo "Usage: sudo beacon uninstall [--purge] [--yes]    --purge also deletes all content, settings and backups in $HOME_DIR"; exit 0 ;;
      --purge) purge=1 ;;
      --yes) yes=1 ;;
      *) die "unknown option: $argument" ;;
    esac
  done
  need_root
  [ -d "$HOME_DIR" ] || die "Beacon is not installed in $HOME_DIR."
  if [ "$yes" -eq 0 ]; then
    if [ "$purge" -eq 1 ]; then confirm "Delete Beacon AND everything in $HOME_DIR, including the library, documents and backups? This cannot be undone." || exit 1
    else confirm "Remove Beacon and its app containers? Everything in $HOME_DIR/data, storage and backups is kept." || exit 1; fi
  fi
  take_lock

  if [ -d /run/systemd/system ]; then
    systemctl disable --now beacon-update.path >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/beacon-update.path /etc/systemd/system/beacon-update.service
    systemctl daemon-reload
  fi
  local -a containers=()
  # The label is set by Beacon on every app it creates.
  mapfile -t containers < <(docker ps -aq --filter label=beacon.managed=true)
  [ "${#containers[@]}" -eq 0 ] || docker rm -f "${containers[@]}" >/dev/null
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker network rm beacon >/dev/null 2>&1 || true
  docker image rm "$IMAGE:local" "$IMAGE:previous" >/dev/null 2>&1 || true
  rm -f /usr/local/bin/beacon "$RADIO_CONF"

  if [ "$purge" -eq 1 ]; then
    rm -rf "$HOME_DIR"
    echo "Beacon and all of its data were removed."
  else
    rm -rf "$SOURCE_DIR" "$COMPOSE_FILE" "$ENV_FILE"
    echo "Beacon was removed. Your content is still in $HOME_DIR; installing again picks it up."
  fi
}

main "$@"
exit
