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
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  // No skill: direct generation works.
  const direct = await svc.generate({ workflow: w.name, prompt: 'plain direct', wait_seconds: 0 });
  assert.equal(direct.ok, true); assert.equal(direct.status, 'submitted'); assert.equal(direct.pending, true);
  assert.equal(mock.state.requests.some((x) => x.startsWith('GET /history/')), false, 'wait_seconds=0 performs no history probe');
  const directDone = await svc.getTask(direct.taskId, { waitSeconds: 5 });
  assert.equal(directDone.status, 'succeeded'); assert.equal(directDone.assetCount, 1);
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
  const { svc } = await setup(t, { delayPolls: 0 }, {}, null, wake.api);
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
  const { svc } = await setup(t, { delayPolls: 0 }, {}, null, wake.api);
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

  const disabled = await setup(t, { delayPolls: 0 }, { automation: { wakeOnComplete: false } }, null, wake.api);
  const wd = await disabled.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const rd = await disabled.svc.generate({ workflow: wd.id, prompt: 'disabled wake', wait_seconds: 0, __session: { id: 'web_disabled', permission: 'full' } });
  await disabled.svc.backgroundTick();
  assert.equal((await disabled.svc.taskRecord(rd.taskId)).wakeState, 'disabled'); assert.equal(wake.calls.length, 0);

  const noSession = await setup(t, { delayPolls: 0 }, {}, null, wake.api);
  const wn = await noSession.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const rn = await noSession.svc.generate({ workflow: wn.id, prompt: 'no session', wait_seconds: 0 });
  await noSession.svc.backgroundTick();
  assert.equal((await noSession.svc.taskRecord(rn.taskId)).wakeState, 'no-session'); assert.equal(wake.calls.length, 0);
});

test('failed tasks wake with failure guidance and old terminal tasks are never replayed', async (t) => {
  const wake = makeWakeSessions();
  const failed = await setup(t, { delayPolls: 0, viewFailures: 1 }, {}, null, wake.api);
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
  const { svc } = await setup(t, { delayPolls: 0 }, {}, null, sessions);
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

test('multi-candidate routing leaves the choice to the Agent and never hardcodes hits[0]', async (t) => {
  const { svc } = await setup(t);
  const a = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow(), name: 'Basic Recipe', triggers: ['书房'] });
  const b = await svc.library.importWorkflow({ filename: 'selector.json', workflow: selectorWorkflow(), name: 'Rich Recipe', triggers: ['书房夜景'] });
  const hits = await svc.matchWorkflows('来个书房夜景');
  assert.equal(hits.length, 2); assert.equal(hits[0].id, b.id);
  const ctx = svc.buildRoutingContext(hits);
  assert.ok(ctx.includes(a.id) && ctx.includes(b.id)); assert.match(ctx, /请根据用户的真实意图选择/); assert.match(ctx, /不要把命中长度或列表先后当作选择依据/);
  assert.equal(ctx.includes(`workflow="${hits[0].id}"`), false); assert.equal(ctx.includes('workflow="'), false);
  const single = svc.buildRoutingContext([hits[1]]); assert.match(single, new RegExp(`workflow="${a.id}"`));
});

test('zero wait returns submitted without history and configured max governs status/task waits', async (t) => {
  const { svc, mock } = await setup(t, {}, { timeouts: { pollMs: 200, defaultWaitSeconds: 5, maxWaitSeconds: 5, requestMs: 4000 } });
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'zero wait', wait_seconds: '0' });
  assert.equal(r.status, 'submitted'); assert.equal(r.pending, true);
  assert.equal(mock.state.requests.some((x) => x.startsWith('GET /history/')), false);
  let captured = null; const originalWait = svc.waitForTask.bind(svc);
  svc.waitForTask = async (taskId, opts) => { captured = opts.waitSeconds; return originalWait(taskId, { ...opts, waitSeconds: 0 }); };
  await svc.getTask(r.taskId, { waitSeconds: '7' }); assert.equal(captured, 5);
  await assert.rejects(() => svc.getTask(r.taskId, { waitSeconds: '7x' }), (e) => e.code === 'INVALID_INPUT' && /上限为 5 秒/.test(e.message));
});

