/**
 * Configuration schema and validation.
 * No network or filesystem access in this module — safe to unit test anywhere.
 */

export const APP_ID = 'comfy-atelier';
export const APP_NAME = 'Comfy 工坊';
export const VERSION = '0.1.12';
export const CONFIG_VERSION = 1;

export const DEFAULT_CONFIG = Object.freeze({
  schemaVersion: CONFIG_VERSION,
  connection: Object.freeze({
    baseUrl: 'http://127.0.0.1:8188',
    apiKey: '',
  }),
  automation: Object.freeze({
    autoStart: true,
    autoStop: true,
    idleMinutes: 15,
    shutdownAdopted: false,
    wakeOnComplete: true,
  }),
  local: Object.freeze({
    rootDir: '',
    launcherPath: '',
    launchMode: 'auto',
    extraArgs: '',
  }),
  timeouts: Object.freeze({
    startSeconds: 120,
    pollMs: 600,
    defaultWaitSeconds: 90,
    maxWaitSeconds: 600,
    requestMs: 30000,
  }),
  generation: Object.freeze({
    maxBatch: 8,
    maxAssetMiB: 256,
    maxPromptChars: 30000,
  }),
  skills: Object.freeze({
    maxReadChars: 12000,
  }),
});

export class ConfigError extends Error {
  code: string;
  constructor(message: string, code = 'INVALID_CONFIG') {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

const isObject = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: any, fallback = '') => (typeof v === 'string' ? v : fallback);
const bool = (v: any, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
const intIn = (v: any, min: number, max: number, fallback: number) =>
  Number.isInteger(v) && v >= min && v <= max ? v : fallback;

/** Lenient reader: bad/missing fields fall back to safe defaults. */
export function mergeConfig(raw: any) {
  const r = isObject(raw) ? raw : {};
  const src = (key: string) => (isObject(r[key]) ? r[key] : {});
  const c = src('connection'), a = src('automation'), l = src('local');
  const t = src('timeouts'), g = src('generation'), s = src('skills');
  let baseUrl = DEFAULT_CONFIG.connection.baseUrl;
  if (typeof c.baseUrl === 'string') {
    try { baseUrl = normalizeBaseUrl(c.baseUrl); } catch { /* keep default */ }
  }
  return {
    schemaVersion: CONFIG_VERSION,
    connection: {
      baseUrl,
      apiKey: typeof c.apiKey === 'string' && !/[\r\n\0]/.test(c.apiKey) && c.apiKey.length <= 8192 ? c.apiKey : '',
    },
    automation: {
      autoStart: bool(a.autoStart, DEFAULT_CONFIG.automation.autoStart),
      autoStop: bool(a.autoStop, DEFAULT_CONFIG.automation.autoStop),
      idleMinutes: intIn(a.idleMinutes, 1, 60, DEFAULT_CONFIG.automation.idleMinutes),
      shutdownAdopted: bool(a.shutdownAdopted, false),
      wakeOnComplete: bool(a.wakeOnComplete, DEFAULT_CONFIG.automation.wakeOnComplete),
    },
    local: {
      rootDir: cleanPathSetting(l.rootDir),
      launcherPath: cleanPathSetting(l.launcherPath),
      launchMode: ['auto', 'python', 'python-console', 'executable'].includes(l.launchMode) ? l.launchMode : 'auto',
      extraArgs: cleanArgsSetting(l.extraArgs),
    },
    timeouts: {
      startSeconds: intIn(t.startSeconds, 10, 600, DEFAULT_CONFIG.timeouts.startSeconds),
      pollMs: intIn(t.pollMs, 200, 5000, DEFAULT_CONFIG.timeouts.pollMs),
      defaultWaitSeconds: intIn(t.defaultWaitSeconds, 0, 600, DEFAULT_CONFIG.timeouts.defaultWaitSeconds),
      maxWaitSeconds: intIn(t.maxWaitSeconds, 1, 1800, DEFAULT_CONFIG.timeouts.maxWaitSeconds),
      requestMs: intIn(t.requestMs, 1000, 300000, DEFAULT_CONFIG.timeouts.requestMs),
    },
    generation: {
      maxBatch: intIn(g.maxBatch, 1, 16, DEFAULT_CONFIG.generation.maxBatch),
      maxAssetMiB: intIn(g.maxAssetMiB, 1, 2048, DEFAULT_CONFIG.generation.maxAssetMiB),
      maxPromptChars: intIn(g.maxPromptChars, 500, 64000, DEFAULT_CONFIG.generation.maxPromptChars),
    },
    skills: {
      maxReadChars: intIn(s.maxReadChars, 1000, 50000, DEFAULT_CONFIG.skills.maxReadChars),
    },
  };
}

function cleanPathSetting(v: any) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s || s.length > 1024 || /[\0\r\n]/.test(s)) return '';
  return s;
}

