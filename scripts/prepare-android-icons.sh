#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "${script_dir}/.." && pwd)"

manifest="${repo_root}/src-tauri/gen/android/app/src/main/AndroidManifest.xml"
android_icon_dir="${repo_root}/dirac/public/res/android"
android_res_dir="${repo_root}/src-tauri/gen/android/app/src/main/res"

if [[ ! -f "${manifest}" ]]; then
  echo "ERROR: Android manifest not found: ${manifest}"
  echo "Run 'npx tauri android init' before preparing Android icons."
  exit 1
fi

if ! grep -q 'android:roundIcon="@mipmap/ic_launcher_round"' "${manifest}"; then
  sed -i 's|android:icon="@mipmap/ic_launcher"|android:icon="@mipmap/ic_launcher"\n        android:roundIcon="@mipmap/ic_launcher_round"|' \
    "${manifest}"
fi

declare -A icon_sizes=(
  [mdpi]=48
  [hdpi]=72
  [xhdpi]=96
  [xxhdpi]=144
  [xxxhdpi]=192
)

for density in mdpi hdpi xhdpi xxhdpi xxxhdpi; do
  size="${icon_sizes[$density]}"
  source_icon="${android_icon_dir}/android-chrome-${size}x${size}.png"
  target_dir="${android_res_dir}/mipmap-${density}"

  if [[ ! -f "${source_icon}" ]]; then
    echo "ERROR: Missing Android icon source: ${source_icon}"
    exit 1
  fi

  install -Dm644 "${source_icon}" "${target_dir}/ic_launcher.png"
  install -Dm644 "${source_icon}" "${target_dir}/ic_launcher_round.png"
  install -Dm644 "${source_icon}" "${target_dir}/ic_launcher_foreground.png"
done
