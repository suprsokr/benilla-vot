#!/bin/bash
# Build the downloadable single-player bundle and its checksum.
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION="$(cat VERSION)"
NAME="benilla-vot-singleplayer-${VERSION}"
OUT="dist/${NAME}.zip"

mkdir -p dist
rm -f "$OUT" "${OUT}.sha256"
(
  cd site
  zip -q -r -9 "../${OUT}" . -x '*.DS_Store'
)
(
  cd dist
  shasum -a 256 "${NAME}.zip" > "${NAME}.zip.sha256"
)
echo "built ${OUT} ($(stat -f %z "$OUT" 2>/dev/null || stat -c %s "$OUT") bytes)"
cat "${OUT}.sha256"