test('optional templates render into node prompts while free-form prompt mode remains unchanged', async (t) => {
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await svc.library.updateWorkflow(w.id, { promptTemplate: '{{subject}} at {{lighting}}', negativeTemplate: '{{avoid}}, blur' });
  const r = await svc.generate({ workflow: w.id, template_vars: { subject: 'glass harbour', lighting: 'night', avoid: 'text' }, wait_seconds: 5 });
  assert.equal(r.status, 'succeeded');
  const sent = mock.state.submitted[0].body.prompt;
  assert.equal(sent['2'].inputs.text, 'glass harbour at night'); assert.equal(sent['3'].inputs.text, 'text, blur');
  const rec = await svc.taskRecord(r.taskId); assert.deepEqual(rec.templateUsed.positiveUsed, ['subject', 'lighting']); assert.match(rec.warnings.join('\n'), /使用工作流提示词模板/);
  const before = mock.state.submitted.length;
  await assert.rejects(() => svc.generate({ workflow: w.id, template_vars: { subject: 'cat' }, wait_seconds: 5 }), (e) => e.code === 'TEMPLATE_VAR_MISSING');
  await assert.rejects(() => svc.generate({ workflow: w.id, prompt: 'free', template_vars: { subject: 'cat' }, wait_seconds: 5 }), (e) => e.code === 'INVALID_INPUT');
  assert.equal(mock.state.submitted.length, before);
  const free = await svc.generate({ workflow: w.id, prompt: 'free-form prompt', wait_seconds: 5 }); assert.equal(free.status, 'succeeded');
});

test('optional VRAM guard warns or blocks before submission without changing default generation', async (t) => {
  const warn = await setup(t, {}, { automation: { vramGuard: true, vramGuardMode: 'warn', vramRequiredMiB: 64 } });
  const w = await warn.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await warn.svc.generate({ workflow: w.id, prompt: 'guard warn', wait_seconds: 5 });
  assert.equal(r.status, 'succeeded'); assert.match(r.vramNotice, /显存守卫/); assert.match(r.userReplyRule, /vramNotice/); const rec = await warn.svc.taskRecord(r.taskId);
  assert.equal(rec.vramGuard.status, 'warn'); assert.equal(rec.vramGuard.freeMiB, 8); assert.match(rec.warnings.join('\n'), /显存守卫/);
  const block = await setup(t, {}, { automation: { vramGuard: true, vramGuardMode: 'block', vramRequiredMiB: 64 } });
  const wb = await block.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await assert.rejects(() => block.svc.generate({ workflow: wb.id, prompt: 'guard block', wait_seconds: 5 }), (e) => e.code === 'INSUFFICIENT_VRAM' && e.details.requiredMiB === 64);
  assert.equal(block.mock.state.submitted.length, 0); assert.equal(block.mock.state.requests.includes('POST /prompt'), false);
});

test('submission reports busy queue non-blockingly and queue view maps only own active tasks', async (t) => {
  const { svc, mock } = await setup(t, { queue: { queue_running: [['x', 'manual-running', {}, {}]], queue_pending: [['y', 'manual-wait', {}, {}]] } });
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'busy hint', wait_seconds: 0 });
  assert.deepEqual(r.queueAtSubmit, { known: true, running: 1, pending: 1, ahead: 2 });
  const rec = await svc.taskRecord(r.taskId); assert.match(rec.warnings.join('\n'), /已有 2 个任务/);
  const q = await svc.queueSnapshot(); assert.equal(q.known, true); assert.equal(q.total, 2); assert.equal(q.ownTasks[0].queueState, 'not-reported');
  mock.state.queue.queue_pending.push(['z', rec.promptId, {}, {}]);
  const q2 = await svc.queueSnapshot(); assert.equal(q2.ownTasks[0].queueState, 'pending'); assert.equal(q2.ownTasks[0].pendingPosition, 2);
});

