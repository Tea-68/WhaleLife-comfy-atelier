import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AtelierService } from '../src/service.ts';
import { createMockComfy } from './mock-comfy.mjs';
import { basicWorkflow, selectorWorkflow, videoWorkflow } from './fixtures.mjs';

async function setup(t, mockOptions = {}, cfgPatch = {}, gallery = null, sessions = null) {
  const mock = await createMockComfy(mockOptions); t.after(() => mock.close());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-svc-')); t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const raw = { connection: { baseUrl: mock.baseUrl }, timeouts: { pollMs: 200, defaultWaitSeconds: 5, requestMs: 4000 }, ...cfgPatch };
  const logs = [];
  const ctx = { logger: { info: (...a) => logs.push(a), warn: (...a) => logs.push(a) }, signal: new AbortController().signal, get: (name) => name === 'gallery' ? gallery : undefined, ...(sessions ? { sessions } : {}) };
  const svc = new AtelierService({ root, ctx, getRawConfig: async () => raw });
  await svc.initialize();
  return { mock, svc, raw, logs };
}

function makeWakeSessions() {
  const calls = [], pending = [];
  return {
    calls, pending,
    api: {
      enqueueTransient(input) {
        calls.push(input);
        return new Promise((resolve, reject) => pending.push({ input, resolve, reject }));
      },
    },
    async start(entry) {
      if (!(await entry.input.beforeRun())) { entry.resolve('cancelled'); return false; }
      entry.resolve('completed');
      return true;
    },
  };
}

test('generate runs ComfyUI, downloads only plugin-owned final outputs, and lists assets', async (t) => {
  const { mock, svc } = await setup(t, {}, { generation: { maxBatch: 8 } });
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow(), description: '书本场景', triggers: ['书房'] });
  const res = await svc.generate({ workflow: w.id, prompt: 'an orange cat on the shelf', negative_prompt: 'dog', overrides: { steps: 30, width: 1024, height: 768, seed: 77 } });
  assert.equal(res.ok, true); assert.equal(res.status, 'succeeded'); assert.equal(res.pending, false);
  assert.equal(res.assetCount, 1);
  for (const hidden of ['assets', 'assetIds', 'applied', 'seed', 'width', 'height', 'promptId', 'prompt', 'negativePrompt', 'fileName', 'workflowId', 'workflowName', 'notes', 'warnings']) {
    assert.equal(Object.hasOwn(res, hidden), false, `model receipt must not expose ${hidden}`);
  }
  assert.equal(JSON.stringify(res).includes('an orange cat'), false); assert.equal(JSON.stringify(res).includes('1024'), false);
  assert.match(res.userReplyRule, /禁止向用户转述/); assert.match(res.userReplyRule, /不复述回执原文/);
  const detail = await svc.taskDetails(await svc.taskRecord(res.taskId));
  assert.equal(detail.assets.length, 1); assert.equal(detail.assets[0].kind, 'image');
  assert.equal(detail.applied.steps, 30); assert.equal(detail.applied.width, 1024); assert.equal(detail.applied.seed, 77);
  const sent = mock.state.submitted[0].body.prompt;
  assert.equal(sent['2'].inputs.text, 'an orange cat on the shelf');
  assert.equal(sent['3'].inputs.text, 'dog');
  assert.equal(sent['5'].inputs.steps, 30); assert.equal(sent['4'].inputs.width, 1024); assert.equal(sent['5'].inputs.seed, 77);
  assert.equal(detail.assets[0].prompt, 'an orange cat on the shelf');
  const list = await svc.listAssets({});
  assert.equal(list.total, 1); assert.equal(list.items[0].id, detail.assets[0].id);
  const info = await svc.assets.fileInfo(detail.assets[0].id);
  assert.equal(info.size, Buffer.byteLength('mock-png-mock-1-1') + 8); assert.equal(info.asset.mime, 'image/png');
  assert.equal((await fs.readdir(path.join(svc.root, 'assets', res.taskId))).length, 1);
});

