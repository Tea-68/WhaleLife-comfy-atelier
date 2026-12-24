import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomInt } from 'node:crypto';
import { ComfyClient, ComfyError } from './comfy-client.ts';
import { AssetStore, publicAsset } from './assets.ts';
import { WorkflowLibrary, renderPromptTemplate, templateVariables } from './library.ts';
import { ProcessManager, inspectSilentStartup } from './process-manager.ts';
import { mergeConfig, isLoopbackUrl, redactUrl, clipText, APP_ID } from './config.ts';
import {
  applyWorkflowOverrides, describeAnalysis, effectiveAdjustments, OverrideError,
  DEFAULT_ADJUSTMENTS, ADJUSTMENT_LABELS, CANONICAL_OVERRIDE_KEYS,
} from './workflow-analyzer.ts';
import { JsonState, ensureDir, newId, nowIso, safeJoin, writeJsonAtomic } from './storage.ts';

export class AtelierError extends Error {
  code: string;
  details: any;
  constructor(code: string, message: string, details: any = undefined) {
    super(message); this.name = 'AtelierError'; this.code = code; this.details = details;
  }
}

const ACTIVE = new Set(['submitted', 'running', 'cancelling']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const WAKE_STATUSES = new Set(['succeeded', 'failed']);
const DEFAULT_TASK = { schemaVersion: 1, tasks: [] as any[] };

function looseSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); resolve(); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Accept finite numbers and plain decimal numeric strings; refuse booleans, hex, empty or non-finite values. */
function coerceWaitSeconds(value: any): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

function errorInfo(error: any) {
  if (error instanceof AtelierError || error instanceof OverrideError || error instanceof ComfyError) {
    return { code: error.code || 'ERROR', message: clipText(error.message, 1800), ...(error.details ? { details: error.details } : {}) };
  }
  return { code: 'INTERNAL_ERROR', message: clipText(error?.message || String(error), 600) };
}

export class AtelierService {
  root: string;
  ctx: any;
  logger: any;
  getRawConfig: () => Promise<any>;
  library: WorkflowLibrary;
  assets: AssetStore;
  tasks: JsonState;
  pm: ProcessManager;
  refreshing: Map<string, Promise<any>>;
  galleryHanding: Map<string, Promise<any>>;
  wakeJobs: Map<string, Promise<any>>;
  activeTaskWaiters: Map<string, number>;
  clients: Map<string, ComfyClient>;
  maintenance: JsonState;
  cleanupRunning: boolean;
  constructor({ root, ctx, getRawConfig }: any) {
    this.root = root;
    this.ctx = ctx;
    this.logger = ctx?.logger || console;
    this.getRawConfig = getRawConfig || (async () => ({}));
    this.library = new WorkflowLibrary(root);
    this.assets = new AssetStore(root);
    this.tasks = new JsonState(path.join(root, 'tasks-index.json'), DEFAULT_TASK);
    this.refreshing = new Map();
    this.galleryHanding = new Map();
    this.wakeJobs = new Map();
    this.activeTaskWaiters = new Map();
    this.clients = new Map();
    this.maintenance = new JsonState(path.join(root, 'maintenance.json'), { schemaVersion: 1, lastCleanupAt: null, lastAutoCleanupAt: null, lastResult: null });
    this.cleanupRunning = false;
    this.pm = new ProcessManager({
      root, getConfig: async () => mergeConfig(await this.getRawConfig()), logger: this.logger,
      makeClient: (cfg: any) => this.clientFor(cfg),
      activeJobsProbe: async () => this.activeCount(),
    });
  }
  async initialize() {
    await ensureDir(this.root);
    await Promise.all([this.library.initialize(), this.assets.initialize(), this.pm.initialize()]);
    await Promise.all([this.tasks.read(), this.maintenance.read()]);
    // Existing terminal tasks predate completion wake-up: never replay old deliveries.
    // Active tasks from before an upgrade stay armed and will wake once when they finish.
    await this.tasks.update((s) => {
      if (!Array.isArray(s.tasks)) s.tasks = [];
      for (const t of s.tasks) {
        if (t.status === 'cancelling' && !t.cancelStage) t.cancelStage = 'interrupt-requested';
        if (typeof t.wakeState !== 'string' || !t.wakeState) {
          t.wakeState = TERMINAL.has(t.status) ? 'legacy' : ACTIVE.has(t.status) ? 'armed' : 'none';
          t.wakeAttempts = 0;
        } else if (t.wakeState === 'queued' || t.wakeState === 'running') {
          // A prior plugin process cannot resume its promise/beforeRun closure. Retry within the
          // same two-attempt budget; a previously cancelled/handled task is never resurrected.
          const attempts = Number.isInteger(t.wakeAttempts) ? t.wakeAttempts : 0;
          t.wakeState = attempts < 2 ? 'retry' : 'failed';
          t.wakeError = 'wake interrupted by plugin restart';
        }
      }
    });
  }
  clientFor(cfg: any) {
    const key = JSON.stringify([cfg.connection.baseUrl, cfg.connection.apiKey, cfg.timeouts.requestMs]);
    let client = this.clients.get(key);
    if (!client) {
      client = new ComfyClient({ baseUrl: cfg.connection.baseUrl, apiKey: cfg.connection.apiKey, timeoutMs: cfg.timeouts.requestMs, infoTtlMs: 60000 });
      this.clients.set(key, client);
      while (this.clients.size > 4) { const oldest = this.clients.keys().next().value; if (oldest !== undefined) this.clients.delete(oldest); }
    }
    return client;
  }
  async config() { return mergeConfig(await this.getRawConfig()); }

  commandError(error: any) {
    const info = errorInfo(error);
    return { ok: false, error: info };
  }

  // ---------------------------------------------------------------------------
  // Catalog and skills
  // ---------------------------------------------------------------------------
  async catalog(args: any = {}) {
    const all = await this.library.list({ includeDisabled: args.includeDisabled === true });
    const nameCounts = await this.library.nameCounts();
    const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const kind = args.kind === 'image' || args.kind === 'video' ? args.kind : null;
    const result: any[] = [];
    for (const w of all) {
      if (kind && w.kind !== kind) continue;
      if (query) {
        const hay = [w.id, w.name, w.description, ...(w.triggers || [])].join('\n').toLowerCase();
        if (!hay.includes(query)) continue;
      }
      const skillFiles = await this.library.skillFiles(w.id);
      const enabled: string[] = [], disabled: string[] = [];
      for (const [key, value] of Object.entries(w.adjustments || {})) (value ? enabled : disabled).push(key);
      result.push({
        id: w.id, name: w.name, kind: w.kind, enabled: w.enabled !== false,
        description: w.description || '', triggers: w.triggers || [],
        hasSkill: skillFiles.length > 0, skillFiles,
        ...((nameCounts.get(String(w.name || '').trim().toLowerCase()) || 1) > 1 ? { duplicateNameWarning: '这是历史同名工作流之一；请优先用 id 调用，避免按名称产生歧义。' } : {}),
        hasPromptTemplate: Boolean(w.promptTemplate),
        ...(w.promptTemplate ? { templateVariables: templateVariables(w.promptTemplate) } : {}),
        promptEditable: Boolean(w.analysis.positivePrimary), negativeEditable: Boolean(w.analysis.negativePrimary),
        enabledParams: enabled, disabledParams: disabled,
        ...(args.verbose ? { analysisSummary: describeAnalysis(w.analysis), warnings: w.analysis.warnings } : {}),
      });
    }
    return { ok: true, total: result.length, workflows: result, hint: '用户的要求命中某个工作流后，先调用 atelier_read_workflow_skill(workflow=id) 读取技能与参数，再调用 atelier_generate。' };
  }

  async readWorkflowSkill(args: any) {
    const w = await this.library.get(args.workflow);
    if (!w) throw new AtelierError('WORKFLOW_NOT_FOUND', `找不到工作流 "${clipText(args.workflow, 80)}"。先用 atelier_catalog 查看。`);
    const cfg = await this.config();
    const duplicateNameCount = (await this.library.nameCounts()).get(String(w.name || '').trim().toLowerCase()) || 1;
    let skill: any;
    try { skill = await this.library.readSkill(w.id, args.file, cfg.skills.maxReadChars); }
    catch (e: any) {
      if (e?.code === 'SKILL_FILE_NOT_FOUND') throw new AtelierError('SKILL_FILE_NOT_FOUND', clipText(e.message, 1000));
      if (/技能文件|只能接收|路径/.test(String(e?.message))) throw new AtelierError('INVALID_SKILL_FILE', clipText(e.message, 500));
      throw e;
    }
    const analysis = w.analysis;
    const enabled = effectiveAdjustments(analysis, w.adjustments);
    const controls: any[] = [];
    for (const key of Object.keys(DEFAULT_ADJUSTMENTS)) {
      if (!analysis.available?.[key]) continue;
      const values = [...new Set((analysis.targets[key] || []).map((t: any) => `${typeof t.value === 'string' ? clipText(t.value, 90) : t.value}（#${t.nodeId}.${t.key}）`))];
      controls.push({ name: key, label: (ADJUSTMENT_LABELS as any)[key], enabled: Boolean(enabled[key]), current: values, defaultAuto: (DEFAULT_ADJUSTMENTS as any)[key] });
    }
    const guide = [
      `# 工作流：${w.name}`,
      `ID：${w.id}；类型：${w.kind === 'video' ? '视频' : '图片'}；状态：${w.enabled ? '启用' : '已停用'}。`,
      `用途说明：${w.description || '（用户尚未填写说明）'}`,
      `对话触发词：${(w.triggers || []).length ? w.triggers.join('、') : '（无；只能在明确指定工作流时使用）'}`,
      '',
      '## 内置参数说明（插件实时分析，可靠事实）',
      describeAnalysis(analysis),
      '',
      '## Agent 修改规则',
      '- 只根据用户本次的明确要求改参数；用户没说改数值时，保留原值（启用的 seed 会按下方规则自动随机）。',
      `- 可传入的 override 名：${CANONICAL_OVERRIDE_KEYS.join(', ')}。prompt/negative_prompt 是 atelier_generate 顶层参数，其余放进 overrides。`,
      '- 已开启：' + (controls.filter((c) => c.enabled).map((c) => c.name).join(', ') || '（仅提示词）'),
      '- 已关闭或不可用（不要传）：' + (controls.filter((c) => !c.enabled).map((c) => c.name).join(', ') || '（无）'),
      '- seed 开启时：不传 seed 会自动随机；传整数可复现；传 "random" 也可。prompt 始终按你要生成的内容重写。',
      '- 多阶段/自定义工作流：只有分析列出的普通采样节点可改；高级、局部区间、LoRA、放大等非通用参数有意保持原值。',
      `- 当前各参数找到的位置/默认值：${controls.map((c) => `${c.name}=${c.enabled ? '开' : '关'} [${c.current.join('；')}]`).join(' | ') || '（没有可自动修改的通用数值参数）'}`,
      ...(w.promptTemplate ? [
        '',
        '## 可选提示词模板（用户配置）',
        `- 正向模板需要的变量：${templateVariables(w.promptTemplate).join(', ') || '（无变量，纯固定文本）'}。`,
        '- 想套用模板时，不传顶层 prompt，改传 template_vars（变量名到文本或数字的对象），插件会替换 {{变量名}} 并生成最终 prompt。若模板缺变量会报 TEMPLATE_VAR_MISSING。',
        '- 用户没要求模板、或模板不适合当前内容时，仍可直接传完整 prompt，不受模板限制。模板是可选扩展，不改变原有自由写提示词方式。',
        ...(w.negativeTemplate ? [`- 配置了负向模板，需要的变量：${templateVariables(w.negativeTemplate).join(', ') || '（无变量）'}；未显式传 negative_prompt 时会用同一组 template_vars 渲染。`] : []),
      ] : []),
    ].join('\n');
    return {
      ok: true, workflow: w.id, name: w.name, kind: w.kind, description: w.description || '', triggers: w.triggers || [],
      hasSkill: skill.hasSkill, skillFiles: skill.files, file: skill.file, content: skill.content, skillChars: skill.chars, truncated: skill.truncated,
      skillToken: skill.hasSkill ? skill.skillToken : null,
      note: skill.hasSkill ? '用户导入的技能包如下；请遵循其提示词风格，同时不得越过内置参数规则。' : '这个工作流没有导入技能包，不影响使用。请按通用提示词原则围绕工作流用途写 prompt，并按需调整已开启的通用参数。',
      ...(duplicateNameCount > 1 ? { duplicateNameWarning: `当前有 ${duplicateNameCount} 个历史同名工作流；请优先用 id 调用或提示用户手动重命名，不要假设按名称总是命中自己。` } : {}),
      builtInGuide: guide, controls,
      ...(w.promptTemplate ? { promptTemplate: w.promptTemplate, ...(w.negativeTemplate ? { negativeTemplate: w.negativeTemplate } : {}) } : {}),
    };
  }

