#!/usr/bin/env bash
# On-demand installer & extractor for Antigravity `language_server` and `agy` CLI
# on Linux (tar.gz) and macOS (dmg). Idempotent: exits immediately when both
# binaries are already present unless --force is passed.

set -euo pipefail

ANTIGRAVITY_DOWNLOAD_PAGE="https://antigravity.google/download"
AGY_CLI_INSTALL_URL="https://antigravity.google/cli/install.sh"
FALLBACK_HUB_BASE="https://storage.googleapis.com/antigravity-public/antigravity-hub/2.39.0-6460267027103744"

CHECK_ONLY=0
INSTALL_LS=1
INSTALL_AGY=1
FORCE=0
QUIET=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check-only) CHECK_ONLY=1 ;;
    --ls-only) INSTALL_LS=1; INSTALL_AGY=0 ;;
    --agy-only) INSTALL_LS=0; INSTALL_AGY=1 ;;
    --force) FORCE=1 ;;
    --quiet) QUIET=1 ;;
    -h|--help)
      echo "Usage: $0 [--check-only] [--ls-only | --agy-only] [--force] [--quiet]"
      exit 0
      ;;
    *)
      echo "[agy-install] Unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

log() {
  if [ "$QUIET" -eq 0 ]; then
    echo "[agy-install] $*"
  fi
}

err() {
  echo "[agy-install] ERROR: $*" >&2
}

find_ls_bin() {
  local override="${TUXEVIL_ROTATOR_AGY_LS_BIN:-${PI_ROTATOR_AGY_LS_BIN:-${ANTIGRAVITY_AGY_LS_BIN:-}}}"
  if [ -n "$override" ] && [ -x "$override" ]; then
    printf '%s\n' "$override"
    return 0
  fi

  local os
  os="$(uname -s)"
  local candidates=()
  if [ "$os" = "Darwin" ]; then
    candidates=(
      "/Applications/Antigravity.app/Contents/Resources/bin/language_server"
      "$HOME/Applications/Antigravity.app/Contents/Resources/bin/language_server"
      "$HOME/.local/share/antigravity/resources/bin/language_server"
      "$HOME/.local/share/antigravity/bin/language_server"
    )
  else
    candidates=(
      "/usr/share/antigravity/resources/bin/language_server"
      "/opt/Antigravity/resources/bin/language_server"
      "$HOME/.local/share/antigravity/resources/bin/language_server"
      "$HOME/.local/share/antigravity/bin/language_server"
    )
  fi

  local c
  for c in "${candidates[@]}"; do
    if [ -x "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

find_agy_bin() {
  local override="${TUXEVIL_ROTATOR_AGY_CLI_BIN:-${PI_ROTATOR_AGY_CLI_BIN:-${ANTIGRAVITY_AGY_CLI_BIN:-}}}"
  if [ -n "$override" ] && [ -x "$override" ]; then
    printf '%s\n' "$override"
    return 0
  fi

  local c
  for c in "$HOME/.local/bin/agy" "/opt/homebrew/bin/agy" "/usr/local/bin/agy" "/usr/bin/agy"; do
    if [ -x "$c" ]; then
      printf '%s\n' "$c"
      return 0
    fi
  done

  local cmd
  for cmd in agy antigravity; do
    if command -v "$cmd" >/dev/null 2>&1; then
      command -v "$cmd"
      return 0
    fi
  done
  return 1
}

download_file() {
  local url="$1"
  local out="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 "$url" -o "$out"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$out" "$url"
  else
    err "Neither curl nor wget is installed."
    return 1
  fi
}

fetch_text() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- "$url"
  else
    return 1
  fi
}

resolve_hub_url() {
  local os_tag="$1"
  local ext="$2"
  local pattern="https://[^\"' <>]+antigravity-hub/[^\"' <>]+/${os_tag}/Antigravity\.${ext}"
  local discovered=""
  discovered="$(fetch_text "$ANTIGRAVITY_DOWNLOAD_PAGE" 2>/dev/null | grep -Eo "$pattern" | head -n 1 || true)"
  if [ -n "$discovered" ]; then
    printf '%s\n' "$discovered"
    return 0
  fi
  printf '%s/%s/Antigravity.%s\n' "$FALLBACK_HUB_BASE" "$os_tag" "$ext"
}

verify_sha256() {
  local file_path="$1"
  local expected="${2:-}"
  if [ -z "$expected" ]; then
    return 0
  fi
  local actual=""
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file_path" | awk '{print tolower($1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file_path" | awk '{print tolower($1)}')"
  else
    err "SHA-256 verification requested but neither sha256sum nor shasum is installed."
    return 1
  fi
  local expected_lower
  expected_lower="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
  if [ "$actual" != "$expected_lower" ]; then
    err "SHA-256 mismatch for $file_path (expected $expected_lower, got $actual)."
    return 1
  fi
}

