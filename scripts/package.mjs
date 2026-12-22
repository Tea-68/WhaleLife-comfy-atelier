#!/usr/bin/env node
// Stages a clean installable plugin directory under dist/. No dependencies, no network.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const stageName = 'comfy-atelier';
const stageRoot = path.join(root, 'dist', stageName);
await fs.rm(stageRoot, { recursive: true, force: true });
await fs.mkdir(stageRoot, { recursive: true });
async function copy(rel) {
  const src = path.join(root, rel);
  const stat = await fs.stat(src);
  const dest = path.join(stageRoot, rel);
  if (stat.isDirectory()) {
    await fs.mkdir(dest, { recursive: true });
    for (const entry of await fs.readdir(src)) {
      if (['node_modules', 'data', 'dist', '.git'].includes(entry)) continue;
      await copy(path.join(rel, entry));
    }
  } else if (stat.isFile()) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  }
}
for (const entry of pkg.files) await copy(entry);
console.log(`Staged ${pkg.name}@${pkg.version} as ${stageName}: ${stageRoot}`);
console.log('Zip this directory as-is; its top level contains plugin.yaml and index.ts.');
