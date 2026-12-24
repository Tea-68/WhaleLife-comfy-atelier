import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessManager, buildLaunchPlan, environmentForPlan, inspectSilentStartup } from '../src/process-manager.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';

async function fakeRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-comfy-root-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await fs.writeFile(path.join(root, 'main.py'), '# fake entry for launch-plan tests\n');
  const venv = path.join(root, '.venv', 'Scripts');
  await fs.mkdir(venv, { recursive: true });
  await fs.writeFile(path.join(venv, 'python.exe'), 'fake');
  return root;
}

function fakeOps() {
  const ops = {
    alive: new Set(), info: new Map(), killed: [], plans: [], spawns: 0, onSpawn: null, listeners: [],
    isAlive(pid) { return this.alive.has(pid); },
    async inspect(pid) { return this.info.get(pid) || null; },
    spawnDetached(plan) {
      this.spawns++;
      const pid = 4000 + this.spawns;
      this.plans.push(plan);
      this.alive.add(pid);
      const executablePath = plan.kind === 'python' ? plan.expectedExe : plan.command;
      this.info.set(pid, { pid, executablePath, commandLine: plan.kind === 'python' ? `"${executablePath}" "${plan.mainPath}" --port 8188` : `"${plan.command}"`, creationDate: 'TEST-CREATION', parentPid: 1 });
      this.onSpawn?.(pid);
      return { pid };
    },
    async killTree(pid) {
      this.killed.push(pid);
      const down = (id) => {
        this.alive.delete(id);
        for (const info of this.info.values()) if (info.parentPid === id && this.alive.has(info.pid)) down(info.pid);
      };
      down(pid);
    },
    async findListenerPids() { return [...this.listeners]; },
    async findByExecutablePath(exe) { return [...this.info.values()].filter((x) => x.executablePath === exe && this.alive.has(x.pid)); },
  };
  return ops;
}

async function fixture(t, { online = false, cfg: extra = {}, autoOnlineAfterSpawn = true } = {}) {
  const root = await fakeRoot(t);
  const state = { online, now: 1_000_000_000_000, activity: { known: true, active: false, running: 0, pending: 0 } };
  const ops = fakeOps();
  if (autoOnlineAfterSpawn) ops.onSpawn = () => { state.online = true; };
  const raw = {
    connection: { baseUrl: 'http://127.0.0.1:8188' },
    local: { rootDir: root, launchMode: 'python' },
    automation: { autoStart: true, autoStop: true, idleMinutes: 15 },
    timeouts: { startSeconds: 10, requestMs: 3000 },
    ...extra,
  };
  const logs = [];
  const pm = new ProcessManager({
    root, getConfig: async () => raw, ops,
    makeClient: () => ({
      health: async () => state.online ? { online: true, version: 'test', devices: [] } : { online: false, error: 'offline' },
      queueActivity: async () => state.activity,
    }),
    logger: { info: (...a) => logs.push(a), warn: (...a) => logs.push(a) },
    now: () => state.now,
    sleep: async (ms) => { state.now += ms; },
  });
  await pm.initialize();
  return { root, raw, state, ops, pm, logs };
}

test('launch-plan discovery supports installed backend Python and executable preference', async (t) => {
  const root = await fakeRoot(t);
  let plan = await buildLaunchPlan({ local: { rootDir: root, launcherPath: '', launchMode: 'auto' } });
  assert.equal(plan.kind, 'python'); assert.equal(plan.port, 8188); assert.equal(plan.listenHost, '127.0.0.1');
  assert.equal(plan.command, path.join(root, '.venv', 'Scripts', 'python.exe'));
  assert.equal(plan.args[0], path.join(root, 'main.py'));
  assert.deepEqual(plan.args.slice(1), ['--listen', '127.0.0.1', '--port', '8188']);
  plan = await buildLaunchPlan({ connection: { baseUrl: 'http://127.0.0.1:9999' }, local: { rootDir: root, launchMode: 'python', extraArgs: '--lowvram --output "C:\\TestSandbox\\out folder"' } });
  assert.ok(plan.args.includes('--lowvram')); assert.ok(plan.args.includes('C:\\TestSandbox\\out folder')); assert.equal(plan.args[plan.args.indexOf('--port') + 1], '9999');
  const exe = path.join(root, 'Comfy Desktop.exe'); await fs.writeFile(exe, 'fake');
  plan = await buildLaunchPlan({ local: { rootDir: root, launcherPath: exe, launchMode: 'executable' } });
  assert.equal(plan.kind, 'executable'); assert.equal(plan.command, exe);
  await assert.rejects(() => buildLaunchPlan({ connection: { baseUrl: 'https://remote.example' }, local: { rootDir: root } }), (e) => e.code === 'REMOTE_NOT_MANAGED');
  await assert.rejects(() => buildLaunchPlan({ local: { rootDir: root + '-missing' } }), (e) => e.code === 'ROOT_NOT_FOUND');
});

