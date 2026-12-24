import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ComfyError, ComfyClient } from './comfy-client.ts';
import { isLoopbackUrl, mergeConfig, clipText } from './config.ts';
import { JsonState, nowIso, splitArgs } from './storage.ts';

const execFileAsync = promisify(execFile);

function normPath(p: any) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
}
function isWin() { return process.platform === 'win32'; }

/**
 * Electron launchers such as Comfy Desktop must not inherit "run this .exe as plain Node"
 * switches from an embedding host. Otherwise a perfectly valid Desktop.exe exits silently.
 */
export function environmentForPlan(plan: any, baseEnv: any = process.env) {
  const env: Record<string, string | undefined> = { ...baseEnv, ...(plan?.env || {}) };
  if (plan?.kind === 'executable') {
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_ATTACH_CONSOLE;
  }
  return env;
}

/** Real OS operations; kept behind an interface so process policy is unit-testable without killing anything. */
export function createSystemOps() {
  return {
    platform: process.platform,
    isAlive(pid: number) {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
    },
    async inspect(pid: number) {
      if (!Number.isInteger(pid) || pid <= 0) return null;
      if (isWin()) {
        const script = `$ErrorActionPreference='Stop';$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}';if($p){[pscustomobject]@{processId=[int]$p.ProcessId;executablePath=[string]$p.ExecutablePath;commandLine=[string]$p.CommandLine;creationDate=[string]$p.CreationDate;parentPid=[int]$p.ParentProcessId}|ConvertTo-Json -Compress}`;
        try {
          const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 });
          const raw = stdout.trim();
          if (!raw) return null;
          const v = JSON.parse(raw);
          return { pid, executablePath: v.executablePath || '', commandLine: v.commandLine || '', creationDate: v.creationDate || '', parentPid: v.parentPid ?? null };
        } catch { return null; }
      }
      try {
        const [exe, cmd, stat] = await Promise.all([
          fs.readlink(`/proc/${pid}/exe`).catch(() => ''),
          fs.readFile(`/proc/${pid}/cmdline`, 'utf8').then((s) => s.replace(/\0/g, ' ').trim()).catch(() => ''),
          fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => ''),
        ]);
        if (!exe && !cmd) return null;
        const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const ppid = Number(after[1]);
        return { pid, executablePath: exe, commandLine: cmd, creationDate: after[19] || '', parentPid: Number.isInteger(ppid) && ppid > 0 ? ppid : null };
      } catch { return null; }
    },
    spawnDetached(plan: any) {
      const child = spawn(plan.command, plan.args, {
        cwd: plan.cwd, env: environmentForPlan(plan), detached: true,
        stdio: 'ignore', windowsHide: plan.kind === 'python',
      });
      child.on('error', () => {});
      if (!child.pid) throw new ComfyError('SPAWN_FAILED', '启动 ComfyUI 进程失败，系统没有返回进程号。');
      child.unref();
      return { pid: child.pid };
    },
    async killTree(pid: number) {
      if (!Number.isInteger(pid) || pid <= 0) throw new Error('无效进程号。');
      if (isWin()) {
        try { await execFileAsync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 15000, windowsHide: true }); }
        catch (e: any) { if (this.isAlive(pid)) throw new Error(clipText(e?.stderr || e?.message || 'taskkill 失败', 220)); }
        return;
      }
      try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch (e: any) { if (this.isAlive(pid)) throw e; } }
      await new Promise((r) => setTimeout(r, 500));
      if (this.isAlive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
    },
    async findListenerPids(port: number) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) return [];
      if (isWin()) {
        try {
          const script = `$ErrorActionPreference='SilentlyContinue';Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object -ExpandProperty OwningProcess -Unique`;
          const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 10000, windowsHide: true });
          return [...new Set(String(stdout).split(/\s+/).map(Number).filter((x) => Number.isInteger(x) && x > 4))];
        } catch { return []; }
      }
      try {
        const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { timeout: 6000 });
        return [...new Set(String(stdout).split(/\s+/).map(Number).filter((x) => Number.isInteger(x) && x > 1))];
      } catch { return []; }
    },
    async findByExecutablePath(executablePath: string) {
      if (typeof executablePath !== 'string' || !executablePath) return [];
      if (isWin()) {
        const safe = executablePath.replace(/'/g, "''");
        const script = `$ErrorActionPreference='SilentlyContinue';$items=@(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq '${safe}' });if($items.Count -eq 0){'[]'}else{ConvertTo-Json -InputObject $items -Compress}`;
        try {
          const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 12000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 });
          const raw = stdout.trim();
          if (!raw) return [];
          const parsed = JSON.parse(raw);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          return list.map((v: any) => ({ pid: Number(v.ProcessId), executablePath: v.ExecutablePath || '', commandLine: v.CommandLine || '', creationDate: v.CreationDate || '', parentPid: v.ParentProcessId ?? null })).filter((v: any) => Number.isInteger(v.pid) && v.pid > 0);
        } catch { return []; }
      }
      return [];
    },
  };
}