_CLI_WORK_DIR=""
_LS_WORK_DIR=""
_LS_DMG_MOUNT=""

cleanup_temp_artifacts() {
  if [ -n "${_LS_DMG_MOUNT:-}" ] && [ -d "${_LS_DMG_MOUNT}" ]; then
    hdiutil detach "${_LS_DMG_MOUNT}" -quiet >/dev/null 2>&1 || hdiutil detach -force "${_LS_DMG_MOUNT}" -quiet >/dev/null 2>&1 || true
  fi
  _LS_DMG_MOUNT=""
  if [ -n "${_LS_WORK_DIR:-}" ]; then
    rm -rf "${_LS_WORK_DIR}"
    _LS_WORK_DIR=""
  fi
  if [ -n "${_CLI_WORK_DIR:-}" ]; then
    rm -rf "${_CLI_WORK_DIR}"
    _CLI_WORK_DIR=""
  fi
}
trap cleanup_temp_artifacts EXIT

install_agy_cli() {
  log "Installing agy CLI to $HOME/.local/bin/agy..."
  mkdir -p "$HOME/.local/bin"
  _CLI_WORK_DIR="$(mktemp -d)"
  local installer_script="${_CLI_WORK_DIR}/install-agy-cli.sh"
  download_file "$AGY_CLI_INSTALL_URL" "$installer_script"
  if [ ! -s "$installer_script" ]; then
    err "Downloaded agy CLI installer script is empty."
    return 1
  fi
  local expected_sha="${TUXEVIL_ROTATOR_AGY_CLI_SHA256:-${PI_ROTATOR_AGY_CLI_SHA256:-${AGY_CLI_SHA256:-}}}"
  verify_sha256 "$installer_script" "$expected_sha"
  bash "$installer_script" -d "$HOME/.local/bin"
  rm -rf "${_CLI_WORK_DIR}"
  _CLI_WORK_DIR=""
  if [ -x "$HOME/.local/bin/agy" ]; then
    chmod 755 "$HOME/.local/bin/agy" || true
  fi
}