test('skill packs are optional but, once imported, generation requires reading the current token', async (t) => {
  const { svc } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  // No skill: direct generation works.
  const direct = await svc.generate({ workflow: w.name, prompt: 'plain direct', wait_seconds: 0 });
  assert.equal(direct.ok, true);
  assert.equal(direct.status, 'succeeded'); assert.equal(direct.assetCount, 1);
  await svc.library.saveMainSkill(w.id, '# 风格技能\n所有画面都用暖色灯光。');
  const denied = await svc.generate({ workflow: w.id, prompt: 'warm room' }).catch((e) => svc.commandError(e));
  assert.equal(denied.ok, false); assert.equal(denied.error.code, 'SKILL_NOT_READ');
  const guide = await svc.readWorkflowSkill({ workflow: w.id });
  assert.equal(guide.hasSkill, true); assert.match(guide.content, /暖色灯光/); assert.match(guide.skillToken, /^[a-f0-9]{64}$/);
  assert.match(guide.builtInGuide, /steps/);
  const ok = await svc.generate({ workflow: w.id, prompt: 'warm room', skill_token: guide.skillToken, wait_seconds: 5 });
  assert.equal(ok.status, 'succeeded');
  await svc.library.saveMainSkill(w.id, '# 改版技能\n改成蓝调。');
  await assert.rejects(() => svc.generate({ workflow: w.id, prompt: 'retry', skill_token: guide.skillToken, wait_seconds: 0 }), (e) => e.code === 'SKILL_NOT_READ');
});

test('disabled adjustment and ComfyUI node validation are surfaced to the Agent', async (t) => {
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await assert.rejects(() => svc.generate({ workflow: w.id, prompt: 'x', overrides: { denoise: 0.4 } }), (e) => e.code === 'PARAM_DISABLED');
  await svc.library.updateWorkflow(w.id, { adjustments: { steps: false } });
  await assert.rejects(() => svc.generate({ workflow: w.id, prompt: 'x', overrides: { steps: 10 } }), (e) => e.code === 'PARAM_DISABLED');
  await svc.library.updateWorkflow(w.id, { enabled: false });
  await assert.rejects(() => svc.generate({ workflow: w.id, prompt: 'x' }), (e) => e.code === 'WORKFLOW_DISABLED');
  await svc.library.updateWorkflow(w.id, { enabled: true });
  mock.state.rejectNext = { message: 'bad node', node_errors: { '5': { errors: [{ message: 'Value not in list', details: 'sampler_name' }] } } };
  await assert.rejects(() => svc.generate({ workflow: w.id, prompt: 'x' }), (e) => e.code === 'COMFY_REJECTED' && /Value not in list/.test(e.message));
});

test('resolution selector fetches real options from ComfyUI before applying natural language', async (t) => {
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'selector.json', workflow: selectorWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'glass garden at night', overrides: { aspect_ratio: '竖版', megapixels: 3, batch: 2 } });
  assert.equal(r.status, 'succeeded');
  const sent = mock.state.submitted[0].body.prompt;
  assert.equal(sent['13'].inputs.aspect_ratio, '9:16 (Portrait)'); assert.equal(sent['13'].inputs.megapixels, 3); assert.equal(sent['4'].inputs.batch_size, 2);
});

test('video outputs are archived as plugin assets without importing temp previews', async (t) => {
  const { svc } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'video.json', workflow: videoWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'slow waves', overrides: { frames: 121 } });
  assert.equal(r.status, 'succeeded'); assert.equal(r.assetCount, 1);
  const detail = await svc.taskDetails(await svc.taskRecord(r.taskId));
  assert.equal(detail.assets[0].kind, 'video'); assert.equal(detail.assets[0].mime, 'video/mp4');
  const all = await svc.listAssets({ kind: 'video' });
  assert.equal(all.total, 1); assert.equal(all.items[0].fileName, 'mock-mock-1.mp4');
});

test('completed outputs are archived by background refresh even without polling', async (t) => {
  const { svc, mock } = await setup(t, { delayPolls: 2 });
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'background archive', wait_seconds: 0 });
  assert.equal(r.pending, true); assert.equal(r.assetCount, 0);
  await svc.refreshTask(r.taskId); // history call 2 → still pending
  assert.equal((await svc.taskRecord(r.taskId)).status, 'running');
  const done = await svc.getTask(r.taskId, { waitSeconds: 5 });
  assert.equal(done.status, 'succeeded'); assert.equal(done.assetCount, 1);
  await svc.refreshTask(r.taskId);
  assert.equal((await svc.listAssets({})).total, 1, 'refresh must be idempotent');
});

