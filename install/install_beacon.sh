#!/usr/bin/env bash
# Install Beacon, or reinstall it over an existing copy with --upgrade.
set -euo pipefail
repo="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
# shellcheck source=install/common.sh
. "$repo/install/common.sh"

usage() {
  cat <<'TEXT'
Usage: sudo bash install/install_beacon.sh [options]

  --profile pi3|pi4|generic  Choose the resource limits (default: detected)
  --port NUMBER              Web port (default: 8080)
  --bind ADDRESS             Listen on one address only (default: all)
  --swap                     Create a 2 GB swap file when the system has no swap
  --install-docker           Install Docker with the official script when it is missing
  --upgrade                  Replace the program files of an existing installation
  --help                     Show this help
TEXT
}

detect_profile() {
  local model='' memory
  [ ! -r /proc/device-tree/model ] || model="$(tr -d '\0' < /proc/device-tree/model)"
  memory="$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)"
  case "$model" in
    *'Raspberry Pi 3'*|*'Compute Module 3'*|*'Zero 2'*) echo pi3; return ;;
    *'Raspberry Pi 4'*|*'Compute Module 4'*) echo pi4; return ;;
  esac
  if [ "$memory" -lt 1200 ]; then echo pi3; else echo generic; fi
}

create_swap() {
  local file=/swapfile-beacon
  if [ "$(awk 'NR > 1' /proc/swaps | wc -l)" -gt 0 ]; then say "Swap is already active."; return; fi
  [ ! -e "$file" ] || die "$file exists but is not in use. Check it and remove it first."
  say "Creating a 2 GB swap file"
  (umask 077 && dd if=/dev/zero of="$file" bs=1M count=2048 status=none)
  mkswap "$file" >/dev/null
  swapon "$file"
  grep -q "^$file " /etc/fstab || printf '%s none swap sw 0 0\n' "$file" >> /etc/fstab
}

copy_source() {
  local staging="$HOME_DIR/.source-new"
  [ "$repo" != "$SOURCE_DIR" ] || return 0
  say "Copying program files to $SOURCE_DIR"
  rm -rf "$staging"
  mkdir -p "$staging"
  tar -C "$repo" --exclude=./var --exclude=./node_modules --exclude=./.env -cf - . | tar -C "$staging" -xf -
  chown -R root:root "$staging"
  chmod -R go-w "$staging"
  find "$staging/install" -type f -exec chmod 0755 {} +
  rm -rf "$SOURCE_DIR"
  mv "$staging" "$SOURCE_DIR"
}

