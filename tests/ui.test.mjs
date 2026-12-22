import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const js = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../web/app.css', import.meta.url), 'utf8');
const manifest = readFileSync(new URL('../plugin.yaml', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const config = readFileSync(new URL('../src/config.ts', import.meta.url), 'utf8');

test('every visible static input, select and textarea has a helper sentence directly beneath it', () => {
  const controls = [...html.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)].filter((m) => !m[0].includes('type="hidden"') && !/\shidden(?:\s|>)/.test(m[0]));
  assert.ok(controls.length >= 25, `expected complete settings/import/filter form, found ${controls.length} visible controls`);
  const covered = [];
  for (const m of controls) {
    const id = m[0].match(/\bid="([^"]+)"/)?.[1] || '(no-id)';
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 1400);
    assert.match(after, /class="field-help"/, `${id} needs a .field-help directly beneath it`);
    covered.push(id);
  }
  for (const id of [
    'cfg-baseUrl', 'cfg-apiKey', 'cfg-clearApiKey', 'cfg-autoStart', 'cfg-autoStop', 'cfg-idleMinutes', 'cfg-shutdownAdopted',
    'cfg-rootDir', 'cfg-launcherPath', 'cfg-launchMode', 'cfg-extraArgs', 'cfg-startSeconds', 'cfg-defaultWaitSeconds',
    'cfg-maxWaitSeconds', 'cfg-requestMs', 'cfg-pollMs', 'cfg-maxBatch', 'cfg-maxAssetMiB', 'cfg-maxPromptChars', 'cfg-maxReadChars',
    'workflow-files', 'import-name', 'import-kind', 'import-description', 'import-triggers', 'asset-kind-filter', 'asset-workflow-filter',
  ]) assert.ok(covered.includes(id), `missing helper coverage for ${id}`);
});

test('workflow edit and skill editor dynamic fields also carry helper text', () => {
  for (const id of ['modal-wf-name', 'modal-wf-kind', 'modal-wf-enabled', 'modal-wf-desc', 'modal-wf-triggers', 'skill-editor']) {
    const at = js.indexOf(`id="${id}"`);
    assert.ok(at >= 0, `dynamic control ${id} exists`);
    assert.match(js.slice(at, at + 1200), /field-help/, `dynamic control ${id} needs helper text`);
  }
  assert.match(html, /每个输入框下方都写明了作用、影响和取值范围/);
});

test('Obsidian Glass theme is polished, local-only and responsive with all key UI hooks intact', () => {
  assert.match(css, /Obsidian|--panel-3|backdrop-filter: blur/);
  assert.match(css, /\.field-help::before/); assert.match(css, /\.preflight-result\.supported/);
  assert.match(css, /@media \(max-width: 1080px\)/); assert.match(css, /@media \(max-width: 900px\)/); assert.match(css, /@media \(max-width: 650px\)/);
  assert.match(css, /prefers-reduced-motion/);
  assert.doesNotMatch(html, /(?:src|href)="https?:\/\//, 'no external HTML assets');
  assert.doesNotMatch(css, /url\(\s*['"]?https?:\/\//, 'no external CSS assets');
  for (const id of ['global-status', 'refresh-status', 'overview-content', 'workflow-list', 'asset-grid', 'settings-form', 'run-preflight', 'preflight-result', 'save-settings', 'reload-settings', 'modal-root']) {
    assert.ok(html.includes(`id="${id}"`), `required UI hook ${id}`);
  }
  assert.doesNotMatch(html, /[A-Za-z]:\\/, 'clean UI placeholders must not use drive-letter paths');
});

test('manifest, package and runtime report the same release version', () => {
  const version = manifest.match(/^version:\s*([0-9.]+)/m)?.[1];
  assert.equal(version, '0.1.10'); assert.equal(pkg.version, version);
  assert.ok(config.includes(`export const VERSION = '${version}'`));
});