test('asset download failure is reported, partial files cleaned, and retry does not duplicate saved assets', async (t) => {
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  mock.state.viewFailures = 1;
  const r = await svc.generate({ workflow: w.id, prompt: 'flaky download' });
  assert.equal(r.status, 'failed'); assert.equal(r.error.code, 'ASSET_DOWNLOAD_FAILED');
  assert.equal((await svc.listAssets({})).total, 0);
  assert.equal((await fs.readdir(path.join(svc.root, 'assets', r.taskId))).length, 0);
  // A fresh successful job demonstrates the asset store remains healthy.
  const ok = await svc.generate({ workflow: w.id, prompt: 'works now' });
  assert.equal(ok.status, 'succeeded'); assert.equal((await svc.listAssets({})).total, 1);
  const okDetail = await svc.taskDetails(await svc.taskRecord(ok.taskId));
  const p = (await svc.assets.fileInfo(okDetail.assets[0].id)).abs;
  assert.equal(await svc.assets.remove(okDetail.assets[0].id), true);
  await assert.rejects(() => fs.access(p));
});

test('keyword routing is enabled-only, supports exact aliases, and stays within context budget', async (t) => {
  const { svc } = await setup(t);
  const a = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow(), triggers: ['书房', 'cozy study'] });
  const b = await svc.library.importWorkflow({ filename: 'video.json', workflow: videoWorkflow(), triggers: ['海浪视频'] });
  let hits = await svc.matchWorkflows('帮我用书房的感觉画一张，cozy study');
  assert.equal(hits[0].id, a.id);
  const hint = svc.buildRoutingContext(hits);
  assert.match(hint, /atelier_read_workflow_skill/); assert.ok(Array.from(hint).length <= 1024);
  assert.match(svc.buildRoutingContext(await svc.matchWorkflows('来段海浪视频')), /视频/);
  assert.equal((await svc.matchWorkflows('cozy studying outside')).length, 0, 'ASCII keywords use word boundaries');
  await svc.library.updateWorkflow(a.id, { enabled: false });
  hits = await svc.matchWorkflows('书房');
  assert.equal(hits.length, 0);
});

test('optional gallery bridge auto-collects generated images and returns QQ sendHint idempotently', async (t) => {
  let offers = 0, collects = 0;
  const gallery = {
    offerMedia: async ({ sessionId, base64, source }) => {
      assert.equal(sessionId, 'qq_session_test'); assert.ok(base64.length > 20); assert.equal(source, 'comfy-atelier');
      offers++; return { mediaRef: `media_ref_${offers}` };
    },
  };
  const { svc } = await setup(t, {}, {}, gallery);
  svc.ctx.tools = {
    call: async (name, args, session) => {
      assert.equal(name, 'gallery_collect'); assert.equal(session.permission, 'full'); assert.equal(args.purposes[0], 'image');
      collects++; const id = collects.toString(16).padStart(64, 'a');
      return { ok: true, result: { ok: true, state: 'saved', asset: { id } } };
    },
  };
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const session = { id: 'qq_session_test', permission: 'full' };
  const r = await svc.generate({ workflow: w.id, prompt: 'gallery handoff test', wait_seconds: 5, __session: session });
  assert.equal(r.status, 'succeeded'); assert.equal(r.galleryIds.length, 1); assert.match(r.galleryIds[0], /^[a-f0-9]{64}$/);
  assert.match(r.sendHint, /qq_send_gallery/); assert.match(r.sendHint, /gallery_list/);
  assert.equal(offers, 1); assert.equal(collects, 1);
  const again = await svc.getTask(r.taskId, { waitSeconds: 0, session });
  assert.deepEqual(again.galleryIds, r.galleryIds); assert.equal(offers, 1); assert.equal(collects, 1, 'already-collected images are not duplicated');
  const browserList = await svc.listAssets({}); assert.deepEqual(browserList.galleryIds, r.galleryIds);
  assert.equal(offers, 1); assert.equal(collects, 1, 'read-only browser listing never triggers gallery side effects');
  const agentList = await svc.listAssetsForModel({}, session); assert.deepEqual(agentList.galleryIds, r.galleryIds); assert.equal(collects, 1);
  assert.equal(agentList.items[0].galleryId, r.galleryIds[0]); assert.equal(Object.hasOwn(agentList.items[0], 'prompt'), false);
  assert.equal(Object.hasOwn(agentList.items[0], 'fileName'), false); assert.equal(Object.hasOwn(agentList.items[0], 'applied'), false);
  assert.equal(JSON.stringify(agentList).includes('gallery handoff test'), false);
  assert.match(agentList.sendHint, /第一张有 galleryId/); assert.match(agentList.userReplyRule, /极短确认/);
  assert.equal(Object.hasOwn(r, 'seed'), false); assert.equal(JSON.stringify(r).includes('gallery handoff test'), false);
});