  async matchWorkflows(text: string) {
    const input = String(text || '').toLowerCase();
    if (!input) return [];
    const hits: any[] = [];
    for (const w of await this.library.list({ includeDisabled: false })) {
      let score = 0, matched = '';
      const candidates = [w.id, w.name, ...(w.triggers || [])];
      for (const raw of candidates) {
        const token = String(raw || '').trim().toLowerCase();
        if (!token || token.length > 100) continue;
        let found = false;
        if (/^[a-z0-9][a-z0-9 _./-]*$/i.test(token)) {
          found = token.length >= 2 && new RegExp(`(?<![a-z0-9_-])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i').test(input);
        } else found = input.includes(token);
        if (found && token.length > score) { score = token.length; matched = raw; }
      }
      if (score > 0) hits.push({ id: w.id, name: w.name, kind: w.kind, matched, score });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, 3);
  }

  buildRoutingContext(hits: any[]) {
    if (!hits?.length) return null;
    if (hits.length > 1) {
      const kinds = new Set(hits.map((h) => h.kind));
      const media = kinds.size === 1 ? (hits[0].kind === 'video' ? '视频' : '图片') : '图片或视频';
      const intro = `【Comfy 工坊 · 工作流候选】用户本轮可能提到多个配方：${hits.map((h) => `「${h.name}」(id=${h.id}, matched=${h.matched})`).join('、')}。请根据用户的真实意图选择最贴合的一个；不确定或描述不足以区分时先澄清。`;
      const text = `\n${intro}\n若用户是在要求生成或修改${media}：先确定要用的候选，再用它的 id 调用 atelier_read_workflow_skill 阅读技能/参数，随后按用户要求写提示词并调用 atelier_generate。不要把命中长度或列表先后当作选择依据。仅闲聊或询问时忽略。`;
      return Array.from(text).slice(0, 1010).join('');
    }
    const intro = `【Comfy 工坊 · 工作流命中提示】用户本轮提到了工作流「${hits[0].name}」的触发词「${hits[0].matched}」。`;
    const text = `\n${intro}\n若用户是在要求生成或修改${hits[0].kind === 'video' ? '视频' : '图片'}：先调用 atelier_read_workflow_skill(workflow="${hits[0].id}") 阅读技能/参数，再按用户要求写提示词并调用 atelier_generate(workflow="${hits[0].id}", ...)。仅闲聊或询问时忽略。`;
    return Array.from(text).slice(0, 1010).join('');
  }

  // ---------------------------------------------------------------------------
  // Runtime status
  // ---------------------------------------------------------------------------
  async activeCount() {
    const s = await this.tasks.read();
    return (s.tasks || []).filter((t: any) => ACTIVE.has(t.status)).length;
  }
  async runtimeStatus() {
    const active = await this.activeCount();
    const st: any = await this.pm.status({ activeTasks: active });
    const cfg = await this.config();
    return {
      ok: true,
      ...st,
      baseUrl: redactUrl(cfg.connection.baseUrl),
      apiKeyConfigured: Boolean(cfg.connection.apiKey),
      autoStartConfigured: cfg.automation.autoStart,
      storage: cfg.storage,
      activeTasks: active,
      localLaunchConfigured: Boolean(cfg.local.rootDir || cfg.local.launcherPath),
    };
  }
  clearModelCache() {
    let cleared = 0;
    const clients = this.clients.size;
    for (const client of this.clients.values()) cleared += client.clearInfoCache();
    this.logger?.info?.('Comfy 工坊节点缓存已清空', { clients, entries: cleared });
    return { ok: true, clearedEntries: cleared, cachedClients: clients, note: '已清空本进程内 /object_info 内存缓存；不会启动、停止或重排任何任务。下一次选参/读取节点会重新请求 ComfyUI。' };
  }

  // ---------------------------------------------------------------------------
  // Generation and task polling
  // ---------------------------------------------------------------------------
  private vramGuard(cfg: any, health: any) {
    const requiredMiB = cfg.automation.vramRequiredMiB;
    const allDevices: any[] = Array.isArray(health?.devices) ? health.devices : [];
    const requestedIndex = cfg.automation.vramDeviceIndex;
    const devices = requestedIndex >= 0
      ? (allDevices[requestedIndex] && Number.isFinite(allDevices[requestedIndex].vramFreeMiB) ? [allDevices[requestedIndex]] : [])
      : allDevices.filter((d: any) => Number.isFinite(d?.vramFreeMiB));
    if (!devices.length) {
      const why = requestedIndex >= 0 ? `指定的设备序号 ${requestedIndex} 不在本次 ComfyUI 报告里或没有可用显存读数` : '暂时读不到可用显存';
      return { status: 'unknown', blocked: false, freeMiB: null, requiredMiB, device: null, mode: cfg.automation.vramGuardMode, deviceIndex: requestedIndex, message: `显存守卫：已开启但${why}（门槛 ${requiredMiB} MiB），本次不阻止提交；若随后 OOM，请检查设备序号、显卡驱动或稍后重试。` };
    }
    const best = requestedIndex >= 0 ? devices[0] : devices.reduce((a: any, b: any) => b.vramFreeMiB > a.vramFreeMiB ? b : a);
    const selectedIndex = requestedIndex >= 0 ? requestedIndex : allDevices.indexOf(best);
    const base = { freeMiB: best.vramFreeMiB, requiredMiB, device: best.name || 'unknown', deviceIndex: selectedIndex, selection: requestedIndex >= 0 ? 'explicit' : 'max-free', mode: cfg.automation.vramGuardMode };
    if (best.vramFreeMiB >= requiredMiB) return { status: 'ok', blocked: false, ...base, message: `显存守卫：可用显存 ${best.vramFreeMiB} MiB ≥ 门槛 ${requiredMiB} MiB。` };
    const blocked = cfg.automation.vramGuardMode === 'block';
    return {
      status: blocked ? 'blocked' : 'warn', blocked, ...base,
      message: `显存守卫：${best.name || 'GPU'} 当前可用显存约 ${best.vramFreeMiB} MiB，低于门槛 ${requiredMiB} MiB。${blocked ? '已按“阻止提交”模式停止本次生成；释放显存、降低门槛或改用更轻量工作流后重试。' : '当前为“仅提示”模式，仍继续提交；实际峰值取决于模型、分辨率、批量和其它节点，可能 OOM。'}`,
    };
  }

  private async queueForSubmission(client: ComfyClient, signal?: AbortSignal) {
    const q: any = await client.queueActivity(signal, Math.min(3000, client.timeoutMs));
    if (!q.known) return { known: false, running: null, pending: null, ahead: null, error: q.error || 'queue unavailable' };
    return { known: true, running: q.running, pending: q.pending, ahead: q.running + q.pending };
  }

  async generate(args: any) {
    if (!args || typeof args !== 'object') throw new AtelierError('INVALID_INPUT', '参数必须是对象。');
    const w = await this.library.get(args.workflow);
    if (!w) throw new AtelierError('WORKFLOW_NOT_FOUND', `找不到工作流 "${clipText(args.workflow, 80)}"。先用 atelier_catalog 或上下文提示里的 id。`);
    if (w.enabled === false) throw new AtelierError('WORKFLOW_DISABLED', `工作流「${w.name}」在 Comfy 工坊里已停用。`);
    const cfg = await this.config();
    let finalPrompt = args.prompt;
    let finalNegative = args.negative_prompt;
    let templateUsed: any = null;
    let skippedNegativeTemplate = false;
    if (args.template_vars !== undefined) {
      if (typeof finalPrompt === 'string' && finalPrompt.trim()) throw new AtelierError('INVALID_INPUT', '使用 template_vars 套用模板时不要同时传 prompt；想自由写提示词就省略 template_vars。');
      if (!w.promptTemplate) throw new AtelierError('TEMPLATE_NOT_CONFIGURED', `工作流「${w.name}」没有配置正向提示词模板；请直接传 prompt。`);
      try {
        const positive = renderPromptTemplate(w.promptTemplate, args.template_vars);
        let negativeUsed: any = null;
        if (finalNegative === undefined && w.negativeTemplate && w.analysis.negativePrimary) negativeUsed = renderPromptTemplate(w.negativeTemplate, args.template_vars);
        else if (finalNegative === undefined && w.negativeTemplate) skippedNegativeTemplate = true;
        finalPrompt = positive.text;
        if (negativeUsed) finalNegative = negativeUsed.text;
        templateUsed = { positiveUsed: positive.used, ...(negativeUsed ? { negativeUsed: negativeUsed.used } : {}) };
      } catch (error: any) {
        throw new AtelierError(error?.code || 'TEMPLATE_ERROR', error?.message || '提示词模板渲染失败。');
      }
    } else if (typeof finalPrompt !== 'string' || !finalPrompt.trim()) {
      throw new AtelierError('INVALID_INPUT', 'prompt 必须是非空字符串；若该工作流配置了模板，也可以省略 prompt 改传 template_vars。');
    }
    if (finalNegative !== undefined && typeof finalNegative !== 'string') throw new AtelierError('INVALID_INPUT', 'negative_prompt 必须是字符串。');
    if (args.overrides !== undefined && (args.overrides === null || typeof args.overrides !== 'object' || Array.isArray(args.overrides))) throw new AtelierError('INVALID_INPUT', 'overrides 必须是对象。');
    const overrides = args.overrides || {};
    if (Object.hasOwn(overrides, 'prompt') || Object.hasOwn(overrides, 'negative_prompt')) throw new AtelierError('INVALID_INPUT', 'prompt 和 negative_prompt 请放在 atelier_generate 顶层，不要放进 overrides。');
    const requestedWait = args.wait_seconds === undefined ? cfg.timeouts.defaultWaitSeconds : args.wait_seconds;
    const parsedWait = coerceWaitSeconds(requestedWait);
    if (parsedWait === null) throw new AtelierError('INVALID_INPUT', `wait_seconds 必须是非负有限数字；本机配置上限为 ${cfg.timeouts.maxWaitSeconds} 秒，超过会截断。`);
    const waitSeconds = Math.min(cfg.timeouts.maxWaitSeconds, Math.floor(parsedWait));
    let token = null;
    const skills = await this.library.skillRevision(w.id);
    if (skills) {
      token = skills;
      if (args.skill_token !== token) {
        throw new AtelierError('SKILL_NOT_READ', `工作流「${w.name}」有用户导入的技能包。请先调用 atelier_read_workflow_skill(workflow="${w.id}")，把返回的 skillToken 原样放进本次 skill_token，再按技能写 prompt 后重试。`, { workflow: w.id });
      }
    }
    const workflow = await this.library.readWorkflow(w.id);
    if (!workflow) throw new AtelierError('WORKFLOW_FILE_MISSING', '工作流定义文件丢失，请重新导入。');
    const signal = args.__signal;
    if (signal?.aborted) throw new AtelierError('CANCELLED', '调用已取消。');
    const started = await this.pm.ensureOnline({ signal });
    const client: ComfyClient = started.client;
    const guard = cfg.automation.vramGuard ? this.vramGuard(cfg, started.health) : null;
    if (guard?.blocked) throw new AtelierError('INSUFFICIENT_VRAM', guard.message, { freeMiB: guard.freeMiB, requiredMiB: guard.requiredMiB, device: guard.device, mode: 'block' });
    const queueAtSubmit = await this.queueForSubmission(client, signal);
    const choices: Record<string, string[]> = {};
    const needsChoices = new Set(['aspect_ratio', 'sampler', 'scheduler'].filter((k) => overrides[k] !== undefined));
    for (const cat of needsChoices) {
      for (const t of w.analysis.targets[cat] || []) {
        const choiceKey = `${t.nodeId}.${t.key}`;
        if (!choices[choiceKey]) choices[choiceKey] = await client.choicesFor(t.classType, t.key, signal);
      }
    }
    const enabled = effectiveAdjustments(w.analysis, w.adjustments);
    let appliedResult: any;
    try {
      appliedResult = applyWorkflowOverrides(workflow, w.analysis, { ...overrides, prompt: finalPrompt, ...(finalNegative !== undefined ? { negative_prompt: finalNegative } : {}) }, {
        enabled, choices, maxBatch: cfg.generation.maxBatch, maxPromptChars: cfg.generation.maxPromptChars, randomInt: (n: number) => randomInt(n),
      });
    } catch (error: any) {
      if (error instanceof OverrideError) throw new AtelierError(error.code, error.message, error.details);
      throw error;
    }
    if (guard && !guard.blocked && guard.status !== 'ok') appliedResult.warnings.push(guard.message);
    if (skippedNegativeTemplate) appliedResult.warnings.push('这个工作流未识别到可编辑的独立负向提示词入口，已跳过遗留的负向模板；本次正向生成不受影响。');
    if (templateUsed) appliedResult.warnings.push(`本次使用工作流提示词模板渲染（变量：${[...new Set([...templateUsed.positiveUsed, ...(templateUsed.negativeUsed || [])])].join(', ') || '无'}）。`);
    if (queueAtSubmit.known && queueAtSubmit.ahead > 0) appliedResult.warnings.push(`提交时 ComfyUI 队列已有 ${queueAtSubmit.ahead} 个任务（运行中 ${queueAtSubmit.running}，等待 ${queueAtSubmit.pending}）；本任务会排在它们后面。`);
    this.pm.touch();
    let submitted: any;
    try {
      submitted = await client.submit(appliedResult.workflow, signal);
    } catch (error: any) {
      if (error instanceof ComfyError) throw new AtelierError(error.code, error.message, error.details);
      throw error;
    }
    await this.pm.persistUse();
    const now = nowIso();
    const record: any = {
      taskId: newId('task', 6), promptId: submitted.promptId, status: 'submitted',
      workflowId: w.id, workflowName: w.name, kind: w.kind,
      createdAt: now, updatedAt: now, completedAt: null,
      prompt: finalPrompt.trim(), negativePrompt: typeof finalNegative === 'string' ? finalNegative : '',
      applied: appliedResult.applied, requested: appliedResult.requested || {}, warnings: appliedResult.warnings || [], assetIds: [], error: null,
      ...(templateUsed ? { templateUsed } : {}), queueAtSubmit,
      ...(guard ? { vramGuard: guard } : {}),
      sessionId: typeof args.__session?.id === 'string' ? args.__session.id : '',
      galleryItems: [], galleryNote: '',
      wakeState: 'armed', wakeAttempts: 0, wakeRequestedAt: null, wakeQueuedAt: null, wakeFinishedAt: null, wakeError: null,
    };
    await this.tasks.update((s) => { if (!Array.isArray(s.tasks)) s.tasks = []; s.tasks.push(record); });
    return this.waitForTask(record.taskId, { waitSeconds, signal: signal || this.ctx?.signal, session: args.__session });
  }

  private refreshGuard(taskId: string, fn: () => Promise<any>) {
    const running = this.refreshing.get(taskId);
    if (running) return running;
    const p = fn().finally(() => { this.refreshing.delete(taskId); });
    this.refreshing.set(taskId, p);
    return p;
  }

  async taskRecord(taskId: string): Promise<any | null> {
    if (typeof taskId !== 'string' || !/^task_[a-f0-9]{12}$/.test(taskId)) return null;
    const s = await this.tasks.read();
    return (s.tasks || []).find((t: any) => t.taskId === taskId) || null;
  }

  /**
   * Optional WhaleLife gallery bridge. The official gallery only publishes offerMedia;
   * gallery_collect is its own tool. We follow the same two-step handoff as 画室, but only
   * when a real tool session is available. Files remain in this plugin's asset store regardless.
   */
  async handAssetsToGallery(taskId: string, session: any, signal?: AbortSignal) {
    if (!/^task_[a-f0-9]{12}$/.test(taskId)) return null;
    const old = this.galleryHanding.get(taskId);
    if (old) return old;
    const work = this.doHandAssetsToGallery(taskId, session, signal).finally(() => { this.galleryHanding.delete(taskId); });
    this.galleryHanding.set(taskId, work);
    return work;
  }

  private async doHandAssetsToGallery(taskId: string, session: any, signal?: AbortSignal) {
    let rec = await this.taskRecord(taskId);
    if (!rec || rec.status !== 'succeeded') return rec;
    const actualSession = session && typeof session === 'object' && typeof session.id === 'string' && session.id ? session : null;
    const gallery = typeof this.ctx?.get === 'function' ? this.ctx.get('gallery', false) : null;
    const items: any[] = Array.isArray(rec.galleryItems) ? structuredClone(rec.galleryItems) : [];
    const save = async (note?: string) => {
      await this.tasks.update((s) => {
        const t = s.tasks.find((x: any) => x.taskId === taskId);
        if (t) { t.galleryItems = structuredClone(items); if (note !== undefined) t.galleryNote = note; }
      });
    };
    const images: any[] = [];
    for (const assetId of rec.assetIds || []) {
      const info = await this.assets.fileInfo(assetId).catch(() => null);
      if (info?.asset?.kind === 'image') images.push(info);
    }
    if (!images.length) {
      const note = '当前只有图片能交给 WhaleLife 图库发送；视频、音频或其它文件仅保存在 Comfy 工坊资产库。';
      await save(note); return this.taskRecord(taskId);
    }
    if (!gallery || typeof gallery.offerMedia !== 'function') {
      if (items.some((x) => x.galleryId)) return rec; // keep previous successful handoff if gallery was later stopped
      await save('WhaleLife 图库插件未运行或版本不支持 offerMedia；图片只保存在 Comfy 工坊资产库，当前不能转交给 QQ。'); return this.taskRecord(taskId);
    }
    if (!actualSession) {
      if (items.some((x) => x.galleryId)) return rec;
      await save('这次调用没有真实会话上下文，不能交给图库；请 Agent 在当前聊天会话中再调用 atelier_task_status 或 atelier_assets，插件会自动补交。'); return this.taskRecord(taskId);
    }
    for (const info of images) {
      const asset = info.asset;
      let item = items.find((x) => x.assetId === asset.id);
      if (item?.galleryId) continue;
      if (!item) { item = { assetId: asset.id, mediaRef: null, galleryId: null, note: '' }; items.push(item); }
      if (!item.mediaRef) {
        try {
          if (signal?.aborted || this.ctx?.signal?.aborted) return rec;
          // The gallery contract currently accepts base64 only. Encode sequentially and drop the
          // Buffer reference before awaiting the other plugin, so large images are not retained twice.
          let bytes: Buffer | null = await fs.readFile(info.abs);
          let payload: string | null = bytes.toString('base64');
          bytes = null;
          const offered = await gallery.offerMedia({ sessionId: actualSession.id, base64: payload, source: 'comfy-atelier' }, { signal });
          payload = null;
          item.mediaRef = String(offered?.mediaRef || '').trim() || null;
          if (!item.mediaRef) item.note = '图库没有返回临时引用。';
        } catch (error: any) {
          item.note = `图库拒收：${clipText(error?.message || error, 180)}`;
        }
        await save(undefined);
        if (!item.mediaRef) continue;
      }
      if (typeof this.ctx?.tools?.call !== 'function') { item.note = '当前宿主没有可用的 gallery_collect 调用入口。'; continue; }
      try {
        const call = await this.ctx.tools.call('gallery_collect', {
          mediaRef: item.mediaRef,
          description: clipText(asset.prompt || rec.prompt || rec.workflowName || 'Comfy 工坊生成图片', 500),
          tags: ['Comfy 工坊', '生成'],
          purposes: ['image'],
        }, actualSession);
        const result = call?.result ?? call;
        const galleryId = String(result?.asset?.id ?? result?.id ?? '').trim();
        if (result?.ok !== false && /^[a-f0-9]{64}$/.test(galleryId)) { item.galleryId = galleryId; item.note = ''; }
        else item.note = `图库未入库：${clipText(result?.error || '没有返回图片 ID', 200)}`;
      } catch (error: any) {
        item.note = `自动入库失败：${clipText(error?.message || error, 180)}`;
      }
      await save(undefined);
    }
    const done = items.filter((x) => x.galleryId).length;
    let note = '';
    if (!done) {
      const withRef = items.find((x) => x.mediaRef);
      note = withRef
        ? `图片已交给图库临时引用，但自动收藏没有成功（${clipText(withRef.note || '未知原因', 180)}）。可让 Agent 在当前会话用 gallery_collect 重试。`
        : `图片没能交进图库：${clipText(items.find((x) => x.note)?.note || '图库没有接收。', 200)}。文件只在 Comfy 工坊资产库。`;
    } else if (done < images.length) {
      note = `已自动入库 ${done}/${images.length} 张，其余：${clipText(items.filter((x) => !x.galleryId).map((x) => x.note).join('；'), 240)}`;
    }
    await save(note);
    return this.taskRecord(taskId);
  }

  /** Read-only ComfyUI queue view plus positions of this plugin's own active tasks. Never starts the backend. */
  async queueSnapshot(signal?: AbortSignal) {
    const cfg = await this.config();
    const client = this.clientFor(cfg);
    const q: any = await client.queueActivity(signal || this.ctx?.signal);
    const taskState: any = await this.tasks.read();
    const tasks = Array.isArray(taskState.tasks) ? taskState.tasks : [];
    const ownTasks = tasks.filter((t: any) => ACTIVE.has(t.status)).map((t: any) => {
      const ri = Array.isArray(q.runningIds) ? q.runningIds.indexOf(t.promptId) : -1;
      const pi = Array.isArray(q.pendingIds) ? q.pendingIds.indexOf(t.promptId) : -1;
      return {
        taskId: t.taskId, status: t.status,
        queueState: !q.known ? 'unknown' : ri >= 0 ? (t.status === 'cancelling' ? 'cancelling-running' : 'running') : pi >= 0 ? (t.status === 'cancelling' ? 'cancelling-pending' : 'pending') : t.status === 'cancelling' ? 'cancelling-not-reported' : 'not-reported',
        ...(t.status === 'cancelling' && t.cancelStage ? { cancelStage: t.cancelStage } : {}),
        ...(pi >= 0 ? { pendingPosition: pi + 1 } : {}),
      };
    });
    return {
      ok: true, known: Boolean(q.known), running: q.known ? q.running : null, pending: q.known ? q.pending : null,
      total: q.known ? q.running + q.pending : null, ownTasks,
      note: q.known ? '只读取 ComfyUI 队列；running/pending 包含手动任务和其它客户端任务。ownTasks 仅列本插件任务；cancelling-running/pending 表示取消中且后端仍报告，cancelling-not-reported 表示取消中但当前队列里已找不到（等待历史/对账确认）。' : `暂时无法读取 ComfyUI 队列：${q.error || '后端不可达'}。本查询不会启动后端。`,
    };
  }

  /** User-requested cancellation. Only tasks recorded by this plugin are eligible; pending deletion is prompt-id scoped. */
  async cancelTask(taskId: any, signal?: AbortSignal) {
    if (typeof taskId !== 'string' || !/^task_[a-f0-9]{12}$/.test(taskId)) throw new AtelierError('INVALID_INPUT', '任务 ID 无效。');
    let rec = await this.taskRecord(taskId);
    if (!rec) throw new AtelierError('TASK_NOT_FOUND', '找不到这个任务。');
    if (rec.status === 'cancelling') {
      const view = await this.queueSnapshot(signal);
      const own = view.ownTasks.find((x: any) => x.taskId === taskId);
      return { ...(await this.taskSummary(rec)), outcome: 'already-requested', queueState: own?.queueState || 'unknown', cancelStage: rec.cancelStage || 'unknown', note: `之前已发送过取消请求（阶段：${rec.cancelStage || 'unknown'}）；后台正在对账，本次不会重复中断。请用 atelier_queue 或稍后用 atelier_task_status 查看。` };
    }
    if (!ACTIVE.has(rec.status)) return { ...(await this.taskSummary(rec)), outcome: 'already-finished', note: '任务已经结束，不需要取消；不会中断后端的其他任务。' };
    if (rec.status === 'submitted') {
      // A just-submitted prompt can briefly be absent from /queue before ComfyUI enqueues it; queue truth below decides.
    }
    const cfg = await this.config();
    const client = this.clientFor(cfg);
    let q: any = await client.queueActivity(signal || this.ctx?.signal);
    if (!q.known) throw new AtelierError('QUEUE_UNAVAILABLE', `暂时无法确认 ComfyUI 队列，本次没有发送中断请求，也没有改动任务状态。${q.error ? ' 原因：' + clipText(q.error, 120) : ''}`);
    const pending = q.pendingIds.includes(rec.promptId);
    const running = q.runningIds.includes(rec.promptId);
    if (!pending && !running) {
      const latest = await this.refreshTask(taskId, signal).catch(() => rec);
      if (TERMINAL.has(latest.status)) return { ...(await this.taskSummary(latest)), outcome: 'already-finished', note: '后端队列里已没有这个任务，核对历史后发现它已经结束；没有向任何任务发送中断。' };
      throw new AtelierError('QUEUE_NOT_FOUND', 'ComfyUI 队列里暂时找不到这个任务，无法安全地定向取消；没有发送中断或清空队列。稍后可重试 atelier_queue 核对。');
    }
    let shouldInterrupt = running;
    const prevStatus = rec.status, prevWake = rec.wakeState, now = nowIso();
    const restore = async () => {
      await this.tasks.update((s) => {
        const t = s.tasks.find((x: any) => x.taskId === taskId);
        if (t && t.status === 'cancelling') {
          t.status = prevStatus; t.updatedAt = nowIso(); t.wakeState = prevWake;
          delete t.cancelRequestedAt; delete t.cancelStage; delete t.cancelRequestedBy; delete t.wakeHandledAt;
        }
      });
    };
    if (pending) {
      await this.tasks.update((s) => {
        const t = s.tasks.find((x: any) => x.taskId === taskId);
        if (t) { t.status = 'cancelling'; t.cancelStage = 'remove-requested'; t.cancelRemoveAttempts = 1; t.cancelRequestedAt = now; t.cancelRequestedBy = 'user'; t.updatedAt = now; t.wakeState = 'handled'; t.wakeHandledAt = now; }
      });
      try { await client.removePending(rec.promptId, signal || this.ctx?.signal); }
      catch (error: any) { await restore(); throw new AtelierError('CANCEL_FAILED', `取消排队任务失败：${clipText(error?.message || error, 200)}。任务状态已恢复，可稍后重试。`); }
      const after: any = await client.queueActivity(signal || this.ctx?.signal);
      if (after.known && after.runningIds.includes(rec.promptId)) { shouldInterrupt = true; }
      else if (after.known && !after.pendingIds.includes(rec.promptId)) {
        const latest = await this.refreshTask(taskId, signal).catch(() => rec);
        if (TERMINAL.has(latest.status)) return { ...(await this.taskSummary(latest)), outcome: 'already-finished', note: '移除排队请求发出后核对发现任务已经实际结束；最终状态以成功或失败结果为准，没有发送中断。' };
        const done = await this.markCancelled(taskId, '任务在排队阶段已按用户请求取消，未开始执行。');
        return { ...(await this.taskSummary(done)), outcome: 'removed-from-queue' };
      } else {
        rec = await this.taskRecord(taskId);
        return { ...(await this.taskSummary(rec)), outcome: 'remove-unconfirmed', note: '移除排队请求已发出但暂未确认；任务已持久化标记为 cancelling/remove-requested，由后台只读队列对账，不会重复提交或清空队列。请稍后用 atelier_queue 查看。' };
      }
    }
    if (!shouldInterrupt) throw new AtelierError('QUEUE_NOT_FOUND', '任务当前既不在运行队列也没有确认取消，未发送中断。');
    await this.tasks.update((s) => {
      const t = s.tasks.find((x: any) => x.taskId === taskId);
      if (t && ACTIVE.has(t.status)) { t.status = 'cancelling'; t.cancelStage = 'interrupt-requested'; t.cancelRequestedAt ||= now; t.cancelRequestedBy ||= 'user'; t.updatedAt = now; t.wakeState = 'handled'; t.wakeHandledAt ||= now; }
    });
    try { await client.interrupt(rec.promptId, signal || this.ctx?.signal); }
    catch (error: any) {
      await restore();
      throw new AtelierError('CANCEL_FAILED', `已确认任务正在运行，但中断请求失败：${clipText(error?.message || error, 200)}。任务状态已恢复，可稍后重试。`);
    }
    rec = await this.taskRecord(taskId);
    return { ...(await this.taskSummary(rec)), outcome: 'interrupt-requested', note: '已向 ComfyUI 发送针对该任务的中断请求，后台会继续核对历史并落为 cancelled 或实际已完成状态；若后端较旧忽略 prompt_id，极短暂竞态下可能影响当时正在运行的任务，因此只允许用户明确要求时取消自己的任务。' };
  }

  async getTask(taskId: any, { waitSeconds = 0, signal, session }: any = {}) {
    if (typeof taskId !== 'string') throw new AtelierError('TASK_NOT_FOUND', '任务 ID 无效。');
    const rec = await this.taskRecord(taskId);
    if (!rec) throw new AtelierError('TASK_NOT_FOUND', '找不到这个任务。');
    const cfg = await this.config();
    const parsed = coerceWaitSeconds(waitSeconds);
    if (parsed === null) throw new AtelierError('INVALID_INPUT', `wait_seconds 必须是非负有限数字；本机配置上限为 ${cfg.timeouts.maxWaitSeconds} 秒。`);
    return this.waitForTask(taskId, { waitSeconds: Math.min(cfg.timeouts.maxWaitSeconds, Math.floor(parsed)), signal: signal || this.ctx?.signal, session });
  }

  private async waitForTask(taskId: string, { waitSeconds = 0, signal, session }: any = {}) {
    this.activeTaskWaiters.set(taskId, (this.activeTaskWaiters.get(taskId) || 0) + 1);
    try {
      const deadline = Date.now() + waitSeconds * 1000;
      let rec = await this.taskRecord(taskId);
      if (!rec) throw new AtelierError('TASK_NOT_FOUND', '找不到这个任务。');
      // wait_seconds=0 means return immediately: no /history probe and no status rewrite.
      while (ACTIVE.has(rec.status) && Date.now() < deadline) {
        if (signal?.aborted) break;
        rec = await this.refreshTask(taskId, signal);
        if (TERMINAL.has(rec.status)) break;
        if (Date.now() >= deadline) break;
        await looseSleep(Math.min(600, Math.max(150, (await this.config()).timeouts.pollMs), Math.max(1, deadline - Date.now())), signal);
      }
      if (TERMINAL.has(rec.status)) {
        // The caller has directly observed the terminal receipt and can deliver it now.
        // A background wake that was queued in the meantime will see this and cancel itself.
        await this.acknowledgeTerminal(taskId);
        this.pm.touch(); await this.pm.persistUse();
      }
      if (rec.status === 'succeeded') await this.handAssetsToGallery(taskId, session, signal || this.ctx?.signal).catch(() => {});
      rec = await this.taskRecord(taskId);
      return this.taskSummary(rec);
    } finally {
      const left = (this.activeTaskWaiters.get(taskId) || 1) - 1;
      if (left > 0) this.activeTaskWaiters.set(taskId, left); else this.activeTaskWaiters.delete(taskId);
    }
  }

  async refreshTask(taskId: string, signal?: AbortSignal) {
    const current = await this.taskRecord(taskId);
    if (!current) throw new AtelierError('TASK_NOT_FOUND', '找不到这个任务。');
    if (TERMINAL.has(current.status)) return current;
    return this.refreshGuard(taskId, async () => {
      const rec = await this.taskRecord(taskId);
      if (!rec || TERMINAL.has(rec.status)) return rec;
      const cfg = await this.config();
      const client = this.clientFor(cfg);
      let entry: any;
      try { entry = await client.history(rec.promptId, signal); }
      catch (error: any) {
        if (signal?.aborted || this.ctx?.signal?.aborted) return rec;
        // A temporary poll failure does not turn a submitted generation into a failure.
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === taskId); if (t) { t.updatedAt = nowIso(); t.lastPollError = clipText(error?.message || '查询历史失败', 240); } });
        return this.taskRecord(taskId);
      }
      if (!entry) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === taskId); if (t && t.status === 'submitted') { t.status = 'running'; t.updatedAt = nowIso(); } });
        return this.taskRecord(taskId);
      }
      const statusStr = String(entry?.status?.status_str || '').toLowerCase();
      if (statusStr === 'error' || statusStr === 'failed') {
        const interrupted = (Array.isArray(entry?.status?.messages) ? entry.status.messages : []).some((m: any) => Array.isArray(m) && /execution_interrupted/.test(String(m[0])));
        if (rec.status === 'cancelling') return this.markCancelled(taskId, '任务已按用户请求取消，未完成全部生成。');
        if (interrupted) return this.markFailed(taskId, 'COMFY_INTERRUPTED', 'ComfyUI 报告任务被中断（可能来自其他客户端的手动中断）；本插件未自动重试。');
        return this.markFailed(taskId, 'COMFY_EXECUTION_FAILED', this.extractExecutionError(entry));
      }
      const outputs = entry.outputs && typeof entry.outputs === 'object' ? entry.outputs : {};
      const completed = entry?.status?.completed === true || statusStr === 'success' || Object.keys(outputs).length > 0;
      if (!completed) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === taskId); if (t) { if (t.status !== 'cancelling') t.status = 'running'; t.updatedAt = nowIso(); } });
        return this.taskRecord(taskId);
      }
      const maxBytes = cfg.generation.maxAssetMiB * 1024 * 1024;
      const assetIds: string[] = [];
      const failures: string[] = [];
      let downloadable = 0;
      for (const [nodeId, nodeOut] of Object.entries(outputs)) {
        if (signal?.aborted || this.ctx?.signal?.aborted) return this.taskRecord(taskId);
        if (!nodeOut || typeof nodeOut !== 'object') continue;
        for (const [outputKey, value] of Object.entries(nodeOut as any)) {
          if (!Array.isArray(value)) continue;
          for (const item of value) {
            if (!item || typeof item !== 'object' || typeof item.filename !== 'string' || !item.filename) continue;
            if (item.type !== undefined && item.type !== 'output') continue; // temp previews and input echoes are not generated assets
            downloadable++;
            try {
              const existing: any = await this.assets.findBySource(taskId, nodeId, outputKey, item.filename);
              if (existing) { if (!assetIds.includes(existing.id)) assetIds.push(existing.id); continue; }
              const res = await this.assets.reserve(taskId, item.filename);
              let downloaded: any;
              try { downloaded = await client.downloadToFile(item, res.abs, maxBytes, signal); }
              catch (e) { await fs.rm(res.abs, { force: true }).catch(() => {}); throw e; }
              const saved = await this.assets.register(res, {
                taskId, promptId: rec.promptId, workflowId: rec.workflowId, workflowName: rec.workflowName, workflowKind: rec.kind,
                fileName: item.filename, size: downloaded.bytes, nodeId, outputKey, subfolder: item.subfolder || '', comfyType: item.type || 'output',
                prompt: rec.prompt, negativePrompt: rec.negativePrompt, applied: rec.applied,
              }, downloaded.mime);
              if (!assetIds.includes(saved.id)) assetIds.push(saved.id);
            } catch (error: any) {
              failures.push(`${nodeId}.${outputKey}/${clipText(item.filename, 80)}：${clipText(error?.message || error, 200)}`);
            }
          }
        }
      }
      const now = nowIso();
      if (signal?.aborted || this.ctx?.signal?.aborted) return this.taskRecord(taskId);
      if (failures.length && !assetIds.length) return this.markFailed(taskId, 'ASSET_DOWNLOAD_FAILED', `ComfyUI 已生成完成，但输出文件没能保存到插件资产库：${failures.join('；')}`, { assetFailures: failures });
      await this.tasks.update((s) => {
        const t = s.tasks.find((x: any) => x.taskId === taskId); if (!t) return;
        t.status = 'succeeded'; t.updatedAt = now; t.completedAt = now; t.assetIds = assetIds; t.error = null;
        t.assetWarnings = failures;
        t.wakeState = 'pending'; t.wakeRequestedAt = now; t.wakeError = null;
        if (downloadable === 0) t.notes = 'ComfyUI 已完成，但历史输出里没有 type=output 的可下载文件；可能工作流输出到了自定义节点或只生成了临时预览。';
      });
      // Completion is a plugin use: idle countdown starts from the finished download, not the original submit time.
      this.pm.touch(); await this.pm.persistUse();
      return this.taskRecord(taskId);
    });
  }

  private extractExecutionError(entry: any) {
    const messages = Array.isArray(entry?.status?.messages) ? entry.status.messages : [];
    for (const msg of messages) {
      if (!Array.isArray(msg) || msg.length < 2) continue;
      if (/execution_error|execution_interrupted/.test(String(msg[0]))) {
        const d = msg[1] || {};
        const name = d.exception_type || d.node_type || '';
        const text = d.exception_message || d.message || '执行失败';
        return `ComfyUI 执行失败${name ? '（' + clipText(name, 80) + '）' : ''}：${clipText(text, 900)}`;
      }
    }
    return 'ComfyUI 报告工作流执行失败；没有返回更具体的错误说明。';
  }

  private async markFailed(taskId: string, code: string, message: string, extra: any = {}) {
    const now = nowIso();
    await this.tasks.update((s) => {
      const t = s.tasks.find((x: any) => x.taskId === taskId);
      if (t) {
        t.status = 'failed'; t.updatedAt = now; t.completedAt = now; t.error = { code, message: clipText(message, 1800), ...extra };
        t.wakeState = 'pending'; t.wakeRequestedAt = now; t.wakeError = null;
      }
    });
    this.pm.touch(); await this.pm.persistUse();
    return this.taskRecord(taskId);
  }

  private async markCancelled(taskId: string, message = '任务已按用户请求取消。') {
    const now = nowIso();
    await this.tasks.update((s) => {
      const t = s.tasks.find((x: any) => x.taskId === taskId);
      if (t) {
        t.status = 'cancelled'; t.updatedAt = now; t.completedAt = t.completedAt || now;
        t.error = { code: 'USER_CANCELLED', message: clipText(message, 500) };
        t.wakeState = 'handled'; t.wakeHandledAt = now; t.wakeError = null;
      }
    });
    this.pm.touch(); await this.pm.persistUse();
    return this.taskRecord(taskId);
  }

  /** A tool call from the original turn already returned the terminal result; cancel any pending background wake. */
  private async acknowledgeTerminal(taskId: string) {
    const now = nowIso();
    await this.tasks.update((s) => {
      const t = s.tasks.find((x: any) => x.taskId === taskId);
      if (t && TERMINAL.has(t.status) && ['armed', 'pending', 'queued', 'retry'].includes(t.wakeState)) {
        t.wakeState = 'handled';
        t.wakeHandledAt = now;
      }
    });
  }

  private completionWakeText(claim: any) {
    const header = `[Comfy 工坊内部完成事件，不是用户的新消息] taskId=${claim.taskId}，status=${claim.status}，assetCount=${claim.assetCount}。`;
    if (claim.status === 'failed') {
      return `${header}任务已经结束为失败，不要重新生成。只根据当前渠道可用的交付方式处理：若已有可用图片可按已读技能交付，否则用一句简短自然的话告诉用户这次没有画成；不要复述错误码、技术明细、提示词或回执字段。`;
    }
    return `${header}后台已发现任务完成并归档，原对话框可能已经结束，因此现在唤醒你完成交付。请先立即调用 atelier_assets（kind="image"）取得最新 galleryIds；若当前是 QQ 私聊，先用 qq_list_recipients 确认当前收件人，再用 qq_send_gallery 按已读技能发送这些图片，actionId 使用稳定值。这是插件唤醒，不要只把确认话写在不会自动回传 QQ 的最终回复里：图片成功后用 QQ 的文字发送工具（如 qq_send_message）给当前收件人发一句极短自然确认，例如“画好了，发给你啦。”不复述任何 ID、参数或回执。不要调用 atelier_generate 重画，不要改用其它工作流，不要用 gallery_list、gallery_view、gallery_manage、inspect_execution、vision_status 反复探测。只有交付工具明确返回失败时，才允许最多重试一次；再次失败就只简短告诉用户“画好了，但发送失败”及必要原因，然后结束，不要循环重试或假装已发送。`;
  }

  private async beginWake(claim: any) {
    const sessions = this.ctx?.sessions;
    const text = this.completionWakeText(claim);
    const job = (async () => {
      try {
        const result = await sessions.enqueueTransient({
          sessionId: claim.sessionId,
          permission: 'full',
          key: `comfy-done-${claim.taskId}`,
          priority: 20,
          origin: { platform: APP_ID, action: '生成完成通知' },
          text,
          beforeRun: async () => {
            const before = await this.taskRecord(claim.taskId);
            if (!before || before.wakeState !== 'queued') return false;
            await this.tasks.update((s) => {
              const t = s.tasks.find((x: any) => x.taskId === claim.taskId);
              if (t && t.wakeState === 'queued') { t.wakeState = 'running'; t.wakeStartedAt = nowIso(); }
            });
            return (await this.taskRecord(claim.taskId))?.wakeState === 'running';
          },
        });
        await this.finishWakeAttempt(claim.taskId, true);
        this.logger?.info?.('Comfy 工坊完成唤醒已结束', { taskId: claim.taskId, status: claim.status, attempt: claim.attempts });
        return result;
      } catch (error: any) {
        const message = clipText(error?.message || error, 180);
        await this.finishWakeAttempt(claim.taskId, false, message);
        this.logger?.warn?.('Comfy 工坊完成唤醒失败', { taskId: claim.taskId, attempt: claim.attempts, error: message });
      }
    })();
    this.wakeJobs.set(claim.taskId, job);
    void job.finally(() => { if (this.wakeJobs.get(claim.taskId) === job) this.wakeJobs.delete(claim.taskId); }).catch(() => {});
  }

  private async finishWakeAttempt(taskId: string, ok: boolean, error = '') {
    const now = nowIso();
    await this.tasks.update((s) => {
      const t = s.tasks.find((x: any) => x.taskId === taskId);
      if (!t) return;
      if (ok) {
        if (['running', 'queued'].includes(t.wakeState)) { t.wakeState = 'delivered'; t.wakeFinishedAt = now; t.wakeError = null; }
      } else {
        if (!['queued', 'running'].includes(t.wakeState)) return;
        const attempts = Number.isInteger(t.wakeAttempts) ? t.wakeAttempts : 0;
        t.wakeState = attempts < 2 ? 'retry' : 'failed';
        t.wakeError = clipText(error || 'wake failed', 180);
        if (t.wakeState === 'failed') t.wakeFinishedAt = now;
      }
    });
  }

  /**
   * Background completion -> original-session Agent turn. This never generates images or
   * calls QQ itself: it only enqueues a bounded internal instruction in the owning session.
   */
  private async notifyCompletedTasks() {
    if (this.ctx?.signal?.aborted) return;
    const snapshot = await this.tasks.read();
    for (const item of snapshot.tasks || []) {
      if (!WAKE_STATUSES.has(item.status) || !['pending', 'retry'].includes(item.wakeState)) continue;
      if (this.activeTaskWaiters.has(item.taskId) || this.wakeJobs.has(item.taskId)) continue;
      const cfg = await this.config();
      if (!cfg.automation.wakeOnComplete) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === item.taskId); if (t && ['pending', 'retry'].includes(t.wakeState)) { t.wakeState = 'disabled'; t.wakeFinishedAt = nowIso(); } });
        continue;
      }
      const claim = await this.tasks.update((s) => {
        const t = s.tasks.find((x: any) => x.taskId === item.taskId);
        if (!t || !WAKE_STATUSES.has(t.status) || !['pending', 'retry'].includes(t.wakeState)) return null;
        if (this.activeTaskWaiters.has(t.taskId)) return null;
        const attempts = Number.isInteger(t.wakeAttempts) ? t.wakeAttempts : 0;
        if (attempts >= 2) { t.wakeState = 'failed'; t.wakeError = 'maximum wake attempts reached'; t.wakeFinishedAt = nowIso(); return null; }
        if (typeof t.sessionId !== 'string' || !t.sessionId.trim() || t.sessionId.length > 240) {
          t.wakeState = 'no-session'; t.wakeFinishedAt = nowIso(); return null;
        }
        if (typeof this.ctx?.sessions?.enqueueTransient !== 'function') {
          t.wakeState = 'unavailable'; t.wakeError = 'sessions.enqueueTransient unavailable'; t.wakeFinishedAt = nowIso(); return null;
        }
        t.wakeAttempts = attempts + 1; t.wakeState = 'queued'; t.wakeQueuedAt = nowIso(); t.wakeFinishedAt = null; t.wakeError = null;
        return { taskId: t.taskId, sessionId: t.sessionId.trim(), status: t.status, assetCount: Array.isArray(t.assetIds) ? t.assetIds.length : 0, attempts: t.wakeAttempts };
      });
      if (!claim) continue;
      this.logger?.info?.('Comfy 工坊安排完成唤醒', { taskId: claim.taskId, status: claim.status, attempt: claim.attempts });
      this.beginWake(claim);
    }
  }

  /** Full local/debug view. Never return this object directly from a model-facing tool. */
  async taskDetails(rec: any) {
    const assets: any[] = [];
    for (const id of rec.assetIds || []) { const a = await this.assets.get(id); if (a) assets.push(publicAsset(a)); }
    const active = ACTIVE.has(rec.status);
    const galleryItems = Array.isArray(rec.galleryItems) ? rec.galleryItems.filter((x: any) => x.galleryId).map((x: any) => ({ assetId: x.assetId, galleryId: x.galleryId })) : [];
    const galleryIds = galleryItems.map((x: any) => x.galleryId);
    const galleryNote = rec.galleryNote || '';
    const sendHint = galleryIds.length
      ? `图片已由 Comfy 工坊自动收藏进 WhaleLife 图库。要发到 QQ 私聊，直接用 qq_send_gallery：先 qq_list_recipients 确认收件人，parts 放 ${JSON.stringify(galleryIds.map((id: string) => ({ type: 'image', id })))}，agent 自己起一个稳定的 actionId。探测会话这一轮不要再调用 gallery_list、gallery_view、gallery_collect、inspect_execution 等会污染临时上下文的工具；直接发送一次，别描述画面细节。`
      : '';
    return {
      ok: rec.status !== 'failed', taskId: rec.taskId, status: rec.status, pending: active,
      promptId: rec.promptId, workflowId: rec.workflowId, workflowName: rec.workflowName, kind: rec.kind,
      createdAt: rec.createdAt, updatedAt: rec.updatedAt, completedAt: rec.completedAt || null,
      applied: rec.applied || {}, warnings: rec.warnings || [], assets, assetIds: rec.assetIds || [],
      galleryIds, galleryItems, ...(galleryNote ? { galleryNote } : {}), ...(sendHint ? { sendHint } : {}),
      error: rec.error || null, assetWarnings: rec.assetWarnings || [], ...(rec.notes ? { notes: rec.notes } : {}),
      ...(active ? { hint: '任务已提交并继续在 ComfyUI 后台运行/下载；不要重复提交。稍后调用 atelier_task_status(taskId) 查询。' } : {}),
    };
  }

  /**
   * The only task shape returned to the Agent. Technical provenance stays in the local
   * task/asset indexes and the browser API; the model receives just enough to act and a
   * strict rule not to read the receipt aloud to the user after the image is delivered.
   */
  async taskSummary(rec: any) {
    const assetCount = Array.isArray(rec.assetIds) ? rec.assetIds.length : 0;
    const vramNotice = (Array.isArray(rec.warnings) ? rec.warnings : []).find((w: any) => typeof w === 'string' && w.startsWith('显存守卫：'));
    const base = { ok: rec.status !== 'failed' && rec.status !== 'cancelled', taskId: rec.taskId, status: rec.status, pending: ACTIVE.has(rec.status), assetCount, ...(vramNotice ? { vramNotice } : {}) };
    if (rec.status === 'failed') {
      return {
        ...base, error: rec.error || null,
        userReplyRule: '错误码、错误正文、工具名和其它字段仅供内部处理，禁止原样或扩写发给用户。失败时只用一句简短自然的话说明没有画成，不复述技术明细、提示词、参数、种子、文件名或堆栈。',
      };
    }
    if (ACTIVE.has(rec.status)) {
      return {
        ...base,
        ...(rec.queueAtSubmit?.known ? { queueAtSubmit: { known: true, running: rec.queueAtSubmit.running, pending: rec.queueAtSubmit.pending, ahead: rec.queueAtSubmit.ahead } } : {}),
        hint: rec.status === 'cancelling' ? '已经收到用户的取消请求，正在等待 ComfyUI 结束任务；不要重复调用 atelier_cancel，也不要重新生成。稍后用 atelier_task_status 查询最终状态。' : '任务仍在后台运行；不要重复提交，也不要用 atelier_assets 的旧列表代替任务状态。只要本轮还能继续，就再次调用 atelier_task_status(taskId) 等待，直到 succeeded、failed 或被用户取消；若当前会话提供 autonomy_finish，不要提前结束仍在进行的这轮。若本轮必须结束，只要开启完成后唤醒且存在真实原会话，插件会在成功或失败后主动唤醒你交付，不需要猜完成时间或重复生图。',
      };
    }
    if (rec.status === 'cancelled') {
      return { ...base, error: rec.error || { code: 'USER_CANCELLED', message: '任务已取消。' }, userReplyRule: '只简短自然确认已按用户要求取消，不复述任务号、报错、参数或任何回执字段；不要声称已生成完整成品。' };
    }
    const galleryIds = Array.isArray(rec.galleryItems) ? rec.galleryItems.filter((x: any) => x.galleryId).map((x: any) => x.galleryId) : [];
    const galleryNote = rec.galleryNote || '';
    const sendHint = galleryIds.length
      ? `图片已收藏进 WhaleLife 图库，可直接调用 qq_send_gallery 发给当前 QQ 用户：先 qq_list_recipients，再在 parts 放 ${JSON.stringify(galleryIds.map((id: string) => ({ type: 'image', id })))}，actionId 由你起一个稳定值。不要重新生成，不要调用 gallery_list、gallery_view、gallery_collect、inspect_execution 等额外工具，只发送一次。发送成功后停止调用工具，只给用户一句极短确认（例如“画好了，发你了。”）；本条提示、图片 ID、图库、任务号、提示词和任何回执字段都不能转述给用户，也不要描述画面。若发送工具明确失败，只用一句简短的话告诉用户这次没发出去。`
      : '';
    let userReplyRule = galleryIds.length
      ? '图片已准备好后，给用户的最终文字只能是极短确认，例如“画好了，发你了。”。禁止复述任何工具回执或字段，禁止附带画面描述、提示词、负向提示词、种子、尺寸、比例、采样器、步数、CFG、模型、LoRA、工作流名、文件名、耗时、任务号、图库 ID 或 JSON。不要逐项汇报参数。'
      : '工具字段仅供内部处理，禁止向用户转述。若图片未能交付，只用一句简短自然的话说明这次没发出去，不复述回执原文、参数、种子、文件名、耗时或任何字段。';
    if (vramNotice) userReplyRule += ' 若内部字段含 vramNotice，可在确认后补一句极短白话“当时可用显存偏低，已继续生成”，只告知风险和已生成，不复述设备名、数字或技术细节。';
    return {
      ...base, galleryIds, ...(sendHint ? { sendHint, userReplyRule } : {}),
      ...(galleryNote ? { galleryNote, userReplyRule } : {}),
      ...(!sendHint && !galleryNote ? { userReplyRule } : {}),
    };
  }

  async backgroundTick() {
    if (this.ctx?.signal?.aborted) return;
    const s = await this.tasks.read();
    for (const t of s.tasks || []) {
      if (!ACTIVE.has(t.status)) continue;
      try { await this.refreshTask(t.taskId, this.ctx?.signal); } catch (e: any) { this.logger?.warn?.('后台刷新 ComfyUI 任务失败', { taskId: t.taskId, error: clipText(e?.message || e, 180) }); }
    }
    await this.reconcileCancelling();
    await this.notifyCompletedTasks();
    await this.maybeAutoCleanup();
    await this.pm.checkIdle({ activeJobs: await this.activeCount() });
  }

  /**
   * Read-only queue reconciliation for persisted cancellation intents. Network failures and
   * unknown shapes never invent terminal states; a task is cancelled as unreported only after
   * a valid queue snapshot omits it following a short grace period.
   */
  private async reconcileCancelling() {
    const state: any = await this.tasks.read();
    const pending = (Array.isArray(state.tasks) ? state.tasks : []).filter((t: any) => t.status === 'cancelling');
    if (!pending.length) return;
    const cfg = await this.config();
    const client = this.clientFor(cfg);
    const q: any = await client.queueActivity(this.ctx?.signal);
    if (!q.known) return;
    const runningIds: string[] = Array.isArray(q.runningIds) ? q.runningIds : [];
    const pendingIds: string[] = Array.isArray(q.pendingIds) ? q.pendingIds : [];
    const now = Date.now();
    for (const item of pending) {
      const age = now - Date.parse(item.cancelRequestedAt || item.updatedAt || '');
      const inRunning = runningIds.includes(item.promptId), inPending = pendingIds.includes(item.promptId);
      try {
        if (inPending && Number(item.cancelRemoveAttempts || 0) < 2) {
          const attempts = Number(item.cancelRemoveAttempts || 0) + 1;
          await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === item.taskId); if (t && t.status === 'cancelling') { t.cancelStage = 'remove-requested'; t.cancelRemoveAttempts = attempts; t.cancelLastCheckAt = nowIso(); delete t.cancelLastError; } });
          await client.removePending(item.promptId, this.ctx?.signal);
        } else if (inRunning && item.cancelStage !== 'interrupt-requested' && Number(item.cancelInterruptAttempts || 0) < 1) {
          // The task moved from pending to running before removal landed. Ownership was just
          // reconfirmed above, so send the same targeted interrupt the foreground path uses.
          await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === item.taskId); if (t && t.status === 'cancelling') { t.cancelStage = 'interrupt-requested'; t.cancelInterruptAttempts = 1; t.cancelLastCheckAt = nowIso(); delete t.cancelLastError; } });
          await client.interrupt(item.promptId, this.ctx?.signal);
        } else if (!inPending && !inRunning && Number.isFinite(age) && age >= 1500) {
          await this.markCancelled(item.taskId, '取消后台对账确认：ComfyUI 当前队列已不再报告该任务，历史也无成功输出；按已接受取消处理。');
        } else {
          await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === item.taskId); if (t && t.status === 'cancelling') t.cancelLastCheckAt = nowIso(); });
        }
      } catch (error: any) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === item.taskId); if (t && t.status === 'cancelling') { t.cancelLastError = clipText(error?.message || error, 160); t.cancelLastCheckAt = nowIso(); } }).catch(() => {});
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Manual runtime control and assets
  // ---------------------------------------------------------------------------
  async silentPreflight() {
    return inspectSilentStartup(await this.getRawConfig());
  }
  async startManual() {
    const started = await this.pm.ensureOnline({ forceStart: true, signal: this.ctx?.signal });
    this.pm.touch(); await this.pm.persistUse();
    return this.runtimeStatus();
  }
  async stopManual() {
    if (await this.activeCount() > 0) throw new AtelierError('ACTIVE_TASKS', '还有正在生成的任务；为避免破坏出图/出视频，完成后再停止。');
    const cfg = await this.config();
    const result = await this.pm.stop({ reason: 'manual', allowAdopted: cfg.automation.shutdownAdopted });
    if (!result.stopped) throw new AtelierError('NOT_STOPPED', result.reason === 'not-owned' ? '当前实例不是由本插件启动的；只有开启“关闭非本插件启动的本地实例”或由插件启动后才能自动停止。' : '没有找到可安全停止的 ComfyUI 进程。');
    return { result, status: await this.runtimeStatus() };
  }

  /** Read-only task/asset statistics. Console callers may include the local prompt ledger; model tools never do. */
  async statistics(args: any = {}, { forModel = false }: any = {}) {
    const state: any = await this.tasks.read();
    const all: any[] = Array.isArray(state.tasks) ? state.tasks : [];
    const counts: Record<string, number> = { succeeded: 0, failed: 0, cancelled: 0, active: 0 };
    let durationTotal = 0, durationCount = 0;
    const workflows = new Map<string, any>();
    const globalSeeds = new Map<string, { seed: number; count: number }>();
    for (const t of all) {
      if (ACTIVE.has(t.status)) counts.active++;
      else if (t.status === 'succeeded' || t.status === 'failed' || t.status === 'cancelled') counts[t.status]++;
      const key = String(t.workflowId || 'unknown');
      if (!workflows.has(key)) workflows.set(key, { workflowId: key, workflowName: t.workflowName || '未知工作流', total: 0, succeeded: 0, failed: 0, cancelled: 0, active: 0, durationTotal: 0, durationCount: 0, seedCounts: new Map<string, { seed: number; count: number }>() });
      const w = workflows.get(key)!;
      w.total++;
      if (ACTIVE.has(t.status)) w.active++; else if (['succeeded', 'failed', 'cancelled'].includes(t.status)) w[t.status]++;
      const start = Date.parse(t.createdAt || ''); const end = Date.parse(t.completedAt || '');
      const durationMs = TERMINAL.has(t.status) && Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
      if (durationMs !== null) { w.durationTotal += durationMs; w.durationCount++; durationTotal += durationMs; durationCount++; }
      const seed = t.applied?.seed;
      if (t.status === 'succeeded' && typeof seed === 'number' && Number.isSafeInteger(seed) && seed >= 0) {
        const s = String(seed);
        if (!globalSeeds.has(s)) globalSeeds.set(s, { seed, count: 0 }); globalSeeds.get(s)!.count++;
        if (!w.seedCounts.has(s)) w.seedCounts.set(s, { seed, count: 0 }); w.seedCounts.get(s)!.count++;
      }
    }
    const attempts = counts.succeeded + counts.failed;
    const rate = (ok: number, bad: number) => ok + bad > 0 ? Math.round(ok / (ok + bad) * 1000) / 10 : null;
    const top = (map: Map<string, { seed: number; count: number }>, n: number) => [...map.values()].sort((a, b) => b.count - a.count || a.seed - b.seed).slice(0, n);
    const byWorkflow = [...workflows.values()].map((w) => ({
      workflowId: w.workflowId, workflowName: w.workflowName, total: w.total, succeeded: w.succeeded, failed: w.failed, cancelled: w.cancelled, active: w.active,
      successRate: rate(w.succeeded, w.failed), averageDurationMs: w.durationCount ? Math.round(w.durationTotal / w.durationCount) : null, topSeeds: top(w.seedCounts, 5),
    })).sort((a, b) => b.total - a.total);
    const summary: any = {
      ok: true, totalTasks: all.length, counts, successRate: rate(counts.succeeded, counts.failed),
      averageDurationMs: durationCount ? Math.round(durationTotal / durationCount) : null,
      durationDefinition: '从提交到完成/失败/取消落账的墙钟时间（含排队与下载），不是 ComfyUI 纯采样耗时。',
      byWorkflow, topSeeds: top(globalSeeds, 10),
    };
    const includeLedger = args.include_ledger === true || !forModel;
    if (includeLedger) {
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase().slice(0, 100) : '';
      const wantedWorkflow = typeof args.workflow_id === 'string' ? args.workflow_id : '';
      const lim = Math.max(1, Math.min(100, Number.isInteger(args.limit) ? args.limit : 20));
      const recent = [...all].filter((t) => {
        if (wantedWorkflow && t.workflowId !== wantedWorkflow) return false;
        if (!query) return true;
        return [t.taskId, t.workflowName, t.prompt, t.negativePrompt].some((v) => typeof v === 'string' && v.toLowerCase().includes(query));
      }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, lim).map((t) => {
        const start = Date.parse(t.createdAt || ''); const end = Date.parse(t.completedAt || '');
        const item: any = { taskId: t.taskId, workflowId: t.workflowId, workflowName: t.workflowName, status: t.status, createdAt: t.createdAt, completedAt: t.completedAt || null, durationMs: TERMINAL.has(t.status) && Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null, assetCount: Array.isArray(t.assetIds) ? t.assetIds.length : 0 };
        if (!forModel) { item.prompt = t.prompt || ''; item.negativePrompt = t.negativePrompt || ''; item.applied = t.applied || {}; if (t.requested) item.requested = t.requested; if (t.error?.code) item.errorCode = t.error.code; }
        return item;
      });
      summary.ledger = { query: query || null, workflowId: wantedWorkflow || null, matched: recent.length, items: recent, note: forModel ? '模型回执不包含提示词、负向提示词或详细参数；完整账本只在本地控制台查询。' : '本地提示词与参数账本来自尚在活动索引中的任务；已清理/归档的记录不在此列表。' };
    }
    return summary;
  }

  private cleanupPlan(cfg: any, now = Date.now()) {
    return Promise.all([this.tasks.read(), this.assets.state.read()]).then(([ts, as]) => {
      const allTasks: any[] = Array.isArray(ts.tasks) ? ts.tasks : [];
      const allAssets: any[] = Array.isArray(as.assets) ? as.assets : [];
      const eligible = allTasks.filter((t) => ['succeeded', 'failed', 'cancelled'].includes(t.status) && !['armed', 'pending', 'queued', 'running', 'retry'].includes(t.wakeState))
        .sort((a, b) => String(b.completedAt || b.updatedAt || b.createdAt || '').localeCompare(String(a.completedAt || a.updatedAt || a.createdAt || '')));
      const cutoff = now - cfg.storage.retentionDays * 86400000;
      const removable = eligible.slice(cfg.storage.keepLatest).filter((t) => {
        const at = Date.parse(t.completedAt || t.updatedAt || t.createdAt || '');
        return Number.isFinite(at) && at < cutoff;
      });
      const ids = new Set(removable.map((t) => t.taskId));
      const assets = allAssets.filter((a) => ids.has(a.taskId));
      const totalBytes = assets.reduce((sum, a) => sum + (Number.isFinite(a.size) ? a.size : 0), 0);
      return { removable, assets, removedTaskIds: ids, totalBytes, terminalCount: eligible.length, cutoffIso: new Date(cutoff).toISOString(), cfg };
    });
  }

  /** Read-only integrity report. Never repairs or deletes anything. */
  private async storageAudit() {
    const [tasksState, assetsState, disk] = await Promise.all([this.tasks.read(), this.assets.state.read(), (async () => {
      const out: string[] = [];
      const walk = async (dir: string, rel = '', seen = { n: 0 }) => {
        let entries: any[] = [];
        try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (seen.n >= 10000) return;
          const childRel = rel ? `${rel}/${entry.name}` : entry.name;
          const abs = path.join(dir, entry.name);
          if (entry.isDirectory()) await walk(abs, childRel, seen);
          else if (entry.isFile()) { seen.n++; out.push(childRel); }
        }
      };
      await walk(path.join(this.root, 'assets'));
      return out;
    })()]);
    const taskIds = new Set((Array.isArray(tasksState.tasks) ? tasksState.tasks : []).map((t: any) => t.taskId));
    const assets = Array.isArray(assetsState.assets) ? assetsState.assets : [];
    const indexedFiles = new Set<string>();
    let orphanAssetRecords = 0, orphanIndexBytes = 0, missingAssetFiles = 0, missingIndexBytes = 0;
    for (const asset of assets.slice(0, 10000)) {
      if (typeof asset.storedFile === 'string') indexedFiles.add(asset.storedFile.replace(/\\/g, '/'));
      const bytes = Number.isFinite(asset.size) ? asset.size : 0;
      if (!taskIds.has(asset.taskId)) { orphanAssetRecords++; orphanIndexBytes += bytes; continue; }
      try {
        if (typeof asset.storedFile !== 'string' || !asset.storedFile) throw new Error('missing path');
        const stat = await fs.stat(safeJoin(path.join(this.root, 'assets'), asset.storedFile));
        if (!stat.isFile()) throw new Error('not file');
      } catch { missingAssetFiles++; missingIndexBytes += bytes; }
    }
    const orphanDiskFiles = disk.filter((rel) => !indexedFiles.has(rel)).length;
    return {
      orphanAssetRecords, orphanIndexBytes, missingAssetFiles, missingIndexBytes, orphanDiskFiles,
      auditedAssets: Math.min(assets.length, 10000), auditedDiskFiles: disk.length,
      truncated: assets.length > 10000 || disk.length >= 10000,
      note: '只读核对活动索引与 data/assets 文件；统计不等于自动修复。发现项通常来自异常中断、手工移动/删除文件或旧版本残留。',
    };
  }

  async cleanupPreview() {
    const cfg = await this.config();
    const plan = await this.cleanupPlan(cfg);
    const audit = await this.storageAudit();
    const state: any = await this.maintenance.read();
    return {
      ok: true, mode: cfg.storage.cleanupMode, action: cfg.storage.cleanupAction, retentionDays: cfg.storage.retentionDays, keepLatest: cfg.storage.keepLatest,
      cutoffAt: plan.cutoffIso, terminalTasks: plan.terminalCount, eligibleTasks: plan.removable.length, eligibleAssets: plan.assets.length, eligibleBytes: plan.totalBytes,
      lastCleanupAt: state.lastCleanupAt || null, lastAutoCleanupAt: state.lastAutoCleanupAt || null, lastResult: state.lastResult || null,
      audit,
      explanation: cfg.storage.cleanupAction === 'archive' ? '归档会先把记录清单和媒体文件复制到 data/archive 下再清理活动索引；可从归档手动恢复，不自动删除归档。' : '彻底删除只保留一份小型 JSON 审计清单在 data/archive，不保留媒体文件，无法从归档恢复媒体。',
    };
  }

  /** Manual button or scheduled auto policy. Always conservative: active/unconfirmed-wake tasks are never eligible. */
  async runCleanup(reason = 'manual') {
    if (this.cleanupRunning) throw new AtelierError('CLEANUP_BUSY', '已有一次归档清理正在进行，请稍后再试。');
    this.cleanupRunning = true;
    try {
      const cfg = await this.config();
      const plan = await this.cleanupPlan(cfg);
      const now = nowIso();
      if (!plan.removable.length && !plan.assets.length) {
        const result = { ok: true, reason, archiveId: null, action: cfg.storage.cleanupAction, removedTasks: 0, removedAssets: 0, archivedBytes: 0, removedActiveBytes: 0, message: '没有同时满足保留天数和最近任务数之外的已结束任务，无需清理。' };
        await this.maintenance.update((s: any) => { s.lastCleanupAt = now; if (reason === 'auto') s.lastAutoCleanupAt = now; s.lastResult = result; });
        return result;
      }
      const archiveId = newId('archive', 6);
      const archiveDir = path.join(this.root, 'archive', archiveId);
      await ensureDir(archiveDir);
      let archivedBytes = 0;
      const assetEntries: any[] = [];
      try {
        for (const asset of plan.assets) {
          let fileArchived = false, bytes = Number.isFinite(asset.size) ? asset.size : 0;
          if (cfg.storage.cleanupAction === 'archive' && typeof asset.storedFile === 'string' && asset.storedFile) {
            const src = safeJoin(path.join(this.root, 'assets'), asset.storedFile);
            const dst = safeJoin(path.join(archiveDir, 'assets'), asset.storedFile);
            try {
              const stat = await fs.stat(src); bytes = stat.size;
              await ensureDir(path.dirname(dst));
              await fs.copyFile(src, dst); fileArchived = true; archivedBytes += stat.size;
            } catch (error: any) {
              if (error?.code !== 'ENOENT') throw error; // missing original is recorded; other failures abort before any index mutation
            }
          }
          assetEntries.push({ ...structuredClone(asset), fileArchived, archivedBytes: fileArchived ? bytes : 0 });
        }
        const manifest = { schemaVersion: 1, archiveId, createdAt: now, reason, action: cfg.storage.cleanupAction, policy: { retentionDays: cfg.storage.retentionDays, keepLatest: cfg.storage.keepLatest }, tasks: structuredClone(plan.removable), assets: assetEntries };
        await writeJsonAtomic(path.join(archiveDir, 'manifest.json'), manifest);
      } catch (error) { await fs.rm(archiveDir, { recursive: true, force: true }).catch(() => {}); throw error; }
      // Remove from active indexes first; only then delete originals. A crash can at worst leave an
      // unreferenced original file, never an index entry whose recoverable payload was already lost.
      await this.tasks.update((s: any) => { if (Array.isArray(s.tasks)) s.tasks = s.tasks.filter((t: any) => !plan.removedTaskIds.has(t.taskId)); });
      await this.assets.state.update((s: any) => { if (Array.isArray(s.assets)) s.assets = s.assets.filter((a: any) => !plan.removedTaskIds.has(a.taskId)); });
      const removedActiveBytes = plan.totalBytes;
      for (const asset of plan.assets) {
        if (typeof asset.storedFile !== 'string' || !asset.storedFile) continue;
        try {
          const src = safeJoin(path.join(this.root, 'assets'), asset.storedFile);
          await fs.rm(src, { force: true });
          try { await fs.rmdir(path.dirname(src)); } catch { /* other files remain or already removed */ }
        } catch { /* index already cleaned; an unreferenced file is safer than failing after commit */ }
      }
      const result = { ok: true, reason, archiveId, action: cfg.storage.cleanupAction, removedTasks: plan.removable.length, removedAssets: plan.assets.length, archivedBytes, removedActiveBytes, manifestPath: path.posix.join('archive', archiveId, 'manifest.json'), message: cfg.storage.cleanupAction === 'archive' ? '已归档清单和媒体文件，并清理活动索引；归档保存在插件 data/archive 下，需要释放归档占用时请人工删除。' : '已彻底删除所选本地媒体文件与活动索引，仅保留小型 JSON 审计清单。' };
      await this.maintenance.update((s: any) => { s.lastCleanupAt = now; if (reason === 'auto') s.lastAutoCleanupAt = now; s.lastResult = result; });
      this.logger?.info?.('Comfy 工坊归档清理完成', { reason, action: cfg.storage.cleanupAction, removedTasks: result.removedTasks, removedAssets: result.removedAssets });
      return result;
    } finally { this.cleanupRunning = false; }
  }

  private async maybeAutoCleanup() {
    const cfg = await this.config();
    if (cfg.storage.cleanupMode !== 'auto' || this.cleanupRunning) return;
    const state: any = await this.maintenance.read();
    const now = Date.now();
    if (!state.lastAutoCleanupAt) { await this.maintenance.update((s: any) => { if (!s.lastAutoCleanupAt) s.lastAutoCleanupAt = nowIso(); }); return; }
    if (now - Date.parse(state.lastAutoCleanupAt) < 86400000) return;
    // Never run archive/delete inside the polling critical path. Defer while work exists, then
    // launch it as independent maintenance so wake-ups, polling and idle shutdown stay responsive.
    if (await this.activeCount() > 0) return;
    const backend: any = await this.clientFor(cfg).queueActivity(this.ctx?.signal).catch(() => ({ known: false, active: null }));
    if (backend.known && backend.active) return;
    if (this.cleanupRunning) return;
    void this.runCleanup('auto').catch((error: any) => { this.logger?.warn?.('Comfy 工坊自动清理失败', { error: clipText(error?.message || error, 180) }); });
  }

  async listAssets(args: any = {}, session?: any) {
    // One index snapshot serves both gallery handoff and rendering. When handoff updates a task,
    // merge its returned galleryItems into this snapshot instead of re-reading stale or duplicate data.
    const tasks = await this.background();
    if (session && typeof session.id === 'string') {
      const seen = new Set<string>();
      for (const asset of tasks.tasks || []) {
        if (asset.status !== 'succeeded' || seen.has(asset.taskId)) continue;
        seen.add(asset.taskId);
        if (asset.sessionId === session.id && ['pending', 'queued', 'retry'].includes(asset.wakeState)) await this.acknowledgeTerminal(asset.taskId);
        const updated = await this.handAssetsToGallery(asset.taskId, session, this.ctx?.signal).catch(() => null);
        if (updated && Array.isArray(updated.galleryItems)) {
          asset.galleryItems = structuredClone(updated.galleryItems);
          if (typeof updated.galleryNote === 'string') asset.galleryNote = updated.galleryNote;
        }
      }
    }
    const result = await this.assets.list({ kind: args.kind, workflowId: args.workflow_id, limit: args.limit, offset: args.offset });
    const byAsset = new Map<string, any>();
    for (const t of tasks.tasks || []) for (const g of t.galleryItems || []) if (g.galleryId) byAsset.set(g.assetId, g.galleryId);
    const items = result.items.map((a: any) => ({ ...a, ...(byAsset.has(a.id) ? { galleryId: byAsset.get(a.id) } : {}) }));
    const galleryIds = [...new Set(items.map((a: any) => a.galleryId).filter(Boolean))];
    return { ok: true, ...result, items, ...(galleryIds.length ? { galleryIds, sendHint: `这些图片已收藏到 WhaleLife 图库，可直接用 qq_send_gallery 发到当前 QQ 私聊；先 qq_list_recipients，再 parts 放 image id；本轮不要再调用读取/诊断工具。` } : {}) };
  }
  /** Model-facing asset browser: order, time, kind and a gallery handle only; never prompts/seed/paths. */
  async listAssetsForModel(args: any = {}, session?: any) {
    const full = await this.listAssets(args, session);
    const galleryIds = Array.isArray(full.galleryIds) ? full.galleryIds : [];
    const items = full.items.map((a: any) => ({
      kind: a.kind, createdAt: a.createdAt, ...(a.galleryId ? { galleryId: a.galleryId } : {}),
    }));
    const sendHint = galleryIds.length
      ? `items 按最新在前排列。用户说“刚才那张/最新那张”且未要求多张时，默认只取第一张有 galleryId 的图片调用 qq_send_gallery；先 qq_list_recipients，actionId 自起稳定值。不要重画，不要调用 gallery_list/gallery_view/inspect_execution 等额外工具，不要描述画面。发送成功后只给用户一句极短确认（例如“发你了。”），禁止复述任何回执字段、ID、参数或报告。`
      : '';
    return {
      ok: true, total: full.total, items, ...(galleryIds.length ? { galleryIds, sendHint } : {}),
      userReplyRule: galleryIds.length
        ? '上述 item、galleryId、sendHint 均仅供内部调用，绝不能作为用户可见文字。发完图只留一句极短确认，不复述文件名、种子、尺寸、参数、耗时或其它技术明细。'
        : '列表字段仅供内部处理；只用一句简短自然的话告诉用户没有可发送的图库图片，不要复述文件路径、元数据、参数或回执字段。',
      ...(!galleryIds.length ? { galleryNote: '当前列表没有可发送的图库图片；可能图库未运行、收藏未成功，或输出是视频等非图片。只保存于 Comfy 工坊资产库。' } : {}),
    };
  }
  async background() {
    const s = await this.tasks.read();
    return { tasks: s.tasks || [] };
  }
}

export { errorInfo };