test('cancel removes only a pending prompt and sends targeted interrupt only for an owned running prompt', async (t) => {
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const pending = await svc.generate({ workflow: w.id, prompt: 'cancel pending', wait_seconds: 0 });
  const pendingRec = await svc.taskRecord(pending.taskId);
  mock.state.withholdHistory.add(`mock-${1}`);
  mock.state.queue = { queue_running: [['r0', 'manual-running', {}, {}]], queue_pending: [['p0', 'manual-wait', {}, {}], ['p1', pendingRec.promptId, {}, {}]] };
  const removed = await svc.cancelTask(pending.taskId);
  assert.equal(removed.status, 'cancelled'); assert.equal(removed.outcome, 'removed-from-queue');
  assert.deepEqual(mock.state.queueDeletes, [pendingRec.promptId]); assert.deepEqual(mock.state.queue.queue_pending.map((x) => x[1]), ['manual-wait']); assert.equal(mock.state.interrupts.length, 0);
  await svc.backgroundTick(); assert.equal((await svc.taskRecord(pending.taskId)).wakeState, 'handled');

  const running = await svc.generate({ workflow: w.id, prompt: 'cancel running', wait_seconds: 0 });
  const runningRec = await svc.taskRecord(running.taskId);
  mock.state.queue = { queue_running: [['m0', 'manual-running', {}, {}], ['x1', runningRec.promptId, {}, {}]], queue_pending: [] };
  const asked = await svc.cancelTask(running.taskId); assert.equal(asked.status, 'cancelling'); assert.equal(asked.pending, true);
  assert.deepEqual(mock.state.interrupts, [{ prompt_id: runningRec.promptId }]); assert.equal(mock.state.queue.queue_running.some((x) => x[1] === 'manual-running'), true);
  assert.equal((await svc.cancelTask(running.taskId)).outcome, 'already-requested'); assert.equal(mock.state.interrupts.length, 1, 'duplicate cancel is idempotent');
  mock.state.interruptedHistory.add(runningRec.promptId);
  await svc.backgroundTick(); const done = await svc.taskRecord(running.taskId);
  assert.equal(done.status, 'cancelled'); assert.equal(done.error.code, 'USER_CANCELLED'); assert.equal(done.wakeState, 'handled');
});

test('statistics exposes aggregate summaries to tools without private prompts and local ledger only in console mode', async (t) => {
  const { svc } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await svc.generate({ workflow: w.id, prompt: 'ledger private phrase', overrides: { seed: 12345 }, wait_seconds: 5 });
  const model = await svc.statistics({ include_ledger: true }, { forModel: true });
  assert.equal(model.totalTasks, 1); assert.equal(model.counts.succeeded, 1); assert.equal(model.successRate, 100); assert.equal(model.topSeeds[0].seed, 12345);
  assert.equal(JSON.stringify(model).includes('ledger private phrase'), false); assert.equal(model.ledger.items[0].prompt, undefined); assert.equal(model.ledger.items[0].applied, undefined);
  const local = await svc.statistics({ query: 'private' }, { forModel: false });
  assert.equal(local.ledger.matched, 1); assert.equal(local.ledger.items[0].prompt, 'ledger private phrase'); assert.equal(local.ledger.items[0].applied.seed, 12345);
});