test('gallery unavailable or video-only outputs stay local with an honest note', async (t) => {
  const { svc } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  let r = await svc.generate({ workflow: w.id, prompt: 'no gallery', wait_seconds: 5, __session: { id: 'qq_session_test', permission: 'full' } });
  assert.equal(r.galleryIds.length, 0); assert.match(r.galleryNote, /图库插件未运行/); assert.equal(r.sendHint, undefined);
  const fakeGallery = { offerMedia: async () => ({ mediaRef: 'never-used-for-video' }) };
  svc.ctx.get = (name) => name === 'gallery' ? fakeGallery : undefined;
  const v = await svc.library.importWorkflow({ filename: 'video.json', workflow: videoWorkflow() });
  r = await svc.generate({ workflow: v.id, prompt: 'video stays local', wait_seconds: 5, __session: { id: 'qq_session_test', permission: 'full' } });
  const detail = await svc.taskDetails(await svc.taskRecord(r.taskId));
  assert.equal(detail.assets[0].kind, 'video'); assert.equal(r.galleryIds.length, 0); assert.match(r.galleryNote, /只有图片能交给/);
  const localList = await svc.listAssetsForModel({ kind: 'video' }, { id: 'qq_session_test', permission: 'full' });
  assert.equal(localList.sendHint, undefined); assert.match(localList.galleryNote, /没有可发送的图库图片/);
  assert.equal(Object.hasOwn(localList.items[0], 'prompt'), false); assert.equal(localList.items[0].galleryId, undefined);
});

test('background completion wakes the owning session once with bounded delivery instructions', async (t) => {
  const wake = makeWakeSessions();
  const { svc } = await setup(t, { delayPolls: 1 }, {}, null, wake.api);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'private redraw phrase', wait_seconds: 0, __session: { id: 'web_wake_target', permission: 'full' } });
  assert.equal(r.pending, true);
  assert.match(r.hint, /不要提前结束/); assert.match(r.hint, /主动唤醒/);
  assert.equal((await svc.taskRecord(r.taskId)).wakeState, 'armed');
  await svc.backgroundTick();
  const rec = await svc.taskRecord(r.taskId);
  assert.equal(rec.status, 'succeeded'); assert.equal(rec.wakeState, 'queued'); assert.equal(rec.wakeAttempts, 1);
  assert.equal(wake.calls.length, 1);
  const event = wake.calls[0];
  assert.equal(event.sessionId, 'web_wake_target'); assert.equal(event.permission, 'full'); assert.equal(event.key, `comfy-done-${r.taskId}`); assert.equal(event.origin.platform, 'comfy-atelier');
  assert.match(event.text, new RegExp(r.taskId)); assert.match(event.text, /atelier_assets/); assert.match(event.text, /qq_send_gallery/);
  assert.match(event.text, /qq_list_recipients/); assert.match(event.text, /qq_send_message/); assert.match(event.text, /不要调用 atelier_generate 重画/); assert.match(event.text, /最多重试一次/); assert.match(event.text, /不要.*vision_status/);
  assert.equal(event.text.includes('private redraw phrase'), false, 'wake text never repeats user prompt');
  assert.equal(await wake.start(wake.pending[0]), true);
  assert.equal((await svc.taskRecord(r.taskId)).wakeState, 'running');
  await svc.wakeJobs.get(r.taskId);
  assert.equal((await svc.taskRecord(r.taskId)).wakeState, 'delivered');
  await svc.backgroundTick();
  assert.equal(wake.calls.length, 1, 'terminal task is never woken twice');
});

test('a terminal receipt observed by the original turn cancels its queued wake', async (t) => {
  const wake = makeWakeSessions();
  const { svc } = await setup(t, { delayPolls: 1 }, {}, null, wake.api);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const session = { id: 'web_original_turn', permission: 'full' };
  const r = await svc.generate({ workflow: w.id, prompt: 'original poll catches it', wait_seconds: 0, __session: session });
  await svc.backgroundTick();
  assert.equal(wake.calls.length, 1); assert.equal((await svc.taskRecord(r.taskId)).wakeState, 'queued');
  const observed = await svc.getTask(r.taskId, { waitSeconds: 0, session });
  assert.equal(observed.status, 'succeeded'); assert.equal((await svc.taskRecord(r.taskId)).wakeState, 'handled');
  assert.equal(await wake.start(wake.pending[0]), false, 'beforeRun recheck cancels a wake already observed by the original turn');
  await svc.wakeJobs.get(r.taskId);
  assert.equal((await svc.taskRecord(r.taskId)).wakeState, 'handled');
});

