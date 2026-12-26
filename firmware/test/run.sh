#!/usr/bin/env bash
# ボタン操作と点検の判断を、パソコンで試験する。実機は不要
set -euo pipefail
cd "$(dirname "$0")/.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
"${CXX:-c++}" -std=c++17 -Wall -Wextra -Werror -fsanitize=address,undefined -Ilib/mimamori test/test_main.cpp lib/mimamori/*.cpp -o "$out/test"
"$out/test"