test('Windows portable layout discovers only its sibling python_embeded interpreter', async (t) => {
  const portable = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-portable-'));
  t.after(() => fs.rm(portable, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const backend = path.join(portable, 'ComfyUI');
  const embedded = path.join(portable, 'python_embeded');
  await fs.mkdir(backend, { recursive: true }); await fs.mkdir(embedded, { recursive: true });
  await fs.writeFile(path.join(backend, 'main.py'), '# portable backend\n');
  await fs.writeFile(path.join(embedded, 'python.exe'), 'fake embedded python');
  await fs.writeFile(path.join(embedded, 'pythonw.exe'), 'fake embedded pythonw');
  const plan = await buildLaunchPlan({ local: { rootDir: portable, launchMode: 'auto' } });
  assert.equal(plan.kind, 'python'); assert.equal(plan.cwd, backend); assert.equal(plan.mainPath, path.join(backend, 'main.py'));
  assert.equal(plan.command, path.join(embedded, 'pythonw.exe'));
  const consolePlan = await buildLaunchPlan({ local: { rootDir: portable, launchMode: 'python-console' } });
  assert.equal(consolePlan.command, path.join(embedded, 'python.exe'));
  const check = await inspectSilentStartup({ local: { rootDir: portable, launchMode: 'auto' } }, { env: {}, platform: 'win32' });
  assert.equal(check.supported, true); assert.equal(check.resolvedRoot, backend); assert.equal(check.checks.find((x) => x.key === 'python').ok, true);
});

test('auto mode uses the Desktop backend with its own shared model paths instead of a GUI that may wait for clicks', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-desktop-layout-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const outer = path.join(workspace, 'ComfyUI-Installs', 'ComfyUI');
  const base = path.join(outer, 'ComfyUI');
  await fs.mkdir(path.join(base, '.venv', 'Scripts'), { recursive: true });
  await fs.writeFile(path.join(base, 'main.py'), '# fake main');
  await fs.writeFile(path.join(base, '.venv', 'Scripts', 'python.exe'), 'fake');
  await fs.writeFile(path.join(base, '.venv', 'Scripts', 'pythonw.exe'), 'fake');
  const appdata = path.join(workspace, 'AppData');
  const desktop = path.join(appdata, 'Comfy Desktop');
  const shared = path.join(workspace, 'ComfyUI-Shared');
  await fs.mkdir(path.join(desktop, 'instance-model-paths'), { recursive: true });
  await fs.mkdir(path.join(shared, 'input'), { recursive: true }); await fs.mkdir(path.join(shared, 'output'), { recursive: true });
  await fs.writeFile(path.join(desktop, 'installations.json'), JSON.stringify([{ id: 'inst-test', status: 'installed', installPath: outer, launchArgs: '--enable-manager' }]));
  const yaml = path.join(desktop, 'instance-model-paths', 'inst-test.yaml');
  await fs.writeFile(yaml, `comfy.desktop_0:\n  base_path: '${path.join(shared, 'models')}'\n  is_default: true\n`);
  const exe = path.join(workspace, 'Comfy Desktop.exe'); await fs.writeFile(exe, 'fake');
  const plan = await buildLaunchPlan({ local: { rootDir: base, launcherPath: exe, launchMode: 'auto' } }, { env: { APPDATA: appdata } });
  assert.equal(plan.kind, 'python'); assert.equal(plan.desktopBackend, true);
  assert.equal(plan.command, path.join(base, '.venv', 'Scripts', 'pythonw.exe'));
  assert.equal(plan.expectedExe, plan.command, 'ownership tracks the actual windowless executable');
  assert.equal(plan.cwd, outer);
  assert.deepEqual(plan.args.slice(0, 2), ['-s', path.join(base, 'main.py')]);
  assert.ok(plan.args.includes('--extra-model-paths-config')); assert.equal(plan.args[plan.args.indexOf('--extra-model-paths-config') + 1], yaml);
  assert.equal(plan.args[plan.args.indexOf('--input-directory') + 1], path.join(shared, 'input'));
  assert.equal(plan.args[plan.args.indexOf('--output-directory') + 1], path.join(shared, 'output'));
  assert.ok(plan.args.includes('--enable-manager')); assert.ok(!plan.args.includes('--no-enable-manager'));
  assert.ok(plan.args.includes('--enable-assets')); assert.ok(plan.args.includes(path.join(shared, 'input')));
  const consolePlan = await buildLaunchPlan({ local: { rootDir: base, launcherPath: exe, launchMode: 'python-console' } }, { env: { APPDATA: appdata } });
  assert.equal(consolePlan.kind, 'python'); assert.equal(path.basename(consolePlan.command), 'python.exe', 'explicit non-silent mode keeps the console interpreter even when pythonw exists');
  assert.deepEqual(consolePlan.args, plan.args);
  const check = await inspectSilentStartup({ local: { rootDir: base, launcherPath: exe, launchMode: 'auto' } }, { env: { APPDATA: appdata }, platform: 'win32' });
  assert.equal(check.supported, true); assert.equal(check.currentlySilent, true); assert.equal(check.code, 'SILENT_READY');
  assert.equal(check.checks.find((x) => x.key === 'desktop').ok, true); assert.match(check.hint, /pythonw\.exe/);
});

test('silent preflight is read-only, explains missing pythonw, and offers real non-silent launch choices', async (t) => {
  const root = await fakeRoot(t);
  const env = { APPDATA: path.join(root, 'empty-appdata') };
  let result = await inspectSilentStartup({ local: { rootDir: root, launchMode: 'auto' } }, { env, platform: 'win32' });
  assert.equal(result.supported, false); assert.equal(result.code, 'PYTHONW_MISSING'); assert.equal(result.currentlySilent, false);
  assert.equal(result.fallback.available, true); assert.equal(result.fallback.mode, 'python-console'); assert.equal(result.recommendedMode, 'python-console');
  assert.match(result.hint, /pythonw\.exe/); assert.match(result.hint, /重新检测/);
  assert.equal(result.checks.find((x) => x.key === 'python').ok, true); assert.equal(result.checks.find((x) => x.key === 'pythonw').ok, false);
  assert.equal(Object.hasOwn(result, 'action'), false, 'preflight only reports; applying a mode is a separate explicit config save');

  const consolePlan = await buildLaunchPlan({ local: { rootDir: root, launchMode: 'python-console' } }, { env });
  assert.equal(path.basename(consolePlan.command), 'python.exe');
  await fs.writeFile(path.join(root, '.venv', 'Scripts', 'pythonw.exe'), 'fake');
  result = await inspectSilentStartup({ local: { rootDir: root, launchMode: 'auto' } }, { env, platform: 'win32' });
  assert.equal(result.supported, true); assert.equal(result.currentlySilent, true); assert.equal(result.recommendedMode, null);
  result = await inspectSilentStartup({ local: { rootDir: root, launchMode: 'executable' } }, { env, platform: 'win32' });
  assert.equal(result.supported, true); assert.equal(result.currentlySilent, false); assert.equal(result.recommendedMode, 'auto');
  assert.match(result.summary, /当前启动方式.*不会静默/);

  await fs.rm(path.join(root, '.venv'), { recursive: true, force: true });
  const exe = path.join(root, 'Comfy Desktop.exe'); await fs.writeFile(exe, 'fake');
  result = await inspectSilentStartup({ local: { rootDir: root, launcherPath: exe, launchMode: 'auto' } }, { env, platform: 'win32' });
  assert.equal(result.supported, false); assert.equal(result.code, 'PYTHON_MISSING'); assert.equal(result.fallback.mode, 'executable');
  result = await inspectSilentStartup({ connection: { baseUrl: 'https://comfy.example.test' }, local: { rootDir: root, launchMode: 'auto' } }, { env, platform: 'win32' });
  assert.equal(result.supported, false); assert.equal(result.code, 'REMOTE_URL'); assert.equal(result.fallback, null);
});

test('auto-start records ownership and idle timer stops only plugin-started process', async (t) => {
  const { pm, ops, state, raw } = await fixture(t);
  const first = await pm.ensureOnline();
  assert.equal(first.online, true); assert.equal(first.started, true); assert.equal(ops.spawns, 1);
  const owned = await pm.runtime.read();
  assert.equal(owned.owned.pid, 4001); assert.equal(owned.owned.kind, 'python'); assert.equal(owned.owned.creationDate, 'TEST-CREATION');
  // Another call while online never launches a duplicate.
  assert.equal((await pm.ensureOnline()).started, false); assert.equal(ops.spawns, 1);
  state.now += 14 * 60000;
  let idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, false); assert.equal(idle.reason, 'not-idle-yet');
  state.now += 60000;
  idle = await pm.checkIdle({ activeJobs: 1 });
  assert.equal(idle.stopped, false); assert.equal(idle.reason, 'active-jobs'); assert.equal(ops.alive.has(4001), true);
  idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, true); assert.deepEqual(ops.killed, [4001]); assert.equal((await pm.runtime.read()).owned, null);
  raw.automation.idleMinutes = 1;
  const st = await pm.status();
  assert.equal(st.online, true); assert.equal(st.manager, 'external-local');
});