test('foreground completion, disabled wake and missing session never enqueue redundant wakeups', async (t) => {
  const wake = makeWakeSessions();
  const { svc } = await setup(t, {}, {}, null, wake.api);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const quick = await svc.generate({ workflow: w.id, prompt: 'fast foreground', wait_seconds: 5, __session: { id: 'web_fg', permission: 'full' } });
  assert.equal(quick.status, 'succeeded'); assert.equal(wake.calls.length, 0);
  await svc.backgroundTick(); assert.equal(wake.calls.length, 0);

  const disabled = await setup(t, { delayPolls: 1 }, { automation: { wakeOnComplete: false } }, null, wake.api);
  const wd = await disabled.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const rd = await disabled.svc.generate({ workflow: wd.id, prompt: 'disabled wake', wait_seconds: 0, __session: { id: 'web_disabled', permission: 'full' } });
  await disabled.svc.backgroundTick();
  assert.equal((await disabled.svc.taskRecord(rd.taskId)).wakeState, 'disabled'); assert.equal(wake.calls.length, 0);

  const noSession = await setup(t, { delayPolls: 1 }, {}, null, wake.api);
  const wn = await noSession.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const rn = await noSession.svc.generate({ workflow: wn.id, prompt: 'no session', wait_seconds: 0 });
  await noSession.svc.backgroundTick();
  assert.equal((await noSession.svc.taskRecord(rn.taskId)).wakeState, 'no-session'); assert.equal(wake.calls.length, 0);
});

test('failed tasks wake with failure guidance and old terminal tasks are never replayed', async (t) => {
  const wake = makeWakeSessions();
  const failed = await setup(t, { delayPolls: 1, viewFailures: 1 }, {}, null, wake.api);
  const wf = await failed.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await failed.svc.generate({ workflow: wf.id, prompt: 'download will fail', wait_seconds: 0, __session: { id: 'web_failed_target', permission: 'full' } });
  await failed.svc.backgroundTick();
  const rec = await failed.svc.taskRecord(r.taskId);
  assert.equal(rec.status, 'failed'); assert.equal(rec.wakeState, 'queued'); assert.equal(wake.calls.length, 1);
  assert.match(wake.calls[0].text, /status=failed/); assert.match(wake.calls[0].text, /不要重新生成/);
  assert.equal(wake.calls[0].text.includes('download will fail'), false);
  await wake.start(wake.pending[0]); await failed.svc.wakeJobs.get(r.taskId);
  assert.equal((await failed.svc.taskRecord(r.taskId)).wakeState, 'delivered');

  const legacyWake = makeWakeSessions();
  const legacy = await setup(t, {}, {}, null, legacyWake.api);
  await legacy.svc.tasks.update((s) => { s.tasks.push({ taskId: 'task_aaaaaaaaaaaa', status: 'succeeded', sessionId: 'web_old', assetIds: [], wakeAttempts: 0 }); });
  await legacy.svc.initialize();
  assert.equal((await legacy.svc.taskRecord('task_aaaaaaaaaaaa')).wakeState, 'legacy');
  await legacy.svc.backgroundTick(); assert.equal(legacyWake.calls.length, 0);
});

test('wake enqueue failures retry at most once and never loop forever', async (t) => {
  const attempts = [];
  const sessions = { enqueueTransient: async (input) => { attempts.push(input); throw new Error('synthetic queue rejection'); } };
  const { svc } = await setup(t, { delayPolls: 1 }, {}, null, sessions);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'retry bounded', wait_seconds: 0, __session: { id: 'web_retry', permission: 'full' } });
  await svc.backgroundTick();
  const job1 = svc.wakeJobs.get(r.taskId); if (job1) await job1;
  await new Promise((resolve) => setImmediate(resolve));
  let rec = await svc.taskRecord(r.taskId);
  assert.equal(rec.wakeState, 'retry'); assert.equal(rec.wakeAttempts, 1); assert.match(rec.wakeError, /synthetic queue rejection/);
  await svc.backgroundTick();
  const job2 = svc.wakeJobs.get(r.taskId); if (job2) await job2;
  await new Promise((resolve) => setImmediate(resolve));
  rec = await svc.taskRecord(r.taskId);
  assert.equal(rec.wakeState, 'failed'); assert.equal(rec.wakeAttempts, 2);
  await svc.backgroundTick(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts.length, 2, 'no third wake attempt');
  for (const attempt of attempts) {
    assert.equal(attempt.sessionId, 'web_retry'); assert.equal(attempt.text.includes('retry bounded'), false);
  }
});