function cleanArgsSetting(v: any) {
  if (typeof v !== 'string') return '';
  if (v.length > 2000 || /[\0\r]/.test(v)) return '';
  return v.trim();
}

export function normalizeBaseUrl(input: any) {
  if (typeof input !== 'string' || !input.trim()) throw new ConfigError('ComfyUI 地址不能为空。');
  if (input.length > 2048) throw new ConfigError('ComfyUI 地址过长。');
  let u: URL;
  try { u = new URL(input.trim()); } catch { throw new ConfigError('ComfyUI 地址不是合法的 URL。'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ConfigError('ComfyUI 地址只支持 http:// 或 https://。');
  if (u.username || u.password) throw new ConfigError('请不要把账号密码写在 URL 里；如代理需要认证，请使用 API Key 栏。');
  if (u.search || u.hash) throw new ConfigError('ComfyUI 地址不要包含查询参数或 #。');
  const path = u.pathname.replace(/\/+$/, '');
  return u.origin + (path === '/' ? '' : path);
}

export function isLoopbackUrl(baseUrl: string) {
  try {
    const h = new URL(baseUrl).hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h.endsWith('.localhost');
  } catch { return false; }
}

function requireObject(v: any, name: string) {
  if (!isObject(v)) throw new ConfigError(`${name} 必须是一个对象。`);
  return v;
}
function onlyKeys(v: any, allowed: string[], name: string) {
  for (const k of Object.keys(v)) if (!allowed.includes(k)) throw new ConfigError(`${name}.${k} 不是可配置项。`);
}
function requireBool(v: any, name: string) {
  if (typeof v !== 'boolean') throw new ConfigError(`${name} 必须是布尔开关。`);
  return v;
}
function requireInt(v: any, min: number, max: number, name: string) {
  if (!Number.isInteger(v) || v < min || v > max) throw new ConfigError(`${name} 必须是 ${min}–${max} 的整数。`);
  return v;
}

/**
 * Strict patch used by the authenticated settings page.
 * An empty apiKey means "keep existing"; set clearApiKey to erase it.
 */
export function applyConfigPatch(currentInput: any, patchInput: any) {
  const current = mergeConfig(currentInput);
  const patch = requireObject(patchInput, '配置');
  onlyKeys(patch, ['connection', 'automation', 'local', 'timeouts', 'generation', 'skills', 'clearApiKey'], '配置');
  const next = structuredClone(current);
  if (patch.clearApiKey === true) next.connection.apiKey = '';
  else if (patch.clearApiKey !== undefined && patch.clearApiKey !== false) throw new ConfigError('clearApiKey 必须是布尔值。');
  if (patch.connection !== undefined) {
    const p = requireObject(patch.connection, 'connection');
    onlyKeys(p, ['baseUrl', 'apiKey'], 'connection');
    if (p.baseUrl !== undefined) next.connection.baseUrl = normalizeBaseUrl(p.baseUrl);
    if (p.apiKey !== undefined) {
      if (typeof p.apiKey !== 'string' || p.apiKey.length > 8192 || /[\r\n\0]/.test(p.apiKey)) throw new ConfigError('API Key 格式无效。');
      if (p.apiKey !== '') next.connection.apiKey = p.apiKey;
    }
  }
  if (patch.automation !== undefined) {
    const p = requireObject(patch.automation, 'automation');
    onlyKeys(p, ['autoStart', 'autoStop', 'idleMinutes', 'shutdownAdopted', 'wakeOnComplete'], 'automation');
    if (p.autoStart !== undefined) next.automation.autoStart = requireBool(p.autoStart, '自动启动');
    if (p.autoStop !== undefined) next.automation.autoStop = requireBool(p.autoStop, '自动关闭');
    if (p.idleMinutes !== undefined) next.automation.idleMinutes = requireInt(p.idleMinutes, 1, 60, '闲置分钟数');
    if (p.shutdownAdopted !== undefined) next.automation.shutdownAdopted = requireBool(p.shutdownAdopted, '手动停止按钮允许关闭非本插件启动的实例');
    if (p.wakeOnComplete !== undefined) next.automation.wakeOnComplete = requireBool(p.wakeOnComplete, '任务完成后自动唤醒原会话');
  }
  if (patch.local !== undefined) {
    const p = requireObject(patch.local, 'local');
    onlyKeys(p, ['rootDir', 'launcherPath', 'launchMode', 'extraArgs'], 'local');
    for (const key of ['rootDir', 'launcherPath']) if (p[key] !== undefined) {
      if (typeof p[key] !== 'string' || p[key].length > 1024 || /[\0\r\n]/.test(p[key])) throw new ConfigError(`${key} 格式无效。`);
      next.local[key] = p[key].trim();
    }
    if (p.launchMode !== undefined) {
      if (!['auto', 'python', 'python-console', 'executable'].includes(p.launchMode)) throw new ConfigError('launchMode 只能是 auto、python、python-console 或 executable。');
      next.local.launchMode = p.launchMode;
    }
    if (p.extraArgs !== undefined) {
      if (typeof p.extraArgs !== 'string' || p.extraArgs.length > 2000 || /[\0\r]/.test(p.extraArgs)) throw new ConfigError('extraArgs 格式无效。');
      next.local.extraArgs = p.extraArgs.trim();
    }
  }
  if (patch.timeouts !== undefined) {
    const p = requireObject(patch.timeouts, 'timeouts');
    onlyKeys(p, Object.keys(DEFAULT_CONFIG.timeouts), 'timeouts');
    const ranges: any = { startSeconds: [10, 600], pollMs: [200, 5000], defaultWaitSeconds: [0, 600], maxWaitSeconds: [1, 1800], requestMs: [1000, 300000] };
    for (const key of Object.keys(ranges)) if (p[key] !== undefined) next.timeouts[key] = requireInt(p[key], ranges[key][0], ranges[key][1], key);
  }
  if (patch.generation !== undefined) {
    const p = requireObject(patch.generation, 'generation');
    onlyKeys(p, Object.keys(DEFAULT_CONFIG.generation), 'generation');
    if (p.maxBatch !== undefined) next.generation.maxBatch = requireInt(p.maxBatch, 1, 16, '最大批量');
    if (p.maxAssetMiB !== undefined) next.generation.maxAssetMiB = requireInt(p.maxAssetMiB, 1, 2048, '单文件大小上限');
    if (p.maxPromptChars !== undefined) next.generation.maxPromptChars = requireInt(p.maxPromptChars, 500, 64000, '最大提示词长度');
  }
  if (patch.skills !== undefined) {
    const p = requireObject(patch.skills, 'skills');
    onlyKeys(p, ['maxReadChars'], 'skills');
    if (p.maxReadChars !== undefined) next.skills.maxReadChars = requireInt(p.maxReadChars, 1000, 50000, '技能读取上限');
  }
  if (next.timeouts.defaultWaitSeconds > next.timeouts.maxWaitSeconds) throw new ConfigError('默认等待时间不能大于最大等待时间。');
  return next;
}

/** Data shown to the browser/tools never contains the API key itself. */
export function publicConfig(config: any) {
  const c = structuredClone(config);
  const configured = Boolean(c.connection.apiKey);
  c.connection.apiKey = '';
  c.connection.apiKeyConfigured = configured;
  return c;
}

export function redactUrl(raw: string) {
  try {
    const u = new URL(raw);
    u.username = ''; u.password = ''; u.search = ''; u.hash = '';
    return u.href.replace(/\/$/, '');
  } catch { return '<invalid-url>'; }
}

export function tailText(v: any, max = 600) {
  const s = String(v ?? '').replace(/[\0\r]/g, '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}