test('manual touch resets idle window and autoStart=false is respected unless forced', async (t) => {
  const { pm, ops, state, raw } = await fixture(t, { cfg: { automation: { autoStart: false, autoStop: true, idleMinutes: 1 } } });
  await assert.rejects(() => pm.ensureOnline(), (e) => e.code === 'OFFLINE_AUTO_START_DISABLED'); assert.equal(ops.spawns, 0);
  const r = await pm.ensureOnline({ forceStart: true }); assert.equal(r.started, true); assert.equal(ops.spawns, 1);
  state.now += 50000; pm.touch(); await pm.persistUse();
  state.now += 30000; // 80s since spawn but 30s since touch
  assert.equal((await pm.checkIdle({ activeJobs: 0 })).reason, 'not-idle-yet');
  state.now += 40000;
  assert.equal((await pm.checkIdle({ activeJobs: 0 })).stopped, true);
});

test('PID reuse or changed identity refuses termination', async (t) => {
  const { pm, ops, state } = await fixture(t);
  await pm.ensureOnline();
  const info = ops.info.get(4001); info.creationDate = 'DIFFERENT';
  state.now += 16 * 60000;
  const idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, false); assert.equal(idle.reason, 'stop-failed'); assert.equal(ops.alive.has(4001), true);
  assert.equal((await pm.runtime.read()).owned, null, 'stale ownership record is cleared');
});

