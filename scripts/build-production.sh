#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "${script_dir}/.." && pwd)"

install_deps=0

if [[ "${1:-}" == "--install" ]]; then
  install_deps=1
  shift
fi

run_step() {
  local label="$1"
  shift

  echo "==> ${label}"
  "$@"
}

deps_healthy() {
  local label="$1"
  shift

  echo "==> Checking ${label} dependencies"
  "$@" >/dev/null 2>/dev/null
}

cd "${repo_root}"

temp_config=""

cleanup() {
  if [[ -n "${temp_config}" && -f "${temp_config}" ]]; then
    rm -f "${temp_config}"
  fi
}

trap cleanup EXIT

install_root="${install_deps}"
install_cinny="${install_deps}"

if [[ "${install_root}" -eq 0 ]] && ! deps_healthy "root" npm ls --depth=0; then
  install_root=1
fi

if [[ "${install_cinny}" -eq 0 ]] && ! deps_healthy "cinny" npm ls --prefix web --depth=0; then
  install_cinny=1
fi

if [[ "${install_root}" -eq 1 ]]; then
  run_step "Installing root dependencies" npm ci
fi

if [[ "${install_cinny}" -eq 1 ]]; then
  run_step "Installing cinny dependencies" npm --prefix web ci
fi

tauri_args=(build)

if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" && -n "${TAURI_PRIVATE_KEY:-}" ]]; then
  export TAURI_SIGNING_PRIVATE_KEY="${TAURI_PRIVATE_KEY}"
fi

if [[ -z "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" && -n "${TAURI_KEY_PASSWORD:-}" ]]; then
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="${TAURI_KEY_PASSWORD}"
fi

if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  echo "==> No TAURI_SIGNING_PRIVATE_KEY detected; disabling updater artifacts for a local unsigned build"
  temp_config="$(mktemp)"
  printf '%s' '{"bundle":{"createUpdaterArtifacts":false}}' > "${temp_config}"
  tauri_args+=(--config "${temp_config}")
fi

tauri_args+=("$@")

run_step "Building production desktop app" \
  node node_modules/@tauri-apps/cli/tauri.js "${tauri_args[@]}"

echo
echo "Build complete."
echo "Artifacts: ${repo_root}/src-tauri/target/release/bundle"
