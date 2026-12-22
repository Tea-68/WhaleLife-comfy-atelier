#!/usr/bin/env node
// Dependency-free syntax gate used locally and in CI.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targets = [];
async function walk(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (['node_modules', 'data', 'dist', '.git'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else if (/\.(?:ts|js|mjs)$/.test(entry.name)) targets.push(full);
  }
}
await walk(root);
let failed = 0;
for (const file of targets.sort()) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`✗ ${path.relative(root, file)}\n${r.stderr || r.stdout}`);
  } else console.log(`✓ ${path.relative(root, file)}`);
}
if (failed) { console.error(`\n${failed} file(s) failed syntax check.`); process.exit(1); }
console.log(`\n${targets.length} files passed syntax check.`);

