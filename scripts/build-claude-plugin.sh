#!/usr/bin/env bash
# Builds the ZIP of the Claude plugin (plugin/dawmain) for uploading by hand:
# the plugin's own root, with .claude-plugin/plugin.json, .mcp.json, the logo
# and the skills. Claude Code needs no ZIP, it installs from the marketplace
# in this repository (.claude-plugin/marketplace.json).
# Usage: scripts/build-claude-plugin.sh [out.zip]
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/dist/dawmain-claude-plugin.zip}"
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"
python3 -c 'import json,sys; json.load(open(sys.argv[1])); json.load(open(sys.argv[2]))' \
  "$root/plugin/dawmain/.claude-plugin/plugin.json" "$root/plugin/dawmain/.mcp.json"
rm -f "$out"
files=(.claude-plugin .mcp.json LICENSE README.md logo.png skills)
if command -v zip >/dev/null; then
  (cd "$root/plugin/dawmain" && zip -qrX "$out" "${files[@]}")
else
  (cd "$root/plugin/dawmain" && python3 -m zipfile -c "$out" "${files[@]}")
fi
echo "$out"
