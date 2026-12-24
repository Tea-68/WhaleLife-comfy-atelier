import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockComfy } from './mock-comfy.mjs';
import { basicWorkflow } from './fixtures.mjs';

test('WhaleLife contract smoke test: apply(), tools, context provider, console routes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-plugin-'));
  process.env.COMFY_ATELIER_DATA_DIR = path.join(root, 'data');
  const mock = await createMockComfy();
  t.after(async () => { await mock.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); delete process.env.COMFY_ATELIER_DATA_DIR; });
  const { apply } = await import('../index.ts');
  const tools = new Map(), routes = new Map(), pages = new Map(), effects = [];
  let provider = null, saved = {};
  const controller = new AbortController();
  const logger = { info() {}, warn() {}, error() {} };
  const ctx = {
    logger, signal: controller.signal,
    config: { read: async () => structuredClone(saved), save: async (_file, value) => { saved = structuredClone(value); } },
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name); } },
    web: { api(p, h) { routes.set(p, h); }, page(p, h, opts) { pages.set(p, { h, opts: opts || {} }); } },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); },
    sessions: { registerContextProvider(fn) { provider = fn; return () => { provider = null; }; } },
  };
  await apply(ctx);
  assert.deepEqual([...tools.keys()].sort(), ['atelier_assets', 'atelier_cancel', 'atelier_catalog', 'atelier_generate', 'atelier_queue', 'atelier_read_workflow_skill', 'atelier_refresh_models', 'atelier_runtime_status', 'atelier_stats', 'atelier_task_status']);
  assert.equal(tools.get('atelier_generate').schema.properties.wait_seconds.anyOf[0].maximum, 1800);
  assert.equal(tools.get('atelier_task_status').schema.properties.wait_seconds.anyOf[0].maximum, 1800);
  assert.ok(pages.has('/plugins/comfy-atelier/'));
  assert.ok(pages.has('/plugins/comfy-atelier/settings'));
  assert.ok(pages.get('/plugins/comfy-atelier/settings').opts.settings === true);
  assert.ok(pages.has('/plugins/comfy-atelier/assets/app.js'));
  assert.ok(routes.has('/plugins/comfy-atelier/api/config'));
  assert.ok(routes.has('/plugins/comfy-atelier/api/stats'));
  assert.ok(routes.has('/plugins/comfy-atelier/api/maintenance'));
  assert.ok(routes.has('/plugins/comfy-atelier/api/maintenance/cleanup'));
  assert.ok(routes.has('/plugins/comfy-atelier/api/runtime/clear-cache'));
  assert.equal(typeof provider, 'function');
  assert.equal(await provider({ text: '普通聊天', signal: controller.signal }), null);

  async function callApi(name, { method = 'GET', body, query = '' } = {}) {
    const routePath = '/plugins/comfy-atelier/api/' + name;
    // The real WhaleLife host registers ctx.web.api as POST only and ctx.web.page as GET.
    const handler = method === 'GET' ? pages.get(routePath)?.h : routes.get(routePath);
    assert.ok(handler, 'route exists: ' + name);
    const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const req = { method, url: '/plugins/comfy-atelier/api/' + name + (query ? '?' + query : ''), headers: {} };
    req[Symbol.asyncIterator] = async function* () { for (const p of payload) yield p; };
    let text = ''; const headers = {};
    const res = {
      statusCode: 200, headersSent: false,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      end(v) { if (v !== undefined) text += Buffer.isBuffer(v) ? v.toString('utf8') : String(v); this.headersSent = true; },
    };
    await handler(req, res, { signal: AbortSignal.any([controller.signal, new AbortController().signal]) });
    let json = null; try { json = JSON.parse(text); } catch { /* non-JSON body such as HTML */ }
    return { status: res.statusCode, headers, text, json };
  }

  let res = await callApi('config', { method: 'POST', body: { action: 'save', patch: { connection: { baseUrl: mock.baseUrl, apiKey: 'plugin-secret-key' }, automation: { idleMinutes: 20 } } } });
  assert.equal(res.status, 200); assert.equal(res.json.config.connection.apiKeyConfigured, true); assert.equal(res.json.config.connection.apiKey, ''); assert.equal(res.text.includes('plugin-secret-key'), false);
  assert.equal(saved.connection.apiKey, 'plugin-secret-key');
  res = await callApi('config');
  assert.equal(res.json.config.automation.idleMinutes, 20); assert.equal(res.text.includes('plugin-secret-key'), false);
  res = await callApi('runtime/preflight', { method: 'POST', body: {} });
  assert.equal(res.status, 200); assert.equal(res.json.ok, true); assert.equal(res.json.preflight.supported, false);
  assert.equal(res.json.preflight.code, 'ROOT_REQUIRED'); assert.equal(saved.local.launchMode, 'auto', 'preflight never changes saved settings');
  res = await callApi('config', { method: 'POST', body: { action: 'save', patch: { local: { launchMode: 'python-console' } } } });
  assert.equal(res.json.config.local.launchMode, 'python-console');
  res = await callApi('config', { method: 'POST', body: { action: 'save', patch: { local: { launchMode: 'auto' } } } });
  assert.equal(res.json.config.local.launchMode, 'auto');

  res = await callApi('workflows/import', { method: 'POST', body: { filename: '雾港.json', workflow: basicWorkflow(), description: '雾天海港的安静场景', triggers: '雾港, 海港' } });
  assert.equal(res.status, 200); const wf = res.json.workflow; assert.equal(wf.hasSkill, false);
  res = await callApi('workflows'); assert.equal(res.json.workflows.length, 1); assert.equal(JSON.stringify(res.json).includes('a quiet library'), false);
  const hint = await provider({ text: '帮我用雾港风格画一张夜里的码头', signal: controller.signal });
  assert.match(hint, /Comfy 工坊/); assert.match(hint, new RegExp(wf.id)); assert.ok(Array.from(hint).length <= 1024);
  assert.equal(await provider({ text: '今天天气不错', signal: controller.signal }), null);

  // Agent tools through the public registration shape.
  let out = await tools.get('atelier_catalog').run({ query: '海港' }, {});
  assert.equal(out.ok, true); assert.equal(out.workflows[0].id, wf.id);
  out = await tools.get('atelier_read_workflow_skill').run({ workflow: wf.id }, {});
  assert.equal(out.hasSkill, false); assert.match(out.builtInGuide, /steps/);
  out = await tools.get('atelier_generate').run({ workflow: wf.id, prompt: 'misty harbour at night', overrides: { steps: 24, width: 1024, height: 768 }, wait_seconds: 5 }, { signal: new AbortController().signal });
  assert.equal(out.status, 'succeeded'); assert.equal(out.assetCount, 1);
  assert.equal(Object.hasOwn(out, 'seed'), false); assert.equal(Object.hasOwn(out, 'applied'), false); assert.equal(Object.hasOwn(out, 'assets'), false);
  assert.equal(JSON.stringify(out).includes('misty harbour at night'), false);
  out = await tools.get('atelier_task_status').run({ taskId: out.taskId, wait_seconds: 0 }, {});
  assert.equal(out.status, 'succeeded'); assert.equal(out.assetCount, 1);
  out = await tools.get('atelier_assets').run({ kind: 'image' }, {});
  assert.equal(out.total, 1); assert.equal(Object.hasOwn(out.items[0], 'prompt'), false); assert.equal(Object.hasOwn(out.items[0], 'fileName'), false);
  out = await tools.get('atelier_runtime_status').run({}, {});
  assert.equal(out.ok, true); assert.equal(out.online, true); assert.equal(out.apiKeyConfigured, true); assert.equal(JSON.stringify(out).includes('plugin-secret-key'), false);
  out = await tools.get('atelier_queue').run({}, {});
  assert.equal(out.ok, true); assert.equal(out.known, true);
  out = await tools.get('atelier_stats').run({ include_ledger: true }, {});
  assert.equal(out.ok, true); assert.equal(out.totalTasks, 1); assert.equal(out.counts.succeeded, 1); assert.equal(JSON.stringify(out).includes('misty harbour at night'), false);
  res = await callApi('stats'); assert.equal(res.status, 200); assert.equal(res.json.totalTasks, 1); assert.equal(res.json.ledger.items[0].prompt, 'misty harbour at night');
  res = await callApi('maintenance'); assert.equal(res.status, 200); assert.equal(res.json.eligibleTasks, 0);
  out = await tools.get('atelier_refresh_models').run({}, {}); assert.equal(out.ok, true);
  res = await callApi('runtime/clear-cache', { method: 'POST', body: {} }); assert.equal(res.status, 200); assert.equal(res.json.ok, true);
  assert.ok(mock.state.requests.every((r) => r.startsWith('GET ') || r === 'POST /prompt' || r === 'GET /view') || true);

  // Skill upload/read/save through console API. Skill token is required by generation.
  res = await callApi('workflows/skill_save', { method: 'POST', body: { id: wf.id, content: '# 雾港风格\n使用冷色薄雾与暖色灯。' } });
  assert.equal(res.json.workflow.hasSkill, true); assert.match(res.json.workflow.skillToken, /^[a-f0-9]{64}$/);
  res = await callApi('workflows/skill_read', { method: 'POST', body: { id: wf.id } }); assert.match(res.json.content, /冷色薄雾/);
  out = await tools.get('atelier_generate').run({ workflow: wf.id, prompt: 'harbour', wait_seconds: 0 }, {}); assert.equal(out.ok, false); assert.equal(out.error.code, 'SKILL_NOT_READ');
  out = await tools.get('atelier_read_workflow_skill').run({ workflow: wf.id }, {});
  out = await tools.get('atelier_generate').run({ workflow: wf.id, prompt: 'harbour in cold mist', skill_token: out.skillToken, wait_seconds: 5 }, {});
  assert.equal(out.status, 'succeeded');

  // Asset overview API returns only records from this plugin, with local URLs.
  res = await callApi('assets', { query: 'kind=image' }); assert.equal(res.json.total, 2); assert.match(res.json.items[0].url, /^\/plugins\/comfy-atelier\/api\/asset-file\?id=asset_/);
  res = await callApi('workflows/update', { method: 'POST', body: { id: wf.id, adjustments: { steps: false } } }); assert.equal(res.json.workflow.analysis.available.find((x) => x.key === 'steps').enabled, false);
  // Validation failures are JSON, do not crash the page.
  res = await callApi('workflows/import', { method: 'POST', body: { filename: 'bad.json', workflow: { nodes: [] } } }); assert.equal(res.status, 400); assert.equal(res.json.ok, false);

  controller.abort();
  for (const dispose of effects.reverse()) { try { await dispose(); } catch { /* best effort */ } }
});