test('start timeout cleans up the half-started owned process and does not deadlock', async (t) => {
  const { pm, ops } = await fixture(t, { online: false, autoOnlineAfterSpawn: false });
  await assert.rejects(() => pm.ensureOnline(), (e) => e.code === 'START_TIMEOUT');
  assert.equal(ops.spawns, 1); assert.deepEqual(ops.killed, [4001]); assert.equal(ops.alive.size, 0);
  assert.equal((await pm.runtime.read()).owned, null);
});

test('idle never stops an adopted manual instance even with manual-stop permission, while explicit Stop still verifies it', async (t) => {
  const { pm, ops, state, raw } = await fixture(t, { online: true, cfg: { automation: { autoStop: true, idleMinutes: 1, shutdownAdopted: false } } });
  ops.listeners = [777, 778];
  ops.alive.add(777); ops.alive.add(778);
  ops.info.set(777, { pid: 777, executablePath: 'C:\\TestSandbox\\Python\\python.exe', commandLine: 'python "C:\\TestSandbox\\ComfyUI\\main.py" --listen 127.0.0.1 --port 8188', creationDate: 'X' });
  ops.info.set(778, { pid: 778, executablePath: 'C:\\Windows\\System32\\python.exe', commandLine: 'python unrelated_server.py', creationDate: 'Y' });
  pm.touch();
  state.now += 2 * 60000;
  assert.equal((await pm.checkIdle({ activeJobs: 0 })).reason, 'not-owned-external-protected');
  assert.deepEqual(ops.killed, []);
  raw.automation.shutdownAdopted = true;
  const res = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(res.stopped, false); assert.equal(res.reason, 'not-owned-external-protected');
  assert.deepEqual(ops.killed, [], 'idle shutdown must never use the manual-stop adopted-instance permission');
  const manual = await pm.stop({ reason: 'manual', allowAdopted: true });
  assert.equal(manual.stopped, true); assert.equal(manual.mode, 'adopted-backend'); assert.equal(manual.frontendStopped, false); assert.deepEqual(ops.killed, [777]);
  assert.equal(ops.alive.has(778), true, 'unrelated Python process is never touched');
});

