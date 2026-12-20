// Writes skills/imap-axi/SKILL.md from src/skill.ts (run `npm run build:skill`); with --check it only compares.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSkillMarkdown } from "../dist/src/skill.js";

const target = join(dirname(fileURLToPath(import.meta.url)), "..", "skills", "imap-axi", "SKILL.md");
const expected = createSkillMarkdown();

if (process.argv.includes("--check")) {
    let current;
    try {
        current = readFileSync(target, "utf-8");
    } catch {
        current = undefined;
    }
    if (current !== expected) {
        console.error("skills/imap-axi/SKILL.md is out of date; run `npm run build:skill`");
        process.exit(1);
    }
} else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, expected, "utf-8");
}