async function existsFile(p: string) { try { return (await fs.stat(p)).isFile(); } catch { return false; } }
async function existsDir(p: string) {
  try { const s = await fs.stat(p); return s.isDirectory(); } catch { return false; }
}

/**
 * ComfyUI Desktop keeps the standard backend (and its shared models) separate from the
 * Electron dashboard. Reuse Desktop's own generated model-path map and shared directories
 * so a headless plugin launch behaves like Desktop's backend, without requiring GUI clicks.
 */
export async function detectDesktopBackend(base: string, env: any = process.env) {
  if (process.platform !== 'win32' || !env.APPDATA) return null;
  const installRoot = path.dirname(base);
  const desktopDir = path.join(env.APPDATA, 'Comfy Desktop');
  let entries: any;
  try { entries = JSON.parse(await fs.readFile(path.join(desktopDir, 'installations.json'), 'utf8')); } catch { return null; }
  const list = Array.isArray(entries) ? entries : Array.isArray(entries?.installations) ? entries.installations : [];
  const entry = list.find((x: any) => x && x.status === 'installed' && typeof x.installPath === 'string' && normPath(x.installPath) === normPath(installRoot) && typeof x.id === 'string');
  if (!entry) return null;
  const modelPaths = path.join(desktopDir, 'instance-model-paths', `${entry.id}.yaml`);
  if (!(await existsFile(modelPaths))) return null;
  let sharedRoot = '';
  try {
    const yaml = await fs.readFile(modelPaths, 'utf8');
    const m = yaml.match(/^\s*base_path:\s*['"]?([^'"\r\n]+?)['"]?\s*$/m);
    if (m && m[1].trim()) {
      const modelsDir = m[1].trim();
      sharedRoot = path.dirname(modelsDir);
    }
  } catch { /* fall through to conventional sibling */ }
  if (!sharedRoot) sharedRoot = path.resolve(installRoot, '..', '..', 'ComfyUI-Shared');
  const inputDir = path.join(sharedRoot, 'input');
  const outputDir = path.join(sharedRoot, 'output');
  let launchArgs: string[] = [];
  try { launchArgs = splitArgs(typeof entry.launchArgs === 'string' ? entry.launchArgs : ''); } catch { launchArgs = []; }
  return { installRoot, sharedRoot, modelPaths, inputDir: await existsDir(inputDir) ? inputDir : '', outputDir: await existsDir(outputDir) ? outputDir : '', launchArgs };
}

