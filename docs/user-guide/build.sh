#!/usr/bin/env bash
# guide.html から PDF を作る (Google Chrome と BIZ UDPゴシックが必要)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
chrome="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
"$chrome" --headless --disable-gpu --no-pdf-header-footer --allow-file-access-from-files \
  --user-data-dir="$(mktemp -d)" --print-to-pdf="$here/mimamori-user-guide.pdf" "file://$here/guide.html"
