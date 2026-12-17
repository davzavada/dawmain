#!/usr/bin/env bash
# Builds the ZIP for OpenAI's plugin portal (platform.openai.com/plugins):
# plugin.json and mcp.json from plugin/openai, the logo and the two short
# skills written by hand (dawmain-setup, dawmain-dohledani) from the Claude
# plugin in plugin/dawmain, and the skills generated from the manuals
# (src/mcp/skill-package.ts): dawmain-reserse from skills/dawmain-reserse/SKILL.md
# (SKILL.md + references/) and one skill per manual of its own
# (dawmain-metodiky). ChatGPT reads the manuals from the skills, not from
# dawmain_guide, and loads only the skill whose description fits the question.
# Usage: DEMO_RECORDING_URL=https://... scripts/build-openai-plugin.sh [out.zip]
# Without DEMO_RECORDING_URL the field is left out (a draft for the portal's
# automated checks; the review itself needs the video).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="${1:-$root/dist/dawmain-openai-plugin.zip}"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/assets" "$(dirname "$out")"
if [ -n "${DEMO_RECORDING_URL:-}" ]; then
  sed "s|__DEMO_RECORDING_URL__|$DEMO_RECORDING_URL|" "$root/plugin/openai/plugin.json" > "$stage/plugin.json"
else
  echo "warning: DEMO_RECORDING_URL unset, demo_recording_url left out (draft only)" >&2
  grep -v '"demo_recording_url"' "$root/plugin/openai/plugin.json" > "$stage/plugin.json"
fi
python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$stage/plugin.json"
cp "$root/plugin/openai/mcp.json" "$stage/mcp.json"
cp "$root/plugin/dawmain/logo.png" "$stage/assets/logo.png"
mkdir -p "$stage/skills"
for shared in dawmain-setup dawmain-dohledani; do
  cp -r "$root/plugin/dawmain/skills/$shared" "$stage/skills/$shared"
done
(cd "$root" && npx tsx scripts/build-skill-package.ts "$stage/skills/dawmain-reserse" >&2)
rm -f "$out"
if command -v zip >/dev/null; then
  (cd "$stage" && zip -qrX "$out" plugin.json mcp.json assets skills)
else
  (cd "$stage" && python3 -m zipfile -c "$out" plugin.json mcp.json assets skills)
fi
echo "$out"