test('manual archive cleanup is selective, recoverable and safe after a task is reported handled', async (t) => {
  const { svc } = await setup(t, {}, { storage: { cleanupMode: 'manual', retentionDays: 1, keepLatest: 1, cleanupAction: 'archive' } });
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const first = await svc.generate({ workflow: w.id, prompt: 'old archived private', wait_seconds: 5 });
  const second = await svc.generate({ workflow: w.id, prompt: 'recent kept', wait_seconds: 5 });
  const old3 = new Date(Date.now() - 3 * 86400000).toISOString(), old2 = new Date(Date.now() - 2 * 86400000).toISOString();
  await svc.tasks.update((s) => { const a = s.tasks.find((x) => x.taskId === first.taskId), b = s.tasks.find((x) => x.taskId === second.taskId); a.createdAt = old3; a.completedAt = old3; a.updatedAt = old3; b.createdAt = old2; b.completedAt = old2; b.updatedAt = old2; });
  const oldAsset = (await svc.assets.list({ taskId: first.taskId })).items[0]; const oldPath = (await svc.assets.fileInfo(oldAsset.id)).abs;
  const preview = await svc.cleanupPreview(); assert.equal(preview.eligibleTasks, 1); assert.equal(preview.eligibleAssets, 1); assert.ok(preview.eligibleBytes > 0);
  const res = await svc.runCleanup('manual');
  assert.equal(res.removedTasks, 1); assert.equal(res.removedAssets, 1); assert.equal(res.action, 'archive'); assert.ok(res.archiveId);
  assert.equal((await svc.taskRecord(first.taskId)), null); assert.equal((await svc.taskRecord(second.taskId))?.status, 'succeeded'); assert.equal((await svc.assets.list({ taskId: first.taskId })).total, 0);
  await assert.rejects(() => fs.access(oldPath));
  const archiveRoot = path.join(svc.root, 'archive', res.archiveId); const manifest = JSON.parse(await fs.readFile(path.join(archiveRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.tasks[0].prompt, 'old archived private'); assert.equal(manifest.assets[0].fileArchived, true);
  const archivedFile = path.join(archiveRoot, 'assets', manifest.assets[0].storedFile); assert.equal((await fs.stat(archivedFile)).size, manifest.assets[0].size);
});

test('delete cleanup removes media without touching earlier archives, and automatic mode needs a baseline then observes the policy', async (t) => {
  const { svc } = await setup(t, {}, { storage: { cleanupMode: 'manual', retentionDays: 1, keepLatest: 0, cleanupAction: 'archive' } });
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const first = await svc.generate({ workflow: w.id, prompt: 'archived copy', wait_seconds: 5 });
  const old = new Date(Date.now() - 3 * 86400000).toISOString();
  await svc.tasks.update((s) => { const t = s.tasks.find((x) => x.taskId === first.taskId); t.createdAt = old; t.completedAt = old; t.updatedAt = old; });
  const archived = await svc.runCleanup('manual'); const oldArchiveFile = path.join(svc.root, 'archive', archived.archiveId, 'assets', JSON.parse(await fs.readFile(path.join(svc.root, 'archive', archived.archiveId, 'manifest.json'), 'utf8')).assets[0].storedFile);
  const baseRaw = await svc.getRawConfig();
  svc.getRawConfig = async () => ({ ...baseRaw, storage: { cleanupMode: 'auto', retentionDays: 1, keepLatest: 0, cleanupAction: 'delete' } });
  const second = await svc.generate({ workflow: w.id, prompt: 'delete media', wait_seconds: 5 });
  await svc.tasks.update((s) => { const t = s.tasks.find((x) => x.taskId === second.taskId); t.createdAt = old; t.completedAt = old; t.updatedAt = old; });
  await svc.backgroundTick(); assert.equal((await svc.taskRecord(second.taskId))?.status, 'succeeded', 'first auto tick only establishes cadence baseline');
  await svc.maintenance.update((s) => { s.lastAutoCleanupAt = new Date(Date.now() - 25 * 3600000).toISOString(); });
  await svc.backgroundTick(); assert.equal((await svc.taskRecord(second.taskId))?.status, 'succeeded', 'cleanup runs outside the tick, not before it returns');
  for (let i = 0; i < 200 && svc.cleanupRunning; i++) await new Promise((resolve) => setTimeout(resolve, 2));
  assert.equal(svc.cleanupRunning, false);
  assert.equal(await svc.taskRecord(second.taskId), null); assert.equal((await svc.assets.list({})).total, 0);
  assert.equal((await fs.stat(oldArchiveFile)).isFile(), true, 'automatic cleanup never deletes prior archives');
  const dirs = (await fs.readdir(path.join(svc.root, 'archive'))).filter((x) => x !== archived.archiveId); assert.equal(dirs.length, 1);
  const delManifest = JSON.parse(await fs.readFile(path.join(svc.root, 'archive', dirs[0], 'manifest.json'), 'utf8')); assert.equal(delManifest.action, 'delete'); assert.equal(delManifest.assets[0].fileArchived, false);
  const m = await svc.cleanupPreview(); assert.equal(m.lastAutoCleanupAt != null, true); assert.match(m.explanation, /彻底删除/);
});

test('VRAM guard can target an explicit GPU and reports unknown selected devices without blocking', async (t) => {
  const devices = [
    { name: 'GPU-Low', type: 'cuda', vram_free: 100 * 1048576, vram_total: 1024 * 1048576 },
    { name: 'GPU-High', type: 'cuda', vram_free: 4000 * 1048576, vram_total: 8000 * 1048576 },
  ];
  const auto = await setup(t, { devices }, { automation: { vramGuard: true, vramGuardMode: 'block', vramRequiredMiB: 1000, vramDeviceIndex: -1 } });
  const wa = await auto.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const ok = await auto.svc.generate({ workflow: wa.id, prompt: 'auto picks high', wait_seconds: 5 }); assert.equal(ok.status, 'succeeded');
  assert.equal((await auto.svc.taskRecord(ok.taskId)).vramGuard.device, 'GPU-High'); assert.equal((await auto.svc.taskRecord(ok.taskId)).vramGuard.selection, 'max-free');
  const explicit = await setup(t, { devices }, { automation: { vramGuard: true, vramGuardMode: 'block', vramRequiredMiB: 1000, vramDeviceIndex: 0 } });
  const we = await explicit.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await assert.rejects(() => explicit.svc.generate({ workflow: we.id, prompt: 'explicit low', wait_seconds: 5 }), (e) => e.code === 'INSUFFICIENT_VRAM' && e.details.device === 'GPU-Low');
  const missing = await setup(t, { devices }, { automation: { vramGuard: true, vramGuardMode: 'block', vramRequiredMiB: 1000, vramDeviceIndex: 7 } });
  const wm = await missing.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const fallback = await missing.svc.generate({ workflow: wm.id, prompt: 'missing selected', wait_seconds: 5 }); assert.equal(fallback.status, 'succeeded');
  assert.equal((await missing.svc.taskRecord(fallback.taskId)).vramGuard.status, 'unknown');
});

test('automatic cleanup runs outside the polling critical path and defers while own work is active', async (t) => {
  const free = await setup(t, {}, { storage: { cleanupMode: 'auto', retentionDays: 1, keepLatest: 0, cleanupAction: 'archive' } });
  await free.svc.maintenance.update((s) => { s.lastAutoCleanupAt = new Date(Date.now() - 25 * 3600000).toISOString(); });
  const calls = []; let release; const held = new Promise((resolve) => { release = resolve; });
  free.svc.runCleanup = async (reason) => { calls.push(reason); await held; return { ok: true }; };
  await free.svc.backgroundTick();
  assert.deepEqual(calls, ['auto'], 'scheduled without awaiting archive work'); release();
  const busy = await setup(t, { withholdHistory: true }, { storage: { cleanupMode: 'auto', retentionDays: 1, keepLatest: 0, cleanupAction: 'archive' } });
  const w = await busy.svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await busy.svc.generate({ workflow: w.id, prompt: 'active blocks cleanup', wait_seconds: 0 });
  const rec = await busy.svc.taskRecord(r.taskId); busy.mock.state.withholdHistory.add(rec.promptId);
  await busy.svc.maintenance.update((s) => { s.lastAutoCleanupAt = new Date(Date.now() - 25 * 3600000).toISOString(); });
  const deferred = []; busy.svc.runCleanup = async (reason) => { deferred.push(reason); return { ok: true }; };
  await busy.svc.backgroundTick(); assert.equal(deferred.length, 0, 'active task defers auto cleanup'); assert.equal(ACTIVE_STATUS((await busy.svc.taskRecord(r.taskId)).status), true);
});

test('uncertain queue removal persists cancellation intent, reports not-reported, then reconciles safely', async (t) => {
  const { svc, mock } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'uncertain remove', wait_seconds: 0 }); const rec = await svc.taskRecord(r.taskId);
  mock.state.withholdHistory.add(rec.promptId); mock.state.queue = { queue_running: [], queue_pending: [['p', rec.promptId, {}, {}]] };
  const client = svc.clientFor(await svc.config()); const original = client.queueActivity.bind(client); let probes = 0;
  client.queueActivity = async (...args) => (++probes === 2 ? { known: false, active: null, running: 0, pending: 0, runningIds: [], pendingIds: [], error: 'synthetic probe failure' } : original(...args));
  const answer = await svc.cancelTask(r.taskId); client.queueActivity = original;
  assert.equal(answer.outcome, 'remove-unconfirmed'); assert.equal(answer.status, 'cancelling');
  let saved = await svc.taskRecord(r.taskId); assert.equal(saved.cancelStage, 'remove-requested'); assert.equal(saved.wakeState, 'handled');
  const q = await svc.queueSnapshot(); assert.equal(q.ownTasks[0].queueState, 'cancelling-not-reported');
  await svc.tasks.update((s) => { s.tasks.find((x) => x.taskId === saved.taskId).cancelRequestedAt = new Date(Date.now() - 3000).toISOString(); });
  await svc.backgroundTick(); saved = await svc.taskRecord(r.taskId);
  assert.equal(saved.status, 'cancelled'); assert.equal(saved.wakeState, 'handled'); assert.equal(saved.cancelStage, 'remove-requested');
});

