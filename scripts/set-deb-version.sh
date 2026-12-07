#!/usr/bin/env bash
# Fix Tauri's Debian control version while preserving the packaged files.
set -euo pipefail

if [[ $# != 2 || ! "$2" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?$ ]]; then
  echo "usage: set-deb-version.sh <package.deb> <app version>" >&2
  exit 1
fi

deb="$1"
version="$2"
debian_version="${version/-/\~}"
current="$(dpkg-deb -f "$deb" Version)"
if [[ "$current" = "$debian_version" ]]; then
  exit 0
fi
if [[ "$current" != "$version" ]]; then
  echo "Expected Debian package version $version, found $current in $deb" >&2
  exit 1
fi

# The pinned Tauri bundler writes a gzip control archive. Replace only that
# member so the data archive and its checksums survive byte for byte.
if [[ "$(ar t "$deb")" != $'debian-binary\ncontrol.tar.gz\ndata.tar.gz' ]]; then
  echo "Unexpected Debian archive members in $deb" >&2
  exit 1
fi
scratch="$(mktemp -d -- "$(dirname -- "$deb")/.dirac-deb.XXXXXX")"
trap 'rm -rf -- "$scratch"' EXIT
dpkg-deb --control "$deb" "$scratch/control"
sed -i "s/^Version: .*/Version: $debian_version/" "$scratch/control/control"
tar --owner=0 --group=0 -czf "$scratch/control.tar.gz" -C "$scratch/control" .
cp -p -- "$deb" "$scratch/updated.deb"
ar rD "$scratch/updated.deb" "$scratch/control.tar.gz"
test "$(dpkg-deb -f "$scratch/updated.deb" Version)" = "$debian_version"
mv -- "$scratch/updated.deb" "$deb"
