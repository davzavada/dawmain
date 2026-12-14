/**
 * Writes the dawmain-reserse skill of the ChatGPT plugin into a folder:
 * SKILL.md and references/*.md, generated from skills/dawmain-reserse/SKILL.md
 * (src/mcp/skill-package.ts). Usage: npx tsx scripts/build-skill-package.ts <out-dir>
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { skillPackage } from "../src/mcp/skill-package";

const out = process.argv[2];
if (!out) {
  console.error("usage: build-skill-package.ts <out-dir>");
  process.exit(2);
}
const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
const manual = readFileSync(path.join(root, "skills", "dawmain-reserse", "SKILL.md"), "utf8");
for (const [file, text] of Object.entries(skillPackage(manual))) {
  const target = path.join(out, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text);
  console.log(`${String(text.length).padStart(6)}  ${file}`);
}