main() {
  local profile='' port='' bind='' swap=0 upgrade=0 get_docker=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --profile) profile="${2:-}"; shift 2 || die "--profile needs a value." ;;
      --port) port="${2:-}"; shift 2 || die "--port needs a value." ;;
      --bind) bind="${2:-}"; shift 2 || die "--bind needs a value." ;;
      --swap) swap=1; shift ;;
      --install-docker) get_docker=1; shift ;;
      --upgrade) upgrade=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) usage >&2; die "unknown option: $1" ;;
    esac
  done
  case "$profile" in ''|pi3|pi4|generic) ;; *) die "--profile must be pi3, pi4 or generic." ;; esac
  if [ -n "$port" ]; then
    [[ "$port" =~ ^[0-9]{1,5}$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || die "--port must be between 1 and 65535."
  fi
  [ -z "$bind" ] || [[ "$bind" =~ ^[0-9.]+$ ]] || die "--bind must be an IPv4 address."

  need_root
  case "$(uname -m)" in
    aarch64|arm64|x86_64) ;;
    *) die "Beacon needs a 64-bit system; this one reports $(uname -m). On a Raspberry Pi 3 or 4, install the 64-bit Raspberry Pi OS." ;;
  esac
  if [ "$(getconf LONG_BIT)" != 64 ]; then die "The operating system is 32-bit. Install the 64-bit Raspberry Pi OS."; fi
  for tool in curl tar flock awk; do command -v "$tool" >/dev/null || die "$tool is missing. Install it first, for example: apt-get install curl tar util-linux gawk"; done
  if [ -f "$ENV_FILE" ] && [ "$upgrade" -eq 0 ]; then die "Beacon is already installed. Use --upgrade to replace its program files; your content is kept."; fi

  # Debian removes an empty /opt together with the last package that used it.
  mkdir -p /opt
  # An upgrade reuses most of the image that is already there.
  local free_mb need_mb=3000
  [ "$upgrade" -eq 0 ] || need_mb=1000
  free_mb="$(free_space)"
  if [ "$upgrade" -eq 1 ] && [ "$free_mb" -lt "$need_mb" ]; then
    say "Removing leftovers of earlier builds to free space"
    clean_builds
    free_mb="$(free_space)"
  fi
  [ "$free_mb" -ge "$need_mb" ] || die "At least ${need_mb} MB of free space are needed in /opt; ${free_mb} MB are available."

  [ "$swap" -eq 0 ] || create_swap

  if ! command -v docker >/dev/null; then
    [ "$get_docker" -eq 1 ] || die "Docker is missing. Install it from https://docs.docker.com/engine/install/ or run this script again with --install-docker."
    say "Downloading and running Docker's official installation script (https://get.docker.com)"
    local script
    script="$(mktemp)"
    curl -fsSL https://get.docker.com -o "$script"
    sh "$script"
    rm -f "$script"
  fi
  docker info >/dev/null 2>&1 || die "Docker is installed but not running. Try: systemctl start docker"
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing. Install the docker-compose-plugin package."

  [ -n "$profile" ] || profile="$( [ -f "$ENV_FILE" ] && env_get BEACON_PROFILE || true )"
  [ -n "$profile" ] || profile="$(detect_profile)"
  say "Profile: $profile"

  mkdir -p "$HOME_DIR"
  take_lock
  mkdir -p "$HOME_DIR"/{data,storage,backups,updates}
  # Apps run under other user ids and only need to pass through these folders.
  chmod 0755 "$HOME_DIR" "$HOME_DIR/storage"
  chmod 0700 "$HOME_DIR/data" "$HOME_DIR/backups" "$HOME_DIR/updates"
  copy_source

  local memory cpus threads
  case "$profile" in
    pi3) memory=320m cpus=1.0 threads=1 ;;
    pi4) memory=512m cpus=1.5 threads=2 ;;
    *) memory=1g cpus=2.0 threads=2 ;;
  esac
  # Docker refuses a limit above the number of processors.
  [ "$(nproc)" -ge 2 ] || cpus=1.0
  env_set BEACON_PROFILE "$profile"
  env_set BEACON_ADMIN_MEM_LIMIT "$memory"
  env_set BEACON_ADMIN_CPUS_LIMIT "$cpus"
  env_set BEACON_MAP_THREADS "$threads"
  env_set BEACON_JOBS_CONCURRENCY 2
  if [ -n "$port" ] || [ -z "$(env_get BEACON_PORT)" ]; then env_set BEACON_PORT "${port:-8080}"; fi
  [ -z "$bind" ] || env_set BEACON_BIND "$bind"
  if [ -z "$(env_get TZ)" ]; then env_set TZ "$(timedatectl show -p Timezone --value 2>/dev/null || echo UTC)"; fi
  [ -n "$(env_get BEACON_SETUP_CODE)" ] || env_set BEACON_SETUP_CODE "$(new_setup_code)"
  grep -q '^BEACON_UPDATE_MANIFEST_URL=' "$ENV_FILE" || env_set BEACON_UPDATE_MANIFEST_URL https://raw.githubusercontent.com/leosep/beacon/main/release.json

  docker network inspect beacon >/dev/null 2>&1 || docker network create beacon >/dev/null
  install_host_files

  say "Building Beacon. This can take 10 to 20 minutes on a Raspberry Pi."
  compose build --pull
  say "Starting Beacon"
  compose up -d --no-build
  if ! wait_healthy 90; then
    compose logs --tail 40 admin >&2 || true
    die "Beacon did not start. The last log lines are shown above."
  fi
  # The image of the previous version has lost its name and is not needed any more.
  [ "$upgrade" -eq 0 ] || docker image prune -f >/dev/null 2>&1 || true

  local docker_info
  docker_info="$(docker info 2>&1 || true)"
  if [[ "${docker_info,,}" == *'no memory limit support'* ]]; then
    warn "memory limits are off. On Raspberry Pi OS add 'cgroup_enable=memory cgroup_memory=1' to /boot/firmware/cmdline.txt and restart."
  fi
  local address scheme=http
  address="$(hostname -I 2>/dev/null | awk '{print $1}')"
  [ -z "$(env_get BEACON_TLS_CERT)" ] || scheme=https
  printf '\nBeacon is running.\n\n  Open:        %s://%s:%s\n' "$scheme" "${address:-<this device>}" "$(env_get BEACON_PORT)"
  if [ ! -f "$HOME_DIR/data/auth.json" ] || ! grep -q '"hash"' "$HOME_DIR/data/auth.json"; then
    printf '  Setup code:  %s\n' "$(env_get BEACON_SETUP_CODE)"
  fi
  printf '\nManage it on this device with: sudo beacon --help\n'
}

main "$@"
