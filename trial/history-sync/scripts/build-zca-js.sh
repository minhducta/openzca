#!/usr/bin/env bash
# Fetch zca-js at the one commit that was read for this trial and build it, without running any
# install script. The commit id is the integrity check: git refuses content that does not hash to it.
# Usage: build-zca-js.sh OUT_DIR   (used by the Dockerfile and by `npm run setup`)
set -euo pipefail

ZCA_JS_REPO="https://github.com/RFS-ADRENO/zca-js.git"
ZCA_JS_SHA="2d46d9efdfd6fa2dbae6255406dc3613874b2467"

out="${1:?usage: build-zca-js.sh OUT_DIR}"
if [ -f "$out/.built-sha" ] && [ "$(cat "$out/.built-sha")" = "$ZCA_JS_SHA" ]; then
  echo "zca-js $ZCA_JS_SHA is already built in $out"
  exit 0
fi

rm -rf "$out"
mkdir -p "$out"
cd "$out"
git init -q .
git fetch -q --depth 1 "$ZCA_JS_REPO" "$ZCA_JS_SHA"
git checkout -q FETCH_HEAD
[ "$(git rev-parse HEAD)" = "$ZCA_JS_SHA" ]
rm -rf .git

npm ci --ignore-scripts --no-audit --no-fund
# `npm run build` needs bun and only regenerates src/apis.ts, which is committed: plain tsc is enough.
./node_modules/.bin/tsc
npm prune --omit=dev --ignore-scripts --no-audit --no-fund
echo "$ZCA_JS_SHA" > .built-sha
echo "zca-js $ZCA_JS_SHA built"
