import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeConfig, applyConfigPatch, publicConfig, normalizeBaseUrl, isLoopbackUrl,
  redactUrl, DEFAULT_CONFIG, ConfigError,
} from '../src/config.ts';
import { splitArgs } from '../src/storage.ts';
import { classifyOutput } from '../src/assets.ts';

test('lenient defaults never include unknown raw fields', () => {
  const c = mergeConfig({ connection: { baseUrl: 'ftp://bad', apiKey: 'line\nbreak' }, automation: { idleMinutes: 999 }, evil: true });
  assert.deepEqual(c, structuredClone(DEFAULT_CONFIG));
  assert.equal(mergeConfig({ automation: { idleMinutes: 1 } }).automation.idleMinutes, 1);
  assert.equal(mergeConfig({ automation: { idleMinutes: 60 } }).automation.idleMinutes, 60);
});

test('base URL validation and loopback classification', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:8188/'), 'http://127.0.0.1:8188');
  assert.equal(normalizeBaseUrl('https://example.test/comfy/'), 'https://example.test/comfy');
  assert.throws(() => normalizeBaseUrl('file:///etc/passwd'));
  assert.throws(() => normalizeBaseUrl('http://user:pass@example.test/'));
  assert.throws(() => normalizeBaseUrl('http://host/?x=1'));
  assert.equal(isLoopbackUrl('http://127.0.0.1:8188'), true);
  assert.equal(isLoopbackUrl('http://localhost:8188'), true);
  assert.equal(isLoopbackUrl('http://[::1]:8188'), true);
  assert.equal(isLoopbackUrl('https://comfy.example.test'), false);
  assert.equal(isLoopbackUrl('http://192.168.1.20:8188'), false);
  assert.equal(redactUrl('https://user:secret@example.test/x?token=abc'), 'https://example.test/x');
});

test('strict patch validates ranges and preserves secrets unless explicitly changed', () => {
  let c = applyConfigPatch({}, { connection: { baseUrl: 'http://127.0.0.1:8188', apiKey: 'super-secret' }, automation: { idleMinutes: 30, autoStop: true } });
  assert.equal(c.connection.apiKey, 'super-secret');
  const pub = publicConfig(c);
  assert.equal(pub.connection.apiKey, '');
  assert.equal(pub.connection.apiKeyConfigured, true);
  assert.equal(JSON.stringify(pub).includes('super-secret'), false);
  c = applyConfigPatch(c, { connection: { apiKey: '' }, automation: { idleMinutes: 1 } });
  assert.equal(c.connection.apiKey, 'super-secret');
  assert.equal(c.automation.idleMinutes, 1);
  assert.equal(c.automation.wakeOnComplete, true, 'completion wake defaults on for existing configs');
  assert.equal(applyConfigPatch(c, { automation: { wakeOnComplete: false } }).automation.wakeOnComplete, false);
  assert.throws(() => applyConfigPatch(c, { automation: { wakeOnComplete: 'yes' } }), ConfigError);
  assert.equal(applyConfigPatch(c, { clearApiKey: true }).connection.apiKey, '');
  for (const bad of [0, 61, 1.5, '15']) assert.throws(() => applyConfigPatch(c, { automation: { idleMinutes: bad } }), ConfigError);
  assert.throws(() => applyConfigPatch(c, { automation: { autoStop: 'yes' } }));
  assert.throws(() => applyConfigPatch(c, { connection: { api: 'typo' } }));
  assert.throws(() => applyConfigPatch(c, { timeouts: { defaultWaitSeconds: 500, maxWaitSeconds: 100 } }), ConfigError);
  c = applyConfigPatch(c, { local: { launchMode: 'python-console' } });
  assert.equal(c.local.launchMode, 'python-console');
  assert.equal(mergeConfig(c).local.launchMode, 'python-console');
  assert.equal(publicConfig(c).local.launchMode, 'python-console');
  assert.throws(() => applyConfigPatch(c, { local: { launchMode: 'visible-magic' } }), ConfigError);
});

test('launch args splitter is not a shell', () => {
  assert.deepEqual(splitArgs('--fast --output "C:\\TestSandbox\\My Models\\out" \'a b\''), ['--fast', '--output', 'C:\\TestSandbox\\My Models\\out', 'a b']);
  assert.deepEqual(splitArgs('  '), []);
  assert.deepEqual(splitArgs('$(rm -rf /) ; echo x'), ['$(rm', '-rf', '/)', ';', 'echo', 'x']);
  assert.throws(() => splitArgs('--x "unterminated'));
});

test('asset MIME classification never treats SVG/HTML as inline active content', () => {
  assert.equal(classifyOutput('picture.png', '', 'image/svg+xml').mime, 'image/png');
  const unknown = classifyOutput('payload.svg', '', 'image/svg+xml');
  assert.equal(unknown.mime, 'application/octet-stream'); assert.equal(unknown.kind, 'other'); assert.equal(unknown.ext, '.bin');
  const html = classifyOutput('payload.html', '', 'text/html');
  assert.equal(html.mime, 'application/octet-stream'); assert.equal(html.kind, 'other');
  const mp4 = classifyOutput('clip.mp4', 'gifs', 'video/mp4');
  assert.equal(mp4.kind, 'video'); assert.equal(mp4.mime, 'video/mp4');
});
