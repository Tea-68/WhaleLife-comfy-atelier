import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomInt } from 'node:crypto';
import { ComfyClient, ComfyError } from './comfy-client.ts';
import { AssetStore, publicAsset } from './assets.ts';
import { WorkflowLibrary } from './library.ts';
import { ProcessManager, inspectSilentStartup } from './process-manager.ts';
import { mergeConfig, isLoopbackUrl, redactUrl, tailText, APP_ID } from './config.ts';
import {
  applyWorkflowOverrides, describeAnalysis, effectiveAdjustments, OverrideError,
  DEFAULT_ADJUSTMENTS, ADJUSTMENT_LABELS, CANONICAL_OVERRIDE_KEYS,
} from './workflow-analyzer.ts';
import { JsonState, ensureDir, newId, nowIso } from './storage.ts';

export class AtelierError extends Error {
  code: string;
  details: any;
  constructor(code: string, message: string, details: any = undefined) {
    super(message); this.name = 'AtelierError'; this.code = code; this.details = details;
  }
}

const ACTIVE = new Set(['submitted', 'running']);
const TERMINAL = new Set(['succeeded', 'failed']);
const DEFAULT_TASK = { schemaVersion: 1, tasks: [] as any[] };

function looseSleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); resolve(); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function errorInfo(error: any) {
  if (error instanceof AtelierError || error instanceof OverrideError || error instanceof ComfyError) {
    return { code: error.code || 'ERROR', message: tailText(error.message, 1800), ...(error.details ? { details: error.details } : {}) };
  }
  return { code: 'INTERNAL_ERROR', message: tailText(error?.message || String(error), 600) };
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
    this.pm = new ProcessManager({
      root, getConfig: async () => mergeConfig(await this.getRawConfig()), logger: this.logger,
      makeClient: (cfg: any) => this.clientFor(cfg),
      activeJobsProbe: async () => this.activeCount(),
    });
  }
  async initialize() {
    await ensureDir(this.root);
    await Promise.all([this.library.initialize(), this.assets.initialize(), this.pm.initialize()]);
    await this.tasks.read();
    // Existing terminal tasks predate completion wake-up: never replay old deliveries.
    // Active tasks from before an upgrade stay armed and will wake once when they finish.
    await this.tasks.update((s) => {
      if (!Array.isArray(s.tasks)) s.tasks = [];
      for (const t of s.tasks) {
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
    return new ComfyClient({ baseUrl: cfg.connection.baseUrl, apiKey: cfg.connection.apiKey, timeoutMs: cfg.timeouts.requestMs });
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
        promptEditable: Boolean(w.analysis.positivePrimary), negativeEditable: Boolean(w.analysis.negativePrimary),
        enabledParams: enabled, disabledParams: disabled,
        ...(args.verbose ? { analysisSummary: describeAnalysis(w.analysis), warnings: w.analysis.warnings } : {}),
      });
    }
    return { ok: true, total: result.length, workflows: result, hint: '用户的要求命中某个工作流后，先调用 atelier_read_workflow_skill(workflow=id) 读取技能与参数，再调用 atelier_generate。' };
  }

  async readWorkflowSkill(args: any) {
    const w = await this.library.get(args.workflow);
    if (!w) throw new AtelierError('WORKFLOW_NOT_FOUND', `找不到工作流 "${tailText(args.workflow, 80)}"。先用 atelier_catalog 查看。`);
    const cfg = await this.config();
    let skill: any;
    try { skill = await this.library.readSkill(w.id, args.file, cfg.skills.maxReadChars); }
    catch (e: any) {
      if (e?.code === 'SKILL_FILE_NOT_FOUND') throw new AtelierError('SKILL_FILE_NOT_FOUND', tailText(e.message, 1000));
      if (/技能文件|只能接收|路径/.test(String(e?.message))) throw new AtelierError('INVALID_SKILL_FILE', tailText(e.message, 500));
      throw e;
    }
    const analysis = w.analysis;
    const enabled = effectiveAdjustments(analysis, w.adjustments);
    const controls: any[] = [];
    for (const key of Object.keys(DEFAULT_ADJUSTMENTS)) {
      if (!analysis.available?.[key]) continue;
      const values = [...new Set((analysis.targets[key] || []).map((t: any) => `${typeof t.value === 'string' ? tailText(t.value, 90) : t.value}（#${t.nodeId}.${t.key}）`))];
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
    ].join('\n');
    return {
      ok: true, workflow: w.id, name: w.name, kind: w.kind, description: w.description || '', triggers: w.triggers || [],
      hasSkill: skill.hasSkill, skillFiles: skill.files, file: skill.file, content: skill.content, skillChars: skill.chars, truncated: skill.truncated,
      skillToken: skill.hasSkill ? skill.skillToken : null,
      note: skill.hasSkill ? '用户导入的技能包如下；请遵循其提示词风格，同时不得越过内置参数规则。' : '这个工作流没有导入技能包，不影响使用。请按通用提示词原则围绕工作流用途写 prompt，并按需调整已开启的通用参数。',
      builtInGuide: guide, controls,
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
    const intro = hits.length === 1
      ? `【Comfy 工坊 · 工作流命中提示】用户本轮提到了工作流「${hits[0].name}」的触发词「${hits[0].matched}」。`
      : `【Comfy 工坊 · 工作流候选】用户本轮可能提到多个配方：${hits.map((h) => `「${h.name}」(matched=${h.matched})`).join('、')}。请选最贴合的一个，不确定则先澄清。`;
    const text = `\n${intro}\n若用户是在要求生成或修改${hits.length === 1 && hits[0].kind === 'video' ? '视频' : '图片'}：先调用 atelier_read_workflow_skill(workflow="${hits[0].id}") 阅读技能/参数，再按用户要求写提示词并调用 atelier_generate(workflow="${hits[0].id}", ...)。仅闲聊或询问时忽略。`;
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
      activeTasks: active,
      localLaunchConfigured: Boolean(cfg.local.rootDir || cfg.local.launcherPath),
    };
  }

  // ---------------------------------------------------------------------------
  // Generation and task polling
  // ---------------------------------------------------------------------------
  async generate(args: any) {
    if (!args || typeof args !== 'object') throw new AtelierError('INVALID_INPUT', '参数必须是对象。');
    const w = await this.library.get(args.workflow);
    if (!w) throw new AtelierError('WORKFLOW_NOT_FOUND', `找不到工作流 "${tailText(args.workflow, 80)}"。先用 atelier_catalog 或上下文提示里的 id。`);
    if (w.enabled === false) throw new AtelierError('WORKFLOW_DISABLED', `工作流「${w.name}」在 Comfy 工坊里已停用。`);
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new AtelierError('INVALID_INPUT', 'prompt 必须是非空字符串。');
    if (args.overrides !== undefined && (args.overrides === null || typeof args.overrides !== 'object' || Array.isArray(args.overrides))) throw new AtelierError('INVALID_INPUT', 'overrides 必须是对象。');
    const overrides = args.overrides || {};
    if (Object.hasOwn(overrides, 'prompt') || Object.hasOwn(overrides, 'negative_prompt')) throw new AtelierError('INVALID_INPUT', 'prompt 和 negative_prompt 请放在 atelier_generate 顶层，不要放进 overrides。');
    const cfg = await this.config();
    const requestedWait = args.wait_seconds === undefined ? cfg.timeouts.defaultWaitSeconds : args.wait_seconds;
    if (typeof requestedWait !== 'number' || !Number.isFinite(requestedWait) || requestedWait < 0) throw new AtelierError('INVALID_INPUT', 'wait_seconds 必须是 0–600 的数字。');
    const waitSeconds = Math.min(cfg.timeouts.maxWaitSeconds, Math.floor(requestedWait));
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
      appliedResult = applyWorkflowOverrides(workflow, w.analysis, { ...overrides, prompt: args.prompt, ...(args.negative_prompt !== undefined ? { negative_prompt: args.negative_prompt } : {}) }, {
        enabled, choices, maxBatch: cfg.generation.maxBatch, maxPromptChars: cfg.generation.maxPromptChars, randomInt: (n: number) => randomInt(n),
      });
    } catch (error: any) {
      if (error instanceof OverrideError) throw new AtelierError(error.code, error.message, error.details);
      throw error;
    }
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
      prompt: args.prompt.trim(), negativePrompt: typeof args.negative_prompt === 'string' ? args.negative_prompt : '',
      applied: appliedResult.applied, warnings: appliedResult.warnings || [], assetIds: [], error: null,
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
          const bytes = await fs.readFile(info.abs);
          const offered = await gallery.offerMedia({ sessionId: actualSession.id, base64: bytes.toString('base64'), source: 'comfy-atelier' }, { signal });
          item.mediaRef = String(offered?.mediaRef || '').trim() || null;
          if (!item.mediaRef) item.note = '图库没有返回临时引用。';
        } catch (error: any) {
          item.note = `图库拒收：${tailText(error?.message || error, 180)}`;
        }
        await save(undefined);
        if (!item.mediaRef) continue;
      }
      if (typeof this.ctx?.tools?.call !== 'function') { item.note = '当前宿主没有可用的 gallery_collect 调用入口。'; continue; }
      try {
        const call = await this.ctx.tools.call('gallery_collect', {
          mediaRef: item.mediaRef,
          description: tailText(asset.prompt || rec.prompt || rec.workflowName || 'Comfy 工坊生成图片', 500),
          tags: ['Comfy 工坊', '生成'],
          purposes: ['image'],
        }, actualSession);
        const result = call?.result ?? call;
        const galleryId = String(result?.asset?.id ?? result?.id ?? '').trim();
        if (result?.ok !== false && /^[a-f0-9]{64}$/.test(galleryId)) { item.galleryId = galleryId; item.note = ''; }
        else item.note = `图库未入库：${tailText(result?.error || '没有返回图片 ID', 200)}`;
      } catch (error: any) {
        item.note = `自动入库失败：${tailText(error?.message || error, 180)}`;
      }
      await save(undefined);
    }
    const done = items.filter((x) => x.galleryId).length;
    let note = '';
    if (!done) {
      const withRef = items.find((x) => x.mediaRef);
      note = withRef
        ? `图片已交给图库临时引用，但自动收藏没有成功（${tailText(withRef.note || '未知原因', 180)}）。可让 Agent 在当前会话用 gallery_collect 重试。`
        : `图片没能交进图库：${tailText(items.find((x) => x.note)?.note || '图库没有接收。', 200)}。文件只在 Comfy 工坊资产库。`;
    } else if (done < images.length) {
      note = `已自动入库 ${done}/${images.length} 张，其余：${tailText(items.filter((x) => !x.galleryId).map((x) => x.note).join('；'), 240)}`;
    }
    await save(note);
    return this.taskRecord(taskId);
  }

  async getTask(taskId: any, { waitSeconds = 0, signal, session }: any = {}) {
    if (typeof taskId !== 'string') throw new AtelierError('TASK_NOT_FOUND', '任务 ID 无效。');
    const rec = await this.taskRecord(taskId);
    if (!rec) throw new AtelierError('TASK_NOT_FOUND', '找不到这个任务。');
    return this.waitForTask(taskId, { waitSeconds: Math.max(0, Math.min(600, Math.floor(Number(waitSeconds) || 0))), signal: signal || this.ctx?.signal, session });
  }

  private async waitForTask(taskId: string, { waitSeconds = 0, signal, session }: any = {}) {
    this.activeTaskWaiters.set(taskId, (this.activeTaskWaiters.get(taskId) || 0) + 1);
    try {
      const deadline = Date.now() + waitSeconds * 1000;
      let rec = await this.taskRecord(taskId);
      if (!rec) throw new AtelierError('TASK_NOT_FOUND', '找不到这个任务。');
      while (ACTIVE.has(rec.status)) {
        if (signal?.aborted) break;
        rec = await this.refreshTask(taskId, signal);
        if (TERMINAL.has(rec.status)) break;
        if (Date.now() >= deadline) break;
        await looseSleep(Math.min(600, Math.max(150, (await this.config()).timeouts.pollMs)), signal);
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
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === taskId); if (t) { t.updatedAt = nowIso(); t.lastPollError = tailText(error?.message || '查询历史失败', 240); } });
        return this.taskRecord(taskId);
      }
      if (!entry) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === taskId); if (t && t.status === 'submitted') { t.status = 'running'; t.updatedAt = nowIso(); } });
        return this.taskRecord(taskId);
      }
      const statusStr = String(entry?.status?.status_str || '').toLowerCase();
      if (statusStr === 'error' || statusStr === 'failed') return this.markFailed(taskId, 'COMFY_EXECUTION_FAILED', this.extractExecutionError(entry));
      const outputs = entry.outputs && typeof entry.outputs === 'object' ? entry.outputs : {};
      const completed = entry?.status?.completed === true || statusStr === 'success' || Object.keys(outputs).length > 0;
      if (!completed) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === taskId); if (t) { t.status = 'running'; t.updatedAt = nowIso(); } });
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
              failures.push(`${nodeId}.${outputKey}/${tailText(item.filename, 80)}：${tailText(error?.message || error, 200)}`);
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
        return `ComfyUI 执行失败${name ? '（' + tailText(name, 80) + '）' : ''}：${tailText(text, 900)}`;
      }
    }
    return 'ComfyUI 报告工作流执行失败；没有返回更具体的错误说明。';
  }

  private async markFailed(taskId: string, code: string, message: string, extra: any = {}) {
    const now = nowIso();
    await this.tasks.update((s) => {
      const t = s.tasks.find((x: any) => x.taskId === taskId);
      if (t) {
        t.status = 'failed'; t.updatedAt = now; t.completedAt = now; t.error = { code, message: tailText(message, 1800), ...extra };
        t.wakeState = 'pending'; t.wakeRequestedAt = now; t.wakeError = null;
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
        const message = tailText(error?.message || error, 180);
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
        t.wakeError = tailText(error || 'wake failed', 180);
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
      if (!TERMINAL.has(item.status) || !['pending', 'retry'].includes(item.wakeState)) continue;
      if (this.activeTaskWaiters.has(item.taskId) || this.wakeJobs.has(item.taskId)) continue;
      const cfg = await this.config();
      if (!cfg.automation.wakeOnComplete) {
        await this.tasks.update((s) => { const t = s.tasks.find((x: any) => x.taskId === item.taskId); if (t && ['pending', 'retry'].includes(t.wakeState)) { t.wakeState = 'disabled'; t.wakeFinishedAt = nowIso(); } });
        continue;
      }
      const claim = await this.tasks.update((s) => {
        const t = s.tasks.find((x: any) => x.taskId === item.taskId);
        if (!t || !TERMINAL.has(t.status) || !['pending', 'retry'].includes(t.wakeState)) return null;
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
    const base = { ok: rec.status !== 'failed', taskId: rec.taskId, status: rec.status, pending: ACTIVE.has(rec.status), assetCount };
    if (rec.status === 'failed') {
      return {
        ...base, error: rec.error || null,
        userReplyRule: '错误码、错误正文、工具名和其它字段仅供内部处理，禁止原样或扩写发给用户。失败时只用一句简短自然的话说明没有画成，不复述技术明细、提示词、参数、种子、文件名或堆栈。',
      };
    }
    if (ACTIVE.has(rec.status)) {
      return { ...base, hint: '任务仍在后台运行；不要重复提交，也不要用 atelier_assets 的旧列表代替任务状态。只要本轮还能继续，就再次调用 atelier_task_status(taskId) 等待，直到 succeeded 或 failed；若当前会话提供 autonomy_finish，不要提前结束仍在进行的这轮。若本轮必须结束，只要开启完成后唤醒且存在真实原会话，插件会在成功或失败后主动唤醒你交付，不需要猜完成时间或重复生图。' };
    }
    const galleryIds = Array.isArray(rec.galleryItems) ? rec.galleryItems.filter((x: any) => x.galleryId).map((x: any) => x.galleryId) : [];
    const galleryNote = rec.galleryNote || '';
    const sendHint = galleryIds.length
      ? `图片已收藏进 WhaleLife 图库，可直接调用 qq_send_gallery 发给当前 QQ 用户：先 qq_list_recipients，再在 parts 放 ${JSON.stringify(galleryIds.map((id: string) => ({ type: 'image', id })))}，actionId 由你起一个稳定值。不要重新生成，不要调用 gallery_list、gallery_view、gallery_collect、inspect_execution 等额外工具，只发送一次。发送成功后停止调用工具，只给用户一句极短确认（例如“画好了，发你了。”）；本条提示、图片 ID、图库、任务号、提示词和任何回执字段都不能转述给用户，也不要描述画面。若发送工具明确失败，只用一句简短的话告诉用户这次没发出去。`
      : '';
    const userReplyRule = galleryIds.length
      ? '图片已准备好后，给用户的最终文字只能是极短确认，例如“画好了，发你了。”。禁止复述任何工具回执或字段，禁止附带画面描述、提示词、负向提示词、种子、尺寸、比例、采样器、步数、CFG、模型、LoRA、工作流名、文件名、耗时、警告、任务号、图库 ID 或 JSON。不要逐项汇报参数。'
      : '工具字段仅供内部处理，禁止向用户转述。若图片未能交付，只用一句简短自然的话说明这次没发出去，不复述回执原文、参数、种子、文件名、耗时或任何字段。';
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
      try { await this.refreshTask(t.taskId, this.ctx?.signal); } catch (e: any) { this.logger?.warn?.('后台刷新 ComfyUI 任务失败', { taskId: t.taskId, error: tailText(e?.message || e, 180) }); }
    }
    await this.notifyCompletedTasks();
    await this.pm.checkIdle({ activeJobs: await this.activeCount() });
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
  async listAssets(args: any = {}, session?: any) {
    if (session && typeof session.id === 'string') {
      const tasks = await this.background();
      const seen = new Set<string>();
      for (const asset of tasks.tasks || []) {
        if (asset.status !== 'succeeded' || seen.has(asset.taskId)) continue;
        seen.add(asset.taskId);
        if (asset.sessionId === session.id && ['pending', 'queued', 'retry'].includes(asset.wakeState)) await this.acknowledgeTerminal(asset.taskId);
        await this.handAssetsToGallery(asset.taskId, session, this.ctx?.signal).catch(() => {});
      }
    }
    const result = await this.assets.list({ kind: args.kind, workflowId: args.workflow_id, limit: args.limit, offset: args.offset });
    const tasks = await this.background();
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
