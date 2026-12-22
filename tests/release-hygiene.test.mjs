import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), 'utf8');

test('public docs and UI contain no machine-specific paths or account markers', () => {
  const publicFiles = [
    'README.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md', 'plugin.yaml', 'index.ts',
    'docs/使用手册.md', 'docs/安全自查.md', 'web/index.html', 'web/app.js', 'web/app.css',
  ];
  for (const file of publicFiles) {
    const text = read(file);
    assert.doesNotMatch(text, /[A-Za-z]:\\/, `${file} must use generic, drive-free content rather than embedding a build-machine path`);
  }
  for (const file of ['README.md', 'CHANGELOG.md', 'docs/使用手册.md', 'docs/安全自查.md', 'web/index.html', 'web/app.js', 'web/app.css']) {
    assert.doesNotMatch(read(file), /[A-Za-z]:\\/, `${file} should use generic, drive-free examples`);
  }
});

test('release outputs and local data are ignored by source control', () => {
  const ignore = read('.gitignore').split(/\r?\n/).map((line) => line.trim());
  for (const pattern of ['data/', 'dist/', 'release/', '*.zip', '*.wlpkg.gz', '.artifacts/']) assert.ok(ignore.includes(pattern), `missing ignore rule ${pattern}`);
});

test('GitHub verification uses the tested Windows environment and PowerShell check', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /runs-on:\s*windows-latest/);
  assert.doesNotMatch(ci, /ubuntu-latest/);
  assert.match(ci, /shell:\s*pwsh/);
  assert.match(ci, /Test-Path -LiteralPath "dist\/comfy-atelier\/plugin\.yaml"/);
  assert.match(ci, /Test-Path -LiteralPath "dist\/comfy-atelier\/index\.ts"/);
});