install_language_server() {
  local os arch os_tag ext target_dir target_bin
  os="$(uname -s)"
  arch="$(uname -m)"

  case "$os" in
    Linux)
      ext="tar.gz"
      case "$arch" in
        x86_64|amd64) os_tag="linux-x64" ;;
        aarch64|arm64) os_tag="linux-arm" ;;
        *) err "Unsupported Linux architecture: $arch"; return 1 ;;
      esac
      ;;
    Darwin)
      ext="dmg"
      case "$arch" in
        arm64|aarch64) os_tag="darwin-arm" ;;
        x86_64|amd64) os_tag="darwin-x64" ;;
        *) err "Unsupported macOS architecture: $arch"; return 1 ;;
      esac
      ;;
    *)
      err "Unsupported OS for bash installer: $os"
      return 1
      ;;
  esac

  target_dir="$HOME/.local/share/antigravity/resources/bin"
  target_bin="$target_dir/language_server"
  mkdir -p "$target_dir"

  local url archive_path
  url="$(resolve_hub_url "$os_tag" "$ext")"
  _LS_WORK_DIR="$(mktemp -d)"
  _LS_DMG_MOUNT=""
  archive_path="${_LS_WORK_DIR}/Antigravity.$ext"

  log "Downloading Antigravity ($os_tag) from $url..."
  download_file "$url" "$archive_path"
  local expected_sha="${TUXEVIL_ROTATOR_AGY_LS_SHA256:-${PI_ROTATOR_AGY_LS_SHA256:-${AGY_LS_SHA256:-}}}"
  verify_sha256 "$archive_path" "$expected_sha"

  if [ "$os" = "Linux" ]; then
    local member
    member="$(tar -tzf "$archive_path" | grep -E 'resources/bin/language_server$' | head -n 1 || true)"
    if [ -z "$member" ]; then
      err "Could not locate resources/bin/language_server inside $archive_path"
      return 1
    fi
    log "Extracting $member..."
    local extract_dir="${_LS_WORK_DIR}/extract"
    mkdir -p "$extract_dir"
    tar -xzf "$archive_path" -C "$extract_dir" "$member"
    cp "$extract_dir/$member" "$target_bin.tmp"
    chmod 755 "$target_bin.tmp"
    mv -f "$target_bin.tmp" "$target_bin"
  else
    _LS_DMG_MOUNT="${_LS_WORK_DIR}/mnt"
    mkdir -p "${_LS_DMG_MOUNT}"
    log "Mounting $archive_path..."
    hdiutil attach "$archive_path" -nobrowse -readonly -mountpoint "${_LS_DMG_MOUNT}" >/dev/null
    local src_bin
    src_bin="$(find "${_LS_DMG_MOUNT}" -maxdepth 6 -type f -path '*/Contents/Resources/bin/language_server' | head -n 1 || true)"
    if [ -z "$src_bin" ] || [ ! -f "$src_bin" ]; then
      err "Could not locate Contents/Resources/bin/language_server inside mounted DMG"
      return 1
    fi
    cp "$src_bin" "$target_bin.tmp"
    chmod 755 "$target_bin.tmp"
    mv -f "$target_bin.tmp" "$target_bin"
    hdiutil detach "${_LS_DMG_MOUNT}" -quiet >/dev/null 2>&1 || hdiutil detach -force "${_LS_DMG_MOUNT}" -quiet >/dev/null 2>&1 || true
    _LS_DMG_MOUNT=""
  fi

  cleanup_temp_artifacts
  log "Installed language_server at $target_bin"
}

LS_PATH="$(find_ls_bin || true)"
AGY_PATH="$(find_agy_bin || true)"

if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "LS_BIN=${LS_PATH}"
  echo "AGY_BIN=${AGY_PATH}"
  if [ "$INSTALL_LS" -eq 1 ] && [ -z "$LS_PATH" ]; then exit 1; fi
  if [ "$INSTALL_AGY" -eq 1 ] && [ -z "$AGY_PATH" ]; then exit 1; fi
  exit 0
fi

if [ "$INSTALL_AGY" -eq 1 ] && { [ "$FORCE" -eq 1 ] || [ -z "$AGY_PATH" ]; }; then
  install_agy_cli
  AGY_PATH="$(find_agy_bin || true)"
  if [ -z "$AGY_PATH" ]; then
    err "agy CLI installation completed but executable could not be located."
    exit 1
  fi
fi

if [ "$INSTALL_LS" -eq 1 ] && { [ "$FORCE" -eq 1 ] || [ -z "$LS_PATH" ]; }; then
  install_language_server
  LS_PATH="$(find_ls_bin || true)"
  if [ -z "$LS_PATH" ]; then
    err "language_server extraction completed but executable could not be located."
    exit 1
  fi
fi

echo "LS_BIN=${LS_PATH}"
echo "AGY_BIN=${AGY_PATH}"