test('storage audit reports orphan records, missing files and unindexed files without modifying anything', async (t) => {
  const { svc } = await setup(t);
  const w = await svc.library.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const r = await svc.generate({ workflow: w.id, prompt: 'audit original', wait_seconds: 5 }); const rec = await svc.taskRecord(r.taskId);
  const realPath = (await svc.assets.fileInfo(rec.assetIds[0])).abs; await fs.rm(realPath);
  const orphanTask = 'task_' + 'a'.repeat(12); const res = await svc.assets.reserve(orphanTask, 'orphan.png'); await fs.writeFile(res.abs, Buffer.from('orphan-bytes'));
  await svc.assets.register(res, { taskId: orphanTask, fileName: 'orphan.png', size: 12, workflowId: 'wf_orphan', workflowName: 'orphan', workflowKind: 'image', nodeId: '1', outputKey: 'images' }, 'image/png');
  await fs.writeFile(path.join(svc.root, 'assets', 'unindexed.png'), Buffer.from('stray'));
  const before = JSON.stringify(await svc.tasks.read()); const preview = await svc.cleanupPreview();
  assert.equal(preview.audit.orphanAssetRecords, 1); assert.equal(preview.audit.missingAssetFiles, 1); assert.equal(preview.audit.orphanDiskFiles, 1);
  assert.match(preview.audit.note, /只读核对/); assert.equal(JSON.stringify(await svc.tasks.read()), before); await assert.rejects(() => fs.access(realPath));
});

function ACTIVE_STATUS(status) { return ['submitted', 'running', 'cancelling'].includes(status); }
