#!/usr/bin/env bash
# favicon.svg の図柄から、LINE 用の色違いのアイコン (640x640) を作り直す。rsvg-convert が必要
set -euo pipefail
cd "$(dirname "$0")/../core/public/admin"
command -v rsvg-convert > /dev/null || { echo "rsvg-convert を入れてください (例: brew install librsvg)" >&2; exit 1; }
for pattern in green:#17594a blue:#1f4e8c purple:#5b3a86 brown:#7a4a1e; do
    # LINE が丸く切り抜くため、角は丸めない
    sed -e 's/ rx="104"//' -e "s/#17594a/${pattern#*:}/" favicon.svg | rsvg-convert -w 640 -h 640 -o "line-icon-${pattern%%:*}.png"
done
