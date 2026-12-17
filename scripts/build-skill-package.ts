/**
 * Writes the dawmain-reserse skill of the ChatGPT plugin into a folder:
 * SKILL.md and references/*.md, generated from skills/dawmain-reserse/SKILL.md
 * (src/mcp/skill-package.ts) — and, next to that folder, one skill per manual
 * of its own (dawmain-metodiky), copied from skills/<skill>/SKILL.md. Usage: npx tsx scripts/build-skill-package.ts <out-dir>
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { STANDALONE, type StandaloneTopic } from "../src/mcp/manual-parts";
import { skillPackage, standalonePackage } from "../src/mcp/skill-package";

const out = process.argv[2];
if (!out) {
  console.error("usage: build-skill-package.ts <out-dir>");
  process.exit(2);
}
const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
function write(dir: string, files: Record<string, string>): void {
  for (const [file, text] of Object.entries(files)) {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    console.log(`${String(text.length).padStart(6)}  ${path.relative(path.dirname(out), target)}`);
  }
}

write(out, skillPackage(readFileSync(path.join(root, "skills", "dawmain-reserse", "SKILL.md"), "utf8")));
// The manuals of their own: one skill folder each, next to dawmain-reserse.
for (const topic of Object.keys(STANDALONE) as StandaloneTopic[]) {
  const skill = STANDALONE[topic].skill;
  write(path.join(path.dirname(out), skill), standalonePackage(topic, readFileSync(path.join(root, "skills", skill, "SKILL.md"), "utf8")));
}