test('an idle tick queued behind startup rechecks freshness and cannot kill the newly launched backend', async (t) => {
  const { pm, ops, state, raw } = await fixture(t, { online: false, cfg: { automation: { autoStart: true, autoStop: true, idleMinutes: 1, shutdownAdopted: true } } });
  pm.touch(); state.now += 120000; // old use record would look expired to a stale tick
  let release, enteredResolve; const gate = new Promise((r) => { release = r; }); const entered = new Promise((r) => { enteredResolve = r; });
  const startup = pm.serial(async () => {
    enteredResolve();
    await gate;
    // Startup finishes while holding the process lock: record ownership and renew use time.
    ops.alive.add(5000); ops.info.set(5000, { pid: 5000, executablePath: 'C:\\fake\\pythonw.exe', commandLine: '"C:\\fake\\pythonw.exe" "C:\\fake\\main.py"', creationDate: 'TEST-CREATION', parentPid: 1 });
    await pm.setOwned({ pid: 5000, kind: 'python', startedAt: new Date(state.now).toISOString(), baseUrl: raw.connection.baseUrl, executablePath: 'C:\\fake\\pythonw.exe', creationDate: 'TEST-CREATION', mainPath: 'C:\\fake\\main.py' });
    pm.touch();
  });
  await entered;
  const tick = pm.checkIdle({ activeJobs: 0 });
  await new Promise((r) => setTimeout(r, 15)); // let a stale implementation reach its stop decision while startup is still booting
  release(); await startup;
  const res = await tick;
  assert.equal(res.stopped, false); assert.equal(res.reason, 'not-idle-yet');
  assert.equal(ops.alive.has(5000), true); assert.ok(!ops.killed.includes(5000));
});

test('adopted Desktop backend is protected from idle shutdown; explicit manual Stop closes the verified Electron tree', async (t) => {
  const exe = 'C:\\TestSandbox\\Comfy Desktop\\Comfy Desktop.exe';
  const { pm, ops, state, raw } = await fixture(t, { online: true, cfg: { automation: { autoStop: true, idleMinutes: 1, shutdownAdopted: true }, local: { rootDir: '', launcherPath: exe, launchMode: 'executable' } } });
  ops.listeners = [9002];
  for (const p of [9000, 9001, 9002, 9003]) ops.alive.add(p);
  ops.info.set(9000, { pid: 9000, executablePath: exe, commandLine: `"${exe}"`, creationDate: 'MAIN', parentPid: 100 });
  ops.info.set(9001, { pid: 9001, executablePath: exe, commandLine: `"${exe}" --type=gpu-process`, creationDate: 'GPU', parentPid: 9000 });
  ops.info.set(9002, { pid: 9002, executablePath: 'C:\\TestSandbox\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\.venv\\Scripts\\python.exe', commandLine: 'python -s ComfyUI\\main.py --listen 127.0.0.1 --port 8188', creationDate: 'PY', parentPid: 9000 });
  ops.info.set(9003, { pid: 9003, executablePath: exe, commandLine: `"${exe}" --type=renderer`, creationDate: 'UI', parentPid: 9000 });
  pm.touch(); state.now += 120000;
  const idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, false); assert.equal(idle.reason, 'not-owned-external-protected'); assert.deepEqual(ops.killed, []);
  const res = await pm.stop({ reason: 'manual', allowAdopted: true });
  assert.equal(res.stopped, true); assert.equal(res.mode, 'adopted-desktop');
  assert.deepEqual(res.backendPids, [9002]); assert.deepEqual(res.frontendPids, [9000]);
  assert.equal(res.frontendStopped, true);
  assert.equal(ops.alive.size, 0, 'backend, Electron main, renderer and GPU children all exit');
  assert.deepEqual(ops.killed, [9000], 'taskkill /T on the verified Electron main covers its descendants');
});

