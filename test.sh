#!/usr/bin/env bash
# Builds everything on this branch and puts a test copy in release/test.
# It uses its own profile, so the installed app, its settings and its chats stay as they are.
set -euo pipefail
cd "$(dirname "$0")"
real="${XDG_CONFIG_HOME:-$HOME/.config}/LocalMaxxer"
profile="$real-test"
out="$PWD/release/test"
LMX_GLSLANG="${LMX_GLSLANG:-$(command -v glslang || command -v glslangValidator || true)}"
[ -n "$LMX_GLSLANG" ] || { echo "glslang is missing. On CachyOS: sudo pacman -S glslang" >&2; exit 1; }
export LMX_GLSLANG
for tool in node npm cargo curl unzip; do command -v "$tool" >/dev/null || { echo "$tool is missing" >&2; exit 1; }; done
bash scripts/package-linux.sh
rm -rf "$out"
mkdir -p "$out" "$profile"
tar -C "$out" -xzf release/LocalMaxxer-linux-x64.tar.gz
node -e '
  const fs = require("fs"), [from, to] = process.argv.slice(1).map((d) => d + "/settings.json");
  if (fs.existsSync(from) && !fs.existsSync(to)) {
    const { modelsDir } = JSON.parse(fs.readFileSync(from, "utf8"));
    if (modelsDir) fs.writeFileSync(to, JSON.stringify({ modelsDir }, null, 2));
  }
' "$real" "$profile"
exe="$out/LocalMaxxer/localmaxxer"
printf '#!/bin/sh\nLMX_PROFILE=%q exec %q "$@"\n' "$profile" "$exe" >"$out/app"
printf '#!/bin/sh\nLMX_PROFILE=%q ELECTRON_RUN_AS_NODE=1 exec %q %q "$@"\n' "$profile" "$exe" "$out/LocalMaxxer/resources/app/dist/main/cli.js" >"$out/lmx"
chmod +x "$out/app" "$out/lmx"
echo
echo "Ready. Start the app with:  release/test/app"
echo "Use the terminal with:      release/test/lmx"
