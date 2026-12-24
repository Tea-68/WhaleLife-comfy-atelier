import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ComfyClient, ComfyError } from '../src/comfy-client.ts';
import { createMockComfy } from './mock-comfy.mjs';

test('health, auth, combo options, submit, history and authenticated download', async (t) => {
  const mock = await createMockComfy({ requireAuth: 'unit-secret' });
  t.after(() => mock.close());
  const client = new ComfyClient({ baseUrl: mock.baseUrl + '/', apiKey: 'unit-secret', timeoutMs: 5000 });
  const h = await client.health();
  assert.equal(h.online, true); assert.equal(h.version, '0.0.0-test'); assert.equal(h.devices[0].vramTotalMiB, 16);
  const opts = await client.choicesFor('ResolutionSelector', 'aspect_ratio');
  assert.deepEqual(opts, ['16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)']);
  const wf = { '7': { class_type: 'SaveImage', inputs: {} } };
  const sub = await client.submit(wf);
  assert.equal(sub.promptId, 'mock-1');
  assert.deepEqual(mock.state.submitted[0].body.prompt, wf);
  const entry = await client.history(sub.promptId);
  assert.equal(entry.status.completed, true);
  assert.ok(entry.outputs['7'].images[0].filename.endsWith('.png'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-dl-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'one.png');
  const dl = await client.downloadToFile(entry.outputs['7'].images[0], dest, 100000);
  assert.equal(dl.mime, 'image/png'); assert.equal(dl.bytes, Buffer.byteLength('mock-png-mock-1-1') + 8); assert.equal((await fs.readFile(dest)).subarray(0, 4).toString('hex'), '89504e47');
});

test('wrong or missing API key is reported as auth failure without echoing key', async (t) => {
  const mock = await createMockComfy({ requireAuth: 'right-key' }); t.after(() => mock.close());
  const client = new ComfyClient({ baseUrl: mock.baseUrl, apiKey: 'wrong-key', timeoutMs: 5000 });
  const h = await client.health();
  assert.equal(h.online, false); assert.equal(h.code, 'AUTH_FAILED');
  await assert.rejects(() => client.submit({ '1': { class_type: 'SaveImage', inputs: {} } }), (e) => e instanceof ComfyError && e.code === 'AUTH_FAILED' && !e.message.includes('wrong-key') && !e.message.includes('right-key'));
});

test('offline and validation failures are normalized with useful safe details', async (t) => {
  const mock = await createMockComfy({ online: false }); t.after(() => mock.close());
  const client = new ComfyClient({ baseUrl: mock.baseUrl, timeoutMs: 1500 });
  const h = await client.health();
  assert.equal(h.online, false);
  mock.state.online = true;
  mock.state.rejectNext = { message: 'Prompt outputs failed validation', node_errors: { '99': { errors: [{ message: 'Required input is missing', details: 'clip' }] } } };
  await assert.rejects(() => client.submit({ '1': { class_type: 'SaveImage', inputs: {} } }), (e) => e.code === 'COMFY_REJECTED' && e.message.includes('节点 #99') && e.details.length === 1);
  await mock.close();
  const dead = new ComfyClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 1000 });
  const down = await dead.health();
  assert.equal(down.online, false);
});

test('download size limit removes partial file', async (t) => {
  const mock = await createMockComfy(); t.after(() => mock.close());
  const client = new ComfyClient({ baseUrl: mock.baseUrl, timeoutMs: 3000 });
  await client.submit({ '7': { class_type: 'SaveImage', inputs: {} } });
  const entry = await client.history('mock-1');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-limit-')); t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dest = path.join(dir, 'too-big.png');
  await assert.rejects(() => client.downloadToFile(entry.outputs['7'].images[0], dest, 4), (e) => e.code === 'ASSET_TOO_LARGE');
  await assert.rejects(() => fs.access(dest));
});

test('queue activity probe distinguishes idle, active manual jobs and unknown responses', async (t) => {
  const mock = await createMockComfy({ requireAuth: 'probe-key' }); t.after(() => mock.close());
  const client = new ComfyClient({ baseUrl: mock.baseUrl, apiKey: 'probe-key', timeoutMs: 3000 });
  let q = await client.queueActivity();
  assert.deepEqual(q, { known: true, active: false, running: 0, pending: 0, runningIds: [], pendingIds: [] });
  mock.state.queue = { queue_running: [['id-1', 'prompt-run', {}, {}]], queue_pending: [['id-2', 'prompt-wait-a', {}, {}], ['id-3', 'prompt-wait-b', {}, {}]] };
  q = await client.queueActivity();
  assert.deepEqual(q, { known: true, active: true, running: 1, pending: 2, runningIds: ['prompt-run'], pendingIds: ['prompt-wait-a', 'prompt-wait-b'] });
  mock.state.malformedQueue = true;
  q = await client.queueActivity();
  assert.equal(q.known, false); assert.equal(q.active, null);
  mock.state.malformedQueue = false; mock.state.online = false;
  q = await client.queueActivity();
  assert.equal(q.known, false); assert.equal(q.active, null);
});

test('combo info cache is reused within its TTL, expires, and failures never poison it', async () => {
  const mock = await createMockComfy(); let now = 1000;
  try {
    const client = new ComfyClient({ baseUrl: mock.baseUrl, timeoutMs: 3000, infoTtlMs: 100, now: () => now });
    assert.deepEqual(await client.choicesFor('ResolutionSelector', 'aspect_ratio'), ['16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)']);
    const first = mock.state.requests.filter((x) => x === 'GET /object_info/ResolutionSelector').length;
    assert.equal(first, 1);
    now += 50;
    assert.deepEqual(await client.choicesFor('ResolutionSelector', 'aspect_ratio'), ['16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)']);
    assert.equal(mock.state.requests.filter((x) => x === 'GET /object_info/ResolutionSelector').length, 1, 'cache hit before TTL');
    now += 60;
    assert.equal((await client.choicesFor('ResolutionSelector', 'aspect_ratio')).length, 3);
    assert.equal(mock.state.requests.filter((x) => x === 'GET /object_info/ResolutionSelector').length, 2, 'expired cache refetched');
    assert.equal(client.clearInfoCache(), 1);
    assert.equal((await client.choicesFor('ResolutionSelector', 'aspect_ratio')).length, 3);
    assert.equal(mock.state.requests.filter((x) => x === 'GET /object_info/ResolutionSelector').length, 3, 'manual refresh drops live entries without restarting backend');
    assert.equal(client.clearInfoCache(), 1); assert.equal(client.clearInfoCache(), 0);
  } finally { await mock.close(); }
});
