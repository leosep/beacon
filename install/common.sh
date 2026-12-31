# shellcheck shell=bash
# Shared by the Beacon host scripts. Sourced, never executed.
# The scripts that source this file use these names.
# shellcheck disable=SC2034
HOME_DIR=/opt/beacon
SOURCE_DIR="$HOME_DIR/source"
ENV_FILE="$HOME_DIR/.env"
COMPOSE_FILE="$HOME_DIR/compose.yaml"
CONTAINER=beacon_admin
IMAGE=beacon-admin
RADIO_CONF=/etc/modprobe.d/beacon-rtl-sdr.conf

free_space() { df -Pm /opt | awk 'NR == 2 {print $4}'; }
# Unused build cache and untagged images only: Docker recreates them when needed.
clean_builds() {
  docker image prune -f >/dev/null 2>&1 || true
  docker builder prune -f >/dev/null 2>&1 || true
}

say() { printf '==> %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() { printf 'Error: %s\n' "$*" >&2; exit 1; }

need_root() { [ "$(id -u)" -eq 0 ] || die "run this command as root, for example: sudo $0"; }
need_installed() { [ -f "$COMPOSE_FILE" ] && [ -f "$ENV_FILE" ] || die "Beacon is not installed in $HOME_DIR."; }
compose() { docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }

env_get() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# Replace or add one KEY=value line; the file stays readable by root only.
env_set() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$HOME_DIR/.env.XXXXXX")"
  chmod 600 "$tmp"
  if [ -f "$ENV_FILE" ]; then grep -v "^$key=" "$ENV_FILE" > "$tmp" || true; fi
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv -f "$tmp" "$ENV_FILE"
}

# Twelve characters without look-alikes, for example K7PM-3XQH-W9TB.
new_setup_code() {
  local raw=''
  while [ "${#raw}" -lt 12 ]; do
    raw="$raw$(head -c 64 /dev/urandom | LC_ALL=C tr -dc 'ABCDEFGHJKMNPQRTUVWXYZ346789')"
  done
  printf '%s-%s-%s\n' "${raw:0:4}" "${raw:4:4}" "${raw:8:4}"
}

health_url() {
  local scheme=http bind
  [ -z "$(env_get BEACON_TLS_CERT)" ] || scheme=https
  bind="$(env_get BEACON_BIND)"
  case "$bind" in ''|0.0.0.0) bind=127.0.0.1 ;; esac
  printf '%s://%s:%s/api/health\n' "$scheme" "$bind" "$(env_get BEACON_PORT)"
}

wait_healthy() {
  local url tries="${1:-90}"
  url="$(health_url)"
  while [ "$tries" -gt 0 ]; do
    if curl -fsSk --max-time 5 "$url" >/dev/null 2>&1; then return 0; fi
    tries=$((tries - 1))
    sleep 2
  done
  return 1
}

confirm() {
  local answer=''
  [ -t 0 ] || die "confirmation needed; run again with --yes."
  read -r -p "$1 [y/N] " answer
  case "$answer" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# Updates, backups and restores must never overlap.
take_lock() {
  exec 9>"$HOME_DIR/.maintenance.lock"
  flock -n 9 || die "another Beacon maintenance task is running."
}

install_host_files() {
  install -m 0644 "$SOURCE_DIR/deploy/compose.yaml" "$COMPOSE_FILE"
  ln -sfn "$SOURCE_DIR/install/beacon" /usr/local/bin/beacon
  if [ -d /run/systemd/system ]; then
    install -m 0644 "$SOURCE_DIR/deploy/beacon-update.path" "$SOURCE_DIR/deploy/beacon-update.service" /etc/systemd/system/
    systemctl daemon-reload
    systemctl enable --now beacon-update.path >/dev/null
  else
    warn "systemd was not found. Updates requested in the browser must be started with: beacon update"
  fi
}
