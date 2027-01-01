#!/bin/bash
# The way in to web/tests/own-call/iosDay.mjs on a Mac that has nothing of this but Xcode: run from
# a folder made by `ios-day.sh pack <folder>` on another one, which brings all of it along.
#
#   ios-day.sh pack <folder>     on a Mac with Node, Go and the internet
#   <folder>/run.sh <logs>       with the variables of iosDay.mjs. With OPEN=1 the test servers can be
#                                reached from the internet by a temporary address until it ends
#                                (quick-tunnel.mjs), as an iPad needs it; else by PUBLIC_URL, if given
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ "${1:-}" = pack ]; then
  kit="$2"; mkdir -p "$kit"/{bin,python,element,dirac/web}; kit="$(cd "$kit" && pwd)"
  livekit="$(mktemp -d)"
  curl --fail --silent --show-error --location \
    "https://codeload.github.com/livekit/livekit/tar.gz/refs/tags/$LIVEKIT" | tar -xz --strip-components=1 -C "$livekit"
  (cd "$livekit" && go build -mod=readonly -o "$kit/bin/livekit-server" ./cmd/server) &
  building=$!
  # A Python that runs from any folder.
  curl --fail --silent --show-error --location -o "$livekit/python.tar.gz" \
    "https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.13.18%2B20261215-aarch64-apple-darwin-install_only.tar.gz"
  echo "181427362c2020b901e316118aecf7f1c8960a5cba34981c597e2dde35b01793  $livekit/python.tar.gz" | shasum -a 256 -c -
  tar -xzf "$livekit/python.tar.gz" --strip-components=1 -C "$kit/python"
  "$kit/python/bin/python3" -m pip install --quiet --disable-pip-version-check "matrix-synapse==$SYNAPSE"
  curl --fail --silent --show-error --location \
    "https://github.com/element-hq/element-web/releases/download/$ELEMENT_WEB/element-$ELEMENT_WEB.tar.gz" \
    | tar -xz --strip-components=1 -C "$kit/element"
  curl --fail --silent --show-error --location -o "$livekit/cloudflared.tgz" \
    "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-darwin-arm64.tgz"
  echo "9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3  $livekit/cloudflared.tgz" | shasum -a 256 -c -
  tar -xzf "$livekit/cloudflared.tgz" -C "$kit/bin" cloudflared
  cp "$here/../web/tests/own-call/element.config.json" "$kit/element/config.json"
  cp -R "$here" "$kit/dirac/scripts"
  cp -R "$here/../web/tests" "$kit/dirac/web/tests"
  cp "$(command -v node)" "$kit/bin/node"
  npm install --prefix "$kit/inspector" --no-audit --no-fund appium-remote-debugger@19.2.3
  npm install --prefix "$kit/dirac/web" --no-audit --no-fund \
    "playwright-core@$(node -p "require('$here/../web/package.json').devDependencies['playwright-core']")"
  PLAYWRIGHT_BROWSERS_PATH="$kit/browsers" node "$kit/dirac/web/node_modules/playwright-core/cli.js" install --only-shell chromium
  wait "$building"
  cp "$here/ios-day.sh" "$kit/run.sh"
  exit 0
fi

logs="$1"; mkdir -p "$logs"; logs="$(cd "$logs" && pwd)"
export PATH="$here/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PLAYWRIGHT_BROWSERS_PATH="$here/browsers" LIVEKIT_SERVER="$here/bin/livekit-server"
export SYNAPSE_PYTHON="$here/python/bin/python3"
export INSPECTOR="$here/inspector/node_modules/appium-remote-debugger/build/lib/index.js"
export PEER=element PEER_URL=http://127.0.0.1:24792 SHOTS="$logs"
unset TUNNEL; [ -z "${OPEN:-}" ] || export TUNNEL="$here/bin/cloudflared"
# A Mac that falls asleep would cut everything.
caffeinate -i -w $$ &
"$SYNAPSE_PYTHON" -m http.server 24792 --bind 127.0.0.1 --directory "$here/element" < /dev/null > "$logs/web.log" 2>&1 &
web=$!
trap 'kill $web' EXIT
node "$here/dirac/scripts/ios-calls-stand.mjs" "$logs/stand" -- node "$here/dirac/web/tests/own-call/iosDay.mjs"