export async function buildLaunchPlan(configInput: any, { env = process.env }: any = {}) {
  const cfg = mergeConfig(configInput);
  const u = new URL(cfg.connection.baseUrl);
  if (!isLoopbackUrl(cfg.connection.baseUrl)) throw new ComfyError('REMOTE_NOT_MANAGED', '外部 ComfyUI 地址不能由本机进程管理器启动；请手动保证远端在线。');
  if (u.pathname !== '/' && u.pathname !== '') throw new ComfyError('LOCAL_PATH_UNSUPPORTED', '本地自动启动要求 baseUrl 使用主机和端口根路径，不能带反向代理前缀。');
  const port = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ComfyError('INVALID_PORT', 'baseUrl 端口无效。');
  const listenHost = u.hostname === 'localhost' ? '127.0.0.1' : u.hostname.replace(/^\[|\]$/g, '');
  const extra = splitArgs(cfg.local.extraArgs);
  const mode = cfg.local.launchMode;
  const launcher = cfg.local.launcherPath;
  const root = cfg.local.rootDir;

  const executablePlan = async (exe: string) => {
    if (!(await existsFile(exe))) throw new ComfyError('LAUNCHER_NOT_FOUND', `找不到启动程序：${exe}`);
    if (process.platform === 'win32' && path.extname(exe).toLowerCase() !== '.exe') throw new ComfyError('UNSUPPORTED_EXECUTABLE', 'Windows 下启动程序只接受 .exe 文件。');
    return { kind: 'executable', command: exe, args: extra, cwd: path.dirname(exe), listenHost, port };
  };
  const pythonPlan = async (inputRoot: string, { windowless = true }: any = {}) => {
    if (!inputRoot) throw new ComfyError('ROOT_REQUIRED', '没有填写 ComfyUI 根目录，无法用 Python 后端方式启动。');
    let base = inputRoot;
    if (!(await existsDir(base))) throw new ComfyError('ROOT_NOT_FOUND', `ComfyUI 根目录不存在：${base}`);
    if (!(await existsFile(path.join(base, 'main.py'))) && await existsFile(path.join(base, 'ComfyUI', 'main.py'))) base = path.join(base, 'ComfyUI');
    const main = path.join(base, 'main.py');
    if (!(await existsFile(main))) throw new ComfyError('MAIN_NOT_FOUND', `根目录里找不到 main.py：${base}`);
    const candidates = process.platform === 'win32'
      ? [path.join(base, '.venv', 'Scripts', 'python.exe'), path.join(base, 'venv', 'Scripts', 'python.exe')]
      : [path.join(base, '.venv', 'bin', 'python'), path.join(base, 'venv', 'bin', 'python')];
    // Official Windows portable layout: ComfyUI_windows_portable/python_embeded beside ComfyUI/.
    // Only the standard sibling is considered; never search arbitrary parent directories.
    if (process.platform === 'win32' && path.basename(base).toLowerCase() === 'comfyui') {
      candidates.push(path.join(path.dirname(base), 'python_embeded', 'python.exe'));
    }
    let py = '';
    for (const candidate of candidates) if (await existsFile(candidate)) { py = candidate; break; }
    if (!py) throw new ComfyError('PYTHON_NOT_FOUND', '在根目录的 .venv、venv 或标准 Windows 便携版的 python_embeded 里找不到 Python 解释器。');
    if (process.platform === 'win32' && windowless) {
      // pythonw.exe is the GUI-subsystem twin: identical backend, no black console window.
      const windowless = path.join(path.dirname(py), 'pythonw.exe');
      if (await existsFile(windowless)) py = windowless;
    }
    const desktop = await detectDesktopBackend(base, env).catch(() => null);
    const args: string[] = [];
    if (desktop) args.push('-s');
    args.push(main, '--listen', listenHost, '--port', String(port));
    if (desktop) {
      args.push('--enable-assets');
      args.push('--extra-model-paths-config', desktop.modelPaths);
      if (desktop.inputDir) args.push('--input-directory', desktop.inputDir);
      if (desktop.outputDir) args.push('--output-directory', desktop.outputDir);
      for (const a of desktop.launchArgs) if (!args.includes(a)) args.push(a);
    }
    args.push(...extra);
    return {
      kind: 'python', command: py, cwd: desktop?.installRoot || base, listenHost, port, args,
      env: { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      expectedExe: py, mainPath: main, desktopBackend: Boolean(desktop),
    };
  };
  if (mode === 'executable') return executablePlan(launcher);
  if (mode === 'python-console') return pythonPlan(root, { windowless: false });
  if (mode === 'python') return pythonPlan(root);
  // auto: headless managed backend is preferred because a Desktop dashboard may wait for a click.
  // A launcher remains the fallback for installations without a usable root/.venv.
  if (root) {
    try { if ((await fs.stat(root)).isFile() && /\.exe$/i.test(root)) return executablePlan(root); } catch { /* handled below */ }
    try { return await pythonPlan(root); }
    catch (pythonError) { if (launcher) return executablePlan(launcher); throw pythonError; }
  }
  if (launcher) return executablePlan(launcher);
  throw new ComfyError('NO_LAUNCHER_CONFIGURED', '还没有配置自动启动。请填写 ComfyUI 根目录或启动程序路径。');
}

const LAUNCH_MODE_LABELS: Record<string, string> = {
  auto: '自动（优先静默 Python 后端，否则启动程序）',
  python: '只启动根目录的 Python 后端',
  'python-console': '非静默：Python 控制台窗口',
  executable: '非静默：启动指定的 .exe',
};

/**
 * Read-only launch preflight for the settings page. Mirrors buildLaunchPlan's Python
 * discovery but never spawns a process, touches the network, or persists configuration.
 */
export async function inspectSilentStartup(configInput: any, { env = process.env, platform = process.platform }: any = {}) {
  const cfg = mergeConfig(configInput);
  const mode = cfg.local.launchMode;
  const checks: { key: string; label: string; ok: boolean | null }[] = [];
  const rootInput = cfg.local.rootDir;
  const loopback = isLoopbackUrl(cfg.connection.baseUrl);
  let base = rootInput;
  let mainPath = '';
  let pythonConsole = '';
  let pythonw = '';
  let desktop: any = null;
  let rootOk = false;
  let mainOk = false;
  try { rootOk = Boolean(rootInput) && await existsDir(rootInput); } catch { rootOk = false; }
  if (rootOk) {
    if (!(await existsFile(path.join(base, 'main.py'))) && await existsFile(path.join(base, 'ComfyUI', 'main.py'))) base = path.join(base, 'ComfyUI');
    mainPath = path.join(base, 'main.py');
    mainOk = await existsFile(mainPath);
    if (mainOk && platform === 'win32') {
      const candidates = [path.join(base, '.venv', 'Scripts', 'python.exe'), path.join(base, 'venv', 'Scripts', 'python.exe')];
      if (path.basename(base).toLowerCase() === 'comfyui') candidates.push(path.join(path.dirname(base), 'python_embeded', 'python.exe'));
      for (const candidate of candidates) if (await existsFile(candidate)) { pythonConsole = candidate; break; }
      if (pythonConsole) {
        const candidate = path.join(path.dirname(pythonConsole), 'pythonw.exe');
        if (await existsFile(candidate)) pythonw = candidate;
      }
      desktop = await detectDesktopBackend(base, env).catch(() => null);
    }
  }
  const desktopLike = Boolean(mainOk && (/ComfyUI-Installs|Comfy-Desktop/i.test(base)));
  const launcherInput = cfg.local.launcherPath;
  const launcherAvailable = Boolean(launcherInput && path.extname(launcherInput).toLowerCase() === '.exe' && await existsFile(launcherInput)) && platform === 'win32';
  checks.push({ key: 'platform', label: 'Windows', ok: platform === 'win32' });
  checks.push({ key: 'loopback', label: '本机回环地址', ok: loopback });
  checks.push({ key: 'root', label: '后端根目录', ok: rootOk });
  checks.push({ key: 'main', label: 'main.py', ok: mainOk });
  checks.push({ key: 'python', label: 'python.exe', ok: Boolean(pythonConsole) });
  checks.push({ key: 'pythonw', label: 'pythonw.exe', ok: Boolean(pythonw) });
  checks.push({ key: 'desktop', label: desktopLike ? 'Desktop 实例模型映射' : 'Desktop 模型映射（独立版可选）', ok: desktop ? true : (desktopLike ? false : null) });

  const pythonFallback = pythonConsole ? { available: true, mode: 'python-console', label: LAUNCH_MODE_LABELS['python-console'] } : null;
  const exeFallback = launcherAvailable ? { available: true, mode: 'executable', label: LAUNCH_MODE_LABELS.executable } : null;
  let supported = true, code = 'SILENT_READY', summary = '', hint = '';
  if (platform !== 'win32') {
    supported = false; code = 'PLATFORM_UNSUPPORTED'; summary = '不支持静默启动：当前系统不是 Windows。';
    hint = '静默启动依赖 Windows 的 pythonw.exe，请在 Windows 上使用完整 Python 环境的 ComfyUI 后端。';
  } else if (!loopback) {
    supported = false; code = 'REMOTE_URL'; summary = '不支持本地静默启动：当前连接地址不是本机回环地址。';
    hint = '把连接地址改为本机 http://127.0.0.1:8188，并让根目录指向带 pythonw.exe 的 ComfyUI 后端后再检测。';
  } else if (!rootInput) {
    supported = false; code = 'ROOT_REQUIRED'; summary = '不支持静默启动：还没有填写 ComfyUI 根目录。';
    hint = '把根目录填为包含 main.py 和完整 .venv（同时有 python.exe 与 pythonw.exe）的 ComfyUI 后端目录。';
  } else if (!rootOk) {
    supported = false; code = 'ROOT_NOT_FOUND'; summary = '不支持静默启动：填写的 ComfyUI 根目录不存在。';
    hint = '把根目录改为实际包含 main.py 和完整 .venv（同时有 python.exe 与 pythonw.exe）的后端目录。';
  } else if (!mainOk) {
    supported = false; code = 'MAIN_MISSING'; summary = '不支持静默启动：这个目录里找不到 main.py。';
    hint = '把根目录改为 ComfyUI 后端里包含 main.py 的那一层（Desktop 通常在安装目录下的 ComfyUI\\ComfyUI）。';
  } else if (!pythonConsole) {
    supported = false; code = 'PYTHON_MISSING'; summary = '不支持静默启动：后端缺少 .venv、venv 或标准便携版 python_embeded 里的 python.exe。';
    hint = '用完整官方 Windows Python 给这个 ComfyUI 后端准备带依赖的 .venv（同时有 python.exe 与 pythonw.exe），或用 Desktop 正常安装一次；标准便携版请把根目录填到包含 ComfyUI 与 python_embeded 的那一层。';
  } else if (!pythonw) {
    supported = false; code = 'PYTHONW_MISSING'; summary = '不支持静默启动：缺少 pythonw.exe，只能用 python.exe 弹出控制台。';
    hint = '在现有 Python 解释器同目录补齐 pythonw.exe 后重新检测；若便携版自带环境没有 pythonw.exe，可改用带控制台的 python 模式或补全便携版。';
  } else if (desktopLike && !desktop) {
    supported = false; code = 'DESKTOP_MAPPING_MISSING'; summary = '不支持静默启动：未找到这个 Desktop 实例的模型映射，直接启动可能看不到共享模型。';
    hint = '先正常打开一次对应当前根目录的 Comfy Desktop，让它生成实例模型映射后再回到这里检测。';
  }
  const fallback = supported || !loopback || platform !== 'win32' ? null
    : code === 'DESKTOP_MAPPING_MISSING' ? (exeFallback || null) : (pythonFallback || exeFallback);
  const currentlySilent = supported && ['auto', 'python'].includes(mode);
  if (supported) {
    if (currentlySilent) { summary = '支持静默启动，当前配置已经会使用 pythonw.exe 在后台运行后端。'; hint = '无需更改：下次启动会用 pythonw.exe 静默运行 ComfyUI 后端。'; }
    else { summary = `本机支持静默启动，但当前启动方式“${LAUNCH_MODE_LABELS[mode] || mode}”不会静默。`; hint = '把启动方式改成“自动”并保存，下次启动即可由 pythonw.exe 静默运行后端。'; }
  }
  return {
    supported, currentlySilent, code, summary, hint, checks,
    currentMode: mode, currentModeLabel: LAUNCH_MODE_LABELS[mode] || mode,
    recommendedMode: supported ? (currentlySilent ? null : 'auto') : (fallback ? fallback.mode : null),
    fallback, resolvedRoot: base || null,
  };
}

function looseSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('Aborted'));
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error('Aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class ProcessManager {
  root: string;
  getConfig: () => Promise<any>;
  makeClient: (cfg: any) => ComfyClient;
  ops: any;
  logger: any;
  runtime: JsonState;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  lastUsedAt: number;
  activeJobsProbe?: () => Promise<number>;
  private lock: Promise<any>;
  private touchWriteAt: number;

  constructor({ root, getConfig, makeClient, ops = createSystemOps(), logger = console, now = () => Date.now(), sleep = looseSleep, activeJobsProbe = null }: any) {
    this.root = root;
    this.getConfig = getConfig;
    this.makeClient = makeClient || ((cfg: any) => new ComfyClient({ baseUrl: cfg.connection.baseUrl, apiKey: cfg.connection.apiKey, timeoutMs: cfg.timeouts.requestMs }));
    this.ops = ops;
    this.logger = logger;
    this.runtime = new JsonState(path.join(root, 'runtime.json'), { schemaVersion: 1, owned: null as any, lastUsedAt: null as any });
    this.now = now;
    this.sleep = sleep;
    this.lastUsedAt = 0;
    this.activeJobsProbe = typeof activeJobsProbe === 'function' ? activeJobsProbe : undefined;
    this.lock = Promise.resolve();
    this.touchWriteAt = 0;
  }
  async initialize() {
    const r = await this.runtime.read();
    this.lastUsedAt = Number.isFinite(r.lastUsedAt) ? r.lastUsedAt : 0;
  }
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => {});
    return next;
  }
  touch() {
    const t = this.now();
    this.lastUsedAt = t;
    if (t - this.touchWriteAt > 800) {
      this.touchWriteAt = t;
      this.runtime.update((s) => { s.lastUsedAt = t; }).catch(() => {});
    }
  }
  async persistUse() {
    const t = this.lastUsedAt || this.now();
    await this.runtime.update((s) => { s.lastUsedAt = t; }).catch(() => {});
  }
  async hasOwnedInstance() {
    const owned = await this.readOwned();
    return Boolean(owned && this.ops.isAlive(owned.pid));
  }

  private async readOwned() {
    return (await this.runtime.read()).owned || null;
  }
  private async setOwned(owned: any) {
    await this.runtime.update((s) => { s.owned = owned; });
  }

  private identityMatches(record: any, info: any) {
    if (!record || !info) return false;
    if (record.creationDate && info.creationDate && record.creationDate !== info.creationDate) return false;
    if (record.executablePath && info.executablePath && normPath(info.executablePath) !== normPath(record.executablePath)) return false;
    if (record.kind === 'python') {
      const cmd = String(info.commandLine || '').toLowerCase().replace(/\//g, '\\');
      if (!cmd.includes(normPath(record.mainPath))) return false;
    }
    return Boolean(record.executablePath || record.kind === 'python' || record.creationDate);
  }

  private isComfyBackendInfo(info: any, cfg: any) {
    if (!info) return false;
    const cmd = String(info.commandLine || '').toLowerCase().replace(/\//g, '\\');
    const exe = String(info.executablePath || '').toLowerCase().replace(/\//g, '\\');
    if (!cmd.includes('main.py')) return false;
    if (/comfy/i.test(cmd) || /comfy/i.test(exe)) return true;
    // A custom ComfyUI checkout named differently is still accepted when it lives in the user-selected root.
    const root = cfg.local.rootDir ? normPath(cfg.local.rootDir) : '';
    return Boolean(root && (exe.startsWith(root) || cmd.includes(root)));
  }

  /** Electron's main process for Comfy Desktop; renderer/GPU children carry --type=. */
  private isComfyDesktopMain(info: any) {
    if (!info || !Number.isInteger(info.pid) || info.pid <= 4) return false;
    const exe = String(info.executablePath || '');
    if (!/^comfy.*desktop.*\.exe$/i.test(path.basename(exe))) return false;
    return !/(^|\s)--type=/i.test(String(info.commandLine || ''));
  }

  /**
   * An adopted Python backend started by Comfy Desktop is usually a descendant
   * of the Electron main process. Find that main process before killing anything.
   */
  private async findDesktopOwnersOf(backendPid: number, backendInfo: any) {
    const owners = new Map<number, any>();
    if (this.isComfyDesktopMain(backendInfo)) owners.set(backendPid, backendInfo);
    let current = backendInfo;
    const visited = new Set<number>([backendPid]);
    for (let depth = 0; depth < 12; depth++) {
      const parent = current?.parentPid;
      if (!Number.isInteger(parent) || parent <= 4 || visited.has(parent)) break;
      visited.add(parent);
      const info = await this.ops.inspect(parent).catch(() => null);
      if (!info) break;
      if (this.isComfyDesktopMain(info)) owners.set(info.pid, info);
      current = info;
    }
    return owners;
  }

  async status(extra: any = {}) {
    const cfg = mergeConfig(await this.getConfig());
    const local = isLoopbackUrl(cfg.connection.baseUrl);
    const health = await this.makeClient(cfg).health(undefined, 2500);
    const owned = await this.readOwned();
    const ownedAlive = Boolean(owned && this.ops.isAlive(owned.pid));
    if (owned && !ownedAlive) await this.setOwned(null);
    const idleMs = cfg.automation.idleMinutes * 60000;
    const remaining = ownedAlive && cfg.automation.autoStop && this.lastUsedAt ? Math.max(0, Math.ceil((this.lastUsedAt + idleMs - this.now()) / 1000)) : null;
    return {
      online: health.online,
      remote: !local,
      manager: local ? (ownedAlive ? 'plugin-managed' : health.online ? 'external-local' : 'offline') : health.online ? 'remote' : 'remote-offline',
      owned: ownedAlive ? { pid: owned.pid, kind: owned.kind, startedAt: owned.startedAt } : null,
      health: health.online ? { version: health.version, python: health.python, devices: health.devices } : { error: health.error },
      automation: { autoStart: cfg.automation.autoStart, autoStop: cfg.automation.autoStop, idleMinutes: cfg.automation.idleMinutes, shutdownAdopted: cfg.automation.shutdownAdopted },
      lastUsedAt: this.lastUsedAt ? new Date(this.lastUsedAt).toISOString() : null,
      idleStopInSeconds: remaining,
      ...extra,
    };
  }

  private async waitOnline(client: ComfyClient, ownedPid: number | null, timeoutMs: number, signal?: AbortSignal) {
    const deadline = this.now() + timeoutMs;
    let lastError = '';
    while (true) {
      if (signal?.aborted) throw signal.reason || new Error('Aborted');
      const h = await client.health(signal, 3000);
      if (h.online) return h;
      lastError = h.error || '';
      if (ownedPid && !this.ops.isAlive(ownedPid) && this.now() >= deadline - timeoutMs + 1200) throw new ComfyError('LAUNCHER_EXITED', '启动程序提前退出了，ComfyUI 端口仍未就绪。请检查路径、Model 目录配置或 ComfyUI 自身日志。');
      if (this.now() >= deadline) throw new ComfyError('START_TIMEOUT', `等待 ComfyUI 就绪超时（${Math.round(timeoutMs / 1000)} 秒）：${lastError || '端口未响应'}`);
      await this.sleep(500, signal);
    }
  }

  async ensureOnline({ signal, forceStart = false, ignoreAutoStart = false }: any = {}) {
    if (signal?.aborted) throw signal.reason || new Error('Aborted');
    const initialCfg = mergeConfig(await this.getConfig());
    const client = this.makeClient(initialCfg);
    const h0 = await client.health(signal, 3500);
    if (h0.online) {
      const owned = await this.readOwned();
      if (owned && !this.ops.isAlive(owned.pid)) await this.setOwned(null);
      return { online: true, started: false, health: h0, cfg: initialCfg, client };
    }
    if (!isLoopbackUrl(initialCfg.connection.baseUrl)) throw new ComfyError('REMOTE_UNREACHABLE', `外部 ComfyUI 连接失败：${h0.error || '不可达'}。本插件不会尝试启动远端服务。`);
    if (!forceStart && !ignoreAutoStart && !initialCfg.automation.autoStart) throw new ComfyError('OFFLINE_AUTO_START_DISABLED', '本地 ComfyUI 离线，且自动启动已关闭。');
    return this.serial(async () => {
      if (signal?.aborted) throw signal.reason || new Error('Aborted');
      const cfg = mergeConfig(await this.getConfig());
      const c = this.makeClient(cfg);
      const h = await c.health(signal, 3000);
      if (h.online) return { online: true, started: false, health: h, cfg, client: c };
      if (!isLoopbackUrl(cfg.connection.baseUrl)) throw new ComfyError('REMOTE_UNREACHABLE', '外部 ComfyUI 连接失败。');
      const timeoutMs = cfg.timeouts.startSeconds * 1000;
      let owned = await this.readOwned();
      let spawned = false;
      if (owned && this.ops.isAlive(owned.pid)) {
        // A previous launch is still booting; wait rather than spawning a duplicate.
      } else {
        if (owned) await this.setOwned(null);
        const plan = await buildLaunchPlan(cfg);
        const child = this.ops.spawnDetached(plan);
        // Finish recording ownership before an abort can be observed; the wait loop below then cleans it up.
        await this.sleep(120);
        let info = await this.ops.inspect(child.pid).catch(() => null);
        if (!info) info = await this.ops.inspect(child.pid).catch(() => null);
        const identity: any = {
          pid: child.pid, kind: plan.kind, startedAt: nowIso(), baseUrl: cfg.connection.baseUrl,
          executablePath: plan.kind === 'python' ? (info?.executablePath || plan.expectedExe) : (info?.executablePath || plan.command),
          creationDate: info?.creationDate || '', mainPath: plan.kind === 'python' ? plan.mainPath : undefined,
        };
        owned = identity;
        await this.setOwned(identity);
        spawned = true;
        this.touch();
        this.logger?.info?.('ComfyUI 已由插件启动', { pid: child.pid, kind: plan.kind, port: plan.port });
      }
      try {
        const ready = await this.waitOnline(c, owned?.pid || null, timeoutMs, signal);
        this.touch();
        return { online: true, started: spawned, health: ready, cfg, client: c };
      } catch (error) {
        if (spawned && owned) {
          // Do not leave a half-started process consuming resources after an explicit timeout.
          try { await this.stopInternal(cfg, { reason: 'start-failed', allowAdopted: false }); } catch { /* report original error */ }
        }
        throw error;
      }
    });
  }

  async stop({ reason = 'manual', allowAdopted, signal }: any = {}) {
    return this.serial(async () => {
      const cfg = mergeConfig(await this.getConfig());
      return this.stopInternal(cfg, { reason, allowAdopted, signal });
    });
  }

  private async stopInternal(cfg: any, { reason = 'manual', allowAdopted, signal }: any = {}) {
      const timeoutMs = cfg.timeouts.startSeconds ? Math.min(cfg.timeouts.startSeconds, 30) * 1000 : 20000;
      if (signal?.aborted) throw signal.reason || new Error('Aborted');
      const owned = await this.readOwned();
      if (owned) {
        if (!this.ops.isAlive(owned.pid)) { await this.setOwned(null); return { stopped: false, reason: 'already-stopped' }; }
        const info = await this.ops.inspect(owned.pid);
        if (!this.identityMatches(owned, info)) {
          await this.setOwned(null);
          throw new ComfyError('OWNERSHIP_MISMATCH', '记录的进程身份已变化，为安全起见拒绝终止；已清除过期所有权记录。');
        }
        await this.ops.killTree(owned.pid);
        const deadline = this.now() + timeoutMs;
        while (this.ops.isAlive(owned.pid) && this.now() < deadline) await this.sleep(250, signal);
        if (this.ops.isAlive(owned.pid)) throw new ComfyError('STOP_TIMEOUT', 'ComfyUI 进程没有在限定时间内退出。');
        await this.setOwned(null);
        this.logger?.info?.('ComfyUI 已由插件停止', { pid: owned.pid, reason });
        return { stopped: true, pid: owned.pid, mode: 'owned', reason };
      }
      // Idle and failed-start cleanup may terminate only a process this plugin started.
      // The adopted-instance permission applies solely to an explicit manual Stop click.
      const automatedCleanup = reason === 'start-failed' || String(reason).startsWith('idle-');
      const adoptedAllowed = !automatedCleanup && (allowAdopted === undefined ? cfg.automation.shutdownAdopted : Boolean(allowAdopted));
      if (!adoptedAllowed || !isLoopbackUrl(cfg.connection.baseUrl)) return { stopped: false, reason: 'not-owned' };
      const port = Number(new URL(cfg.connection.baseUrl).port || (new URL(cfg.connection.baseUrl).protocol === 'https:' ? 443 : 80));
      const pids: number[] = await this.ops.findListenerPids(port);
      const verified: { pid: number; info: any }[] = [];
      for (const pid of pids) {
        const info = await this.ops.inspect(pid);
        if (!this.isComfyBackendInfo(info, cfg)) continue;
        verified.push({ pid, info });
      }
      if (!verified.length) return { stopped: false, reason: 'no-verified-adopted-process' };
      // Killing only the listening Python frees the port/VRAM but leaves Comfy Desktop's
      // Electron window running. Locate the verified Desktop main process as well.
      const desktopOwners = new Map<number, any>();
      for (const item of verified) {
        for (const [pid, info] of await this.findDesktopOwnersOf(item.pid, item.info)) desktopOwners.set(pid, info);
      }
      const configuredDesktop = cfg.local.launcherPath && /^comfy.*desktop.*\.exe$/i.test(path.basename(cfg.local.launcherPath));
      if (!desktopOwners.size && configuredDesktop && typeof this.ops.findByExecutablePath === 'function') {
        // Parent-chain inspection can be unavailable (permissions/WMI). Fall back only to
        // processes launched from the exact Desktop executable the user configured.
        const sameExe = await this.ops.findByExecutablePath(cfg.local.launcherPath).catch(() => []);
        for (const info of sameExe) if (this.isComfyDesktopMain(info)) desktopOwners.set(info.pid, info);
      }
      const frontendPids = [...desktopOwners.keys()];
      const killErrors: string[] = [];
      for (const pid of frontendPids) {
        try { await this.ops.killTree(pid); } // tree includes its backend where parentage is intact
        catch (error: any) { killErrors.push(`桌面主进程 ${pid}: ${clipText(error?.message || error, 180)}`); }
      }
      for (const item of verified) if (this.ops.isAlive(item.pid)) {
        try { await this.ops.killTree(item.pid); }
        catch (error: any) { killErrors.push(`后端 ${item.pid}: ${clipText(error?.message || error, 180)}`); }
      }
      const deadline = this.now() + Math.min(timeoutMs, 12000);
      while ((verified.some((item) => this.ops.isAlive(item.pid)) || frontendPids.some((pid) => this.ops.isAlive(pid))) && this.now() < deadline) await this.sleep(250, signal);
      const backendStopped = verified.every((item) => !this.ops.isAlive(item.pid));
      const frontendStopped = frontendPids.length > 0 && frontendPids.every((pid) => !this.ops.isAlive(pid));
      this.logger?.info?.('已关闭接管的 ComfyUI', { backendPids: verified.map((x) => x.pid), frontendPids, backendStopped, frontendStopped, reason });
      if (!backendStopped) throw new ComfyError('STOP_TIMEOUT', `ComfyUI 后端进程没有在限定时间内退出${killErrors.length ? '：' + killErrors.join('；') : '。'}`);
      return {
        stopped: true, pid: verified[0].pid, backendPids: verified.map((x) => x.pid),
        mode: frontendPids.length ? 'adopted-desktop' : 'adopted-backend', frontendPids, frontendStopped, reason,
      };
  }

  async checkIdle({ activeJobs = 0 }: any = {}) {
    // Decide and stop inside the same serial section. Previously an idle tick could decide
    // "expired" while ensureOnline held the lock, then its queued stop killed the brand-new backend.
    return this.serial(async () => {
      const cfg = mergeConfig(await this.getConfig());
      if (!cfg.automation.autoStop || !isLoopbackUrl(cfg.connection.baseUrl)) return { stopped: false, reason: 'disabled-or-remote' };
      if (activeJobs > 0) return { stopped: false, reason: 'active-jobs' };
      // A queued idle callback may have seen an earlier activeJobs snapshot; recheck tasks now.
      const liveJobs = typeof this.activeJobsProbe === 'function' ? await this.activeJobsProbe().catch(() => activeJobs) : activeJobs;
      if (liveJobs > 0) return { stopped: false, reason: 'active-jobs' };
      const owned = await this.readOwned();
      const ownedAlive = Boolean(owned && this.ops.isAlive(owned.pid));
      // A backend the user opened manually is never auto-stopped, even when the explicit
      // manual-stop permission is enabled. That permission does not apply to this timer.
      if (!ownedAlive) return { stopped: false, reason: 'not-owned-external-protected' };
      if (!this.lastUsedAt) { this.lastUsedAt = this.now(); return { stopped: false, reason: 'no-use-recorded' }; }
      const idleMs = cfg.automation.idleMinutes * 60000;
      if (this.now() - this.lastUsedAt < idleMs) return { stopped: false, reason: 'not-idle-yet', remainingMs: idleMs - (this.now() - this.lastUsedAt) };
      // The user may also be driving a plugin-started backend from ComfyUI's own UI.
      // Active queued work renews the timer; an unknown probe never authorizes a kill.
      const client = this.makeClient(cfg);
      const activity = typeof client.queueActivity === 'function' ? await client.queueActivity().catch(() => ({ known: false, active: null })) : { known: false, active: null };
      if (!activity || activity.known !== true) return { stopped: false, reason: 'activity-unknown' };
      if (activity.active === true) {
        this.touch(); await this.persistUse();
        return { stopped: false, reason: 'comfy-queue-busy', running: activity.running || 0, pending: activity.pending || 0 };
      }
      try {
        const result = await this.stopInternal(cfg, { reason: `idle-${cfg.automation.idleMinutes}m`, allowAdopted: false });
        return { ...result, reason: result.stopped ? `idle-${cfg.automation.idleMinutes}m` : result.reason };
      } catch (error: any) {
        this.logger?.warn?.('ComfyUI 闲置关闭失败', { error: clipText(error?.message || error, 220) });
        return { stopped: false, reason: 'stop-failed', error: clipText(error?.message || error, 220) };
      }
    });
  }
}
