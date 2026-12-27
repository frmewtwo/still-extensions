#!/usr/bin/env node
// Generates index.json from scripts/extensions.mjs, computing SHA-256 over
// each entry script (the checksum STILL verifies at install time).
// Usage: node scripts/generate-index.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO, SHIPPED } from "./extensions.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const extensions = SHIPPED.map((ext) => {
  const bytes = readFileSync(join(root, ext.entry_point));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { ...ext, sha256, signature: null };
});

const index = { ...REPO, publisher_key_hex: null, extensions };
const out = join(root, "index.json");
writeFileSync(out, JSON.stringify(index, null, 2) + "\n");
console.log(`wrote ${out} (${extensions.length} extensions)`);
for (const e of extensions) console.log(`  ${e.id}  sha256=${e.sha256.slice(0, 12)}…`);