test('idle probe renews usage while ComfyUI queue has manual work and refuses unknown activity', async (t) => {
  const { pm, ops, state } = await fixture(t);
  await pm.ensureOnline();
  state.now += 16 * 60000;
  state.activity = { known: true, active: true, running: 1, pending: 2 };
  let idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, false); assert.equal(idle.reason, 'comfy-queue-busy');
  assert.equal(idle.running, 1); assert.equal(idle.pending, 2); assert.equal(ops.alive.has(4001), true);
  state.now += 60000; state.activity = { known: true, active: false, running: 0, pending: 0 };
  idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.reason, 'not-idle-yet', 'busy queue renewed the idle window');
  state.now += 16 * 60000; state.activity = { known: false, active: null, running: 0, pending: 0 };
  idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, false); assert.equal(idle.reason, 'activity-unknown'); assert.equal(ops.alive.has(4001), true);
  state.activity = { known: true, active: false, running: 0, pending: 0 };
  idle = await pm.checkIdle({ activeJobs: 0 });
  assert.equal(idle.stopped, true); assert.deepEqual(ops.killed, [4001]);
});

test('Desktop owner fallback uses the exact configured executable when parent chain is unavailable', async (t) => {
  const exe = 'C:\\TestSandbox\\Comfy Desktop\\Comfy Desktop.exe';
  const { pm, ops, raw } = await fixture(t, { online: true, cfg: { automation: { autoStop: true, idleMinutes: 1, shutdownAdopted: true }, local: { rootDir: '', launcherPath: exe, launchMode: 'executable' } } });
  ops.listeners = [9102];
  for (const p of [9100, 9101, 9102]) ops.alive.add(p);
  ops.info.set(9100, { pid: 9100, executablePath: exe, commandLine: `"${exe}"`, creationDate: 'MAIN', parentPid: 1 });
  ops.info.set(9101, { pid: 9101, executablePath: exe, commandLine: `"${exe}" --type=renderer`, creationDate: 'UI', parentPid: 9100 });
  ops.info.set(9102, { pid: 9102, executablePath: 'C:\\TestSandbox\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\.venv\\Scripts\\python.exe', commandLine: 'python -s C:\\TestSandbox\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\main.py', creationDate: 'PY', parentPid: 9100 });
  // Simulate WMI parent lookup failing for the backend's parent; fallback must still find the exact exe.
  ops.info.get(9102).parentPid = 99999;
  const result = await pm.stop({ reason: 'manual', allowAdopted: true });
  assert.equal(result.stopped, true); assert.equal(result.mode, 'adopted-desktop');
  assert.deepEqual(result.frontendPids, [9100]); assert.equal(result.frontendStopped, true);
  assert.equal(ops.alive.has(9102), false); assert.equal(ops.alive.has(9101), false); assert.equal(ops.alive.has(9100), false);
  assert.ok(ops.killed.includes(9100)); assert.ok(ops.killed.includes(9102));
});

test('remote endpoint never starts or stops local processes', async (t) => {
  const { pm, ops, raw, state } = await fixture(t, { online: false, cfg: { connection: { baseUrl: 'https://comfy.example.test' }, local: { rootDir: '', launchMode: 'auto' } } });
  await assert.rejects(() => pm.ensureOnline(), (e) => e.code === 'REMOTE_UNREACHABLE');
  state.now += 3600000; pm.touch();
  assert.equal((await pm.checkIdle({ activeJobs: 0 })).reason, 'disabled-or-remote'); assert.equal(ops.spawns, 0); assert.equal(ops.killed.length, 0);
});

test('Desktop Electron launcher does not inherit ELECTRON_RUN_AS_NODE from its host', () => {
  const base = { PATH: 'C:\\Windows\\System32', ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', KEEP_ME: 'yes' };
  const desktop = environmentForPlan({ kind: 'executable', env: { DESKTOP_CHILD: '1' } }, base);
  assert.equal(desktop.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(desktop.ELECTRON_NO_ATTACH_CONSOLE, undefined);
  assert.equal(desktop.KEEP_ME, 'yes'); assert.equal(desktop.DESKTOP_CHILD, '1');
  assert.equal(base.ELECTRON_RUN_AS_NODE, '1', 'parent environment object is not mutated');
  const python = environmentForPlan({ kind: 'python', env: { PYTHONUNBUFFERED: '1' } }, base);
  assert.equal(python.PYTHONUNBUFFERED, '1'); assert.equal(python.KEEP_ME, 'yes');
});
