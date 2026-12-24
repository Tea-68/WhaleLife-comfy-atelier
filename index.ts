/*!
 * Comfy 工坊 (comfy-atelier) — a self-contained WhaleLife plugin.
 * SPDX-License-Identifier: MIT
 */
import { promises as fs, createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AtelierService, AtelierError, errorInfo } from './src/service.ts';
import {
  APP_ID, APP_NAME, VERSION, ConfigError, mergeConfig, publicConfig, applyConfigPatch,
  redactUrl, clipText,
} from './src/config.ts';
import { publicWorkflow } from './src/library.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The environment override exists for isolated tests and advanced portable deployments;
// normal installations always keep data inside the plugin's own data/ directory.
const DATA_ROOT = process.env.COMFY_ATELIER_DATA_DIR ? path.resolve(process.env.COMFY_ATELIER_DATA_DIR) : path.join(HERE, 'data');
const WEB_ROOT = path.join(HERE, 'web');
const BASE = `/plugins/${APP_ID}/`;
const API = BASE + 'api/';
const MAX_API_BODY = 3 * 1024 * 1024;
const MAX_SKILL_BODY = 3 * 1024 * 1024;

export async function apply(ctx: any) {
  const logger = ctx.logger || console;
  const getRawConfig = async () => {
    try { return (await ctx.config.read('config.json')) || {}; } catch { return {}; }
  };
  const service = new AtelierService({ root: DATA_ROOT, ctx, getRawConfig });
  await service.initialize();

  // -------------------------------------------------------------------------
  // Agent tools
  // -------------------------------------------------------------------------
  const wrap = (name: string, fn: (args: any, session: any) => Promise<any>) => async (args: any, session: any) => {
    try { return await fn(args && typeof args === 'object' ? args : {}, session || {}); }
    catch (error: any) { return service.commandError(error); }
  };
  ctx.tools.register({
    name: 'atelier_catalog', danger: 'safe', origin: { platform: APP_NAME, action: '查看工作流配方' },
    description: '列出 Comfy 工坊已导入的 ComfyUI API 工作流：名称、用途说明、触发词、已导入的技能包、可调参数。用户想画图/出视频但不确定用哪个工作流时先看这里；按关键词过滤可选 query。',
    schema: { type: 'object', properties: {
      query: { type: 'string', description: '可选：按名称、说明、触发词过滤。空表示全部。' },
      kind: { type: 'string', enum: ['image', 'video'], description: '可选：只看图片或视频工作流。' },
      includeDisabled: { type: 'boolean', description: '是否包含已停用的工作流，默认 false。' },
      verbose: { type: 'boolean', description: '是否返回内置参数分析摘要，默认 false。' },
    }, additionalProperties: false },
    run: wrap('catalog', (args) => service.catalog(args)),
  });
  ctx.tools.register({
    name: 'atelier_read_workflow_skill', danger: 'safe', origin: { platform: APP_NAME, action: '读取工作流技能' },
    description: '读取某个工作流的用途说明、内置参数指南和用户为它导入的 SKILL.md 技能包。命中关键词或选定工作流后、正式出图前必须先调用。若返回 skillToken，调用 atelier_generate 时要原样带上。没有导入技能包也能正常出图。要读技能包里的参考文档，可再传 file。',
    schema: { type: 'object', properties: {
      workflow: { type: 'string', description: '工作流 id 或精确名称（优先用上下文/ catalog 返回的 id）。' },
      file: { type: 'string', description: '可选：技能包里的参考文件相对路径；不传读主 SKILL.md。' },
    }, required: ['workflow'], additionalProperties: false },
    run: wrap('read', (args) => service.readWorkflowSkill(args)),
  });
  ctx.tools.register({
    name: 'atelier_generate', danger: 'ask', origin: { platform: APP_NAME, action: '按工作流生成图片或视频' },
    description: '按指定工作流真正生成。先读 atelier_read_workflow_skill；若工作流有技能包，把返回的 skillToken 放进 skill_token。通常传顶层 prompt 作为完整正向提示词；只有工作流配置了可选模板且适合本次需求时，才省略 prompt 改传 template_vars 让插件替换 {{变量名}}。只按用户要求传 overrides 中已开启的参数；不传 seed 且 seed 开启时插件自动随机，避免固定种子重复。会视配置自动启动本地 ComfyUI；远程离线不会尝试启动。提交前可能按用户配置做显存预警/拦截和非阻塞忙闲提示。成功回执刻意精简：只含状态、任务号、资产数量和交付所需最少字段，不含提示词/种子/尺寸等完整记录。所有回执仅供内部调用，严禁转述给用户；发图成功后只给用户一句极简确认。pending=true 时不要重复提交，用 atelier_task_status 继续查；只有用户明确要求停止时才调用 atelier_cancel。',
    schema: { type: 'object', properties: {
      workflow: { type: 'string', description: '工作流 id 或精确名称。' },
      prompt: { type: 'string', description: '按该工作流技能写好的完整正向提示词。' },
      negative_prompt: { type: 'string', description: '可选：完整负面提示词，仅当该工作流有独立负面文本且启用时。' },
      skill_token: { type: 'string', description: '读取技能包返回的 skillToken；没有技能包则不需要。' },
      wait_seconds: { anyOf: [{ type: 'number', minimum: 0, maximum: 1800 }, { type: 'string', pattern: '^[0-9]+([.][0-9]+)?$' }], description: '本次最多等待秒数，可用非负数字或十进制数字字符串；默认取配置 defaultWaitSeconds，实际上限为配置 maxWaitSeconds（最高1800）。0 表示立即返回 pending 且不查询历史。超时不要重复提交。' },
      template_vars: { type: 'object', maxProperties: 24, additionalProperties: { anyOf: [{ type: 'string', maxLength: 4000 }, { type: 'number' }] }, description: '可选：套用工作流自定义提示词模板时的变量对象，如 {"subject":"雨夜窗边的猫"}。仅当读了技能且确认配置了模板时使用；与 prompt 二选一。' },
      overrides: { type: 'object', additionalProperties: false, description: '只传需要改变的常用参数；工作流里关闭的参数会被拒绝。',
        properties: {
          steps: { type: 'integer', minimum: 1, maximum: 200, description: '采样步数。' },
          cfg: { type: 'number', minimum: 0, maximum: 100, description: 'CFG 引导强度。' },
          denoise: { type: 'number', minimum: 0, maximum: 1, description: '降噪幅度，仅在该工作流开启时可用。' },
          seed: { anyOf: [{ type: 'integer', minimum: 0, maximum: 9007199254740991 }, { type: 'string', enum: ['random'] }], description: '想复现某次生成时传整数；传 random 或不传则随机（取决于 seed 开关）。' },
          sampler: { type: 'string', description: '采样器名称，如 euler；仅开启且节点支持时。' },
          scheduler: { type: 'string', description: '调度器名称，如 simple；仅开启且节点支持时。' },
          width: { type: 'integer', minimum: 16, maximum: 16384, description: '宽（像素），建议8/16的倍数。仅对直接宽高型工作流可用。' },
          height: { type: 'integer', minimum: 16, maximum: 16384, description: '高（像素）。' },
          aspect_ratio: { type: 'string', description: '画幅，例如 "16:9"、"9:16"、"1:1"、"portrait"、"横版"；仅对带画幅选择器的工作流可用。' },
          megapixels: { type: 'number', minimum: 0.05, maximum: 32, description: '百万像素，仅带 megapixels 的分辨率选择器。' },
          batch: { type: 'integer', minimum: 1, maximum: 16, description: '一次生成张数，受插件上限约束。' },
          frames: { type: 'integer', minimum: 1, maximum: 1200, description: '视频帧数，仅工作流有相应输入时。' },
        },
      },
    }, required: ['workflow'], additionalProperties: false },
    run: wrap('generate', (args, session) => {
      const signal = session.signal ? AbortSignal.any([ctx.signal, session.signal]) : ctx.signal;
      return service.generate({ ...args, __signal: signal, __session: session });
    }),
  });
  ctx.tools.register({
    name: 'atelier_task_status', danger: 'safe', origin: { platform: APP_NAME, action: '查看生成任务' },
    description: '查询 atelier_generate 返回的 taskId。任务仍在跑时可短等；完成只返回精简状态、数量及必要的图库交付字段，绝不把种子、尺寸、参数、提示词、文件名、耗时交给模型，也绝不应当出现在给用户的回复里。按返回的 sendHint 发图成功后，只给用户一句极短确认；不要为同一个等待中的任务重复调用 atelier_generate。',
    schema: { type: 'object', properties: {
      taskId: { type: 'string', description: '形如 task_012345abcdef 的任务 ID。' },
      wait_seconds: { anyOf: [{ type: 'number', minimum: 0, maximum: 1800 }, { type: 'string', pattern: '^[0-9]+([.][0-9]+)?$' }], description: '可选：本次最多等待秒数；0 立即返回，实际上限为配置 maxWaitSeconds（最高1800）。' },
    }, required: ['taskId'], additionalProperties: false },
    run: wrap('task', (args, session) => {
      const signal = session.signal ? AbortSignal.any([ctx.signal, session.signal]) : ctx.signal;
      return service.getTask(args.taskId, { waitSeconds: args.wait_seconds, signal, session });
    }),
  });
  ctx.tools.register({
    name: 'atelier_runtime_status', danger: 'safe', origin: { platform: APP_NAME, action: '查看 ComfyUI 运行状态' },
    description: '检查当前配置的 ComfyUI 是否在线、是本地/远程、是否由本插件启动、闲置多少秒后自动关闭、是否有活动任务。不包含任何密钥，也不会触发启动或重置闲置计时。',
    schema: { type: 'object', properties: {}, additionalProperties: false },
    run: wrap('status', () => service.runtimeStatus()),
  });
  ctx.tools.register({
    name: 'atelier_assets', danger: 'safe', origin: { platform: APP_NAME, action: '浏览本插件生成的资产' },
    description: '列出只由 Comfy 工坊调用生成并保存的图片、视频等资产记录（不包含画室、ComfyUI 手动生成或其他插件的结果）。可按类型/工作流筛选。给模型的列表仅含时间、类型与图库句柄，不含提示词、种子、尺寸、参数、文件名或本地路径；完整内容只在 WhaleLife 控制台的 Comfy 工坊页面。图片若尚未交进图库，这次调用会在当前会话自动补交并返回 galleryIds/sendHint，方便补发；回执仅供内部调用，发图后只给用户极短确认，绝不转述列表或技术明细。',
    schema: { type: 'object', properties: {
      kind: { type: 'string', enum: ['all', 'image', 'video', 'audio', 'other'], description: '可选类型过滤。' },
      workflow_id: { type: 'string', description: '可选工作流 id。' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认20。' },
      offset: { type: 'integer', minimum: 0, description: '分页偏移，默认0。' },
    }, additionalProperties: false },
    run: wrap('assets', (args, session) => service.listAssetsForModel({ ...args, limit: Math.min(50, args.limit || 20) }, session)),
  });
  ctx.tools.register({
    name: 'atelier_queue', danger: 'safe', origin: { platform: APP_NAME, action: '查看 ComfyUI 队列与自己的任务位置' },
    description: '只读查询 ComfyUI 当前运行/等待数量，以及本插件活动任务各自在 running、pending 或未出现在队列中的状态。不会启动后端，不会清理或修改队列；running/pending 总数包含手动和其它客户端任务。用户问“还要等多久/前面排了几个/卡在哪”时使用。',
    schema: { type: 'object', properties: {}, additionalProperties: false },
    run: wrap('queue', () => service.queueSnapshot(ctx.signal)),
  });
  ctx.tools.register({
    name: 'atelier_cancel', danger: 'ask', origin: { platform: APP_NAME, action: '取消本插件提交的任务' },
    description: '仅当用户明确要求取消/停止某个由 Comfy 工坊提交的 taskId 时调用；不能在普通超时、发送失败或自作主张重画时调用。先查队列：排队中的任务只按 prompt_id 从等待队列移除；正在运行的仅当任务确实属于本插件时发送定向中断。不会清空整个队列，不会取消手动或其它插件任务。取消请求需要后台确认，最终以 cancelled 或实际已完成状态为准。',
    schema: { type: 'object', properties: { taskId: { type: 'string', description: '要取消的本插件任务 ID，形如 task_012345abcdef。' } }, required: ['taskId'], additionalProperties: false },
    run: wrap('cancel', (args, session) => { const signal = session.signal ? AbortSignal.any([ctx.signal, session.signal]) : ctx.signal; return service.cancelTask(args.taskId, signal); }),
  });
  ctx.tools.register({
    name: 'atelier_stats', danger: 'safe', origin: { platform: APP_NAME, action: '查看工坊任务统计' },
    description: '只读统计当前活动索引中的任务：总数、成功/失败/取消/进行中、成功率、平均墙钟耗时、各工作流统计、成功任务常用种子。模型回执不包含提示词正文或详细参数；完整提示词账本只在本地控制台。已归档/清理的旧任务不在统计内。',
    schema: { type: 'object', properties: {
      workflow_id: { type: 'string', description: '可选：只查看某个工作流的提示词账本元数据。' },
      include_ledger: { type: 'boolean', description: '是否附带最近任务的最简元数据（仍不含提示词正文、负向词和详细参数）。' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: '可选：最近任务条数，默认20。' },
    }, additionalProperties: false },
    run: wrap('stats', (args) => service.statistics({ ...args, limit: Math.min(50, args.limit || 20), include_ledger: args.include_ledger === true }, { forModel: true })),
  });
  ctx.tools.register({
    name: 'atelier_refresh_models', danger: 'safe', origin: { platform: APP_NAME, action: '清空 ComfyUI 节点选项内存缓存' },
    description: '清空插件进程内缓存的 /object_info 节点定义（TTL 60 秒），用于刚在 ComfyUI 安装新模型/节点后需要立刻重新发现选项的情况。不重启 ComfyUI、不清队列、不取消或重排任务、不改配置、不删除数据。下一次读取选项会重新询问后端。',
    schema: { type: 'object', properties: {}, additionalProperties: false },
    run: wrap('refresh-models', async () => service.clearModelCache()),
  });

  // -------------------------------------------------------------------------
  // Keyword route hint: only when an enabled workflow trigger occurs in the first user input.
  // -------------------------------------------------------------------------
  if (typeof ctx.sessions?.registerContextProvider === 'function') {
    const dispose = ctx.sessions.registerContextProvider(async ({ text, signal }: any) => {
      if (signal?.aborted || ctx.signal?.aborted) return null;
      const hits = await service.matchWorkflows(text);
      return service.buildRoutingContext(hits);
    });
    if (typeof dispose === 'function') ctx.effect(() => dispose);
  }

  // Background: archive completed outputs even if Agent stopped polling, then enforce idle shutdown.
  let ticking = false;
  const timer = setInterval(async () => {
    if (ticking || ctx.signal?.aborted) return;
    ticking = true;
    try { await service.backgroundTick(); } catch (error: any) { logger.warn?.('Comfy 工坊后台循环异常', { error: clipText(error?.message || error, 180) }); }
    finally { ticking = false; }
  }, 1000);
  timer.unref?.();
  ctx.effect(() => () => clearInterval(timer));

  // -------------------------------------------------------------------------
  // Console pages and authenticated API
  // -------------------------------------------------------------------------
  const sendJson = (res: any, status: number, value: any) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(JSON.stringify(value));
  };
  const fail = (res: any, error: any) => {
    const info = errorInfo(error);
    let status = 500;
    if (error instanceof ConfigError || error instanceof AtelierError) status = /NOT_FOUND|MISSING/.test(info.code) ? 404 : ['ACTIVE_TASKS', 'WORKFLOW_DISABLED', 'CLEANUP_BUSY', 'INSUFFICIENT_VRAM', 'QUEUE_UNAVAILABLE'].includes(info.code) ? 409 : 400;
    else if (/不存在|已经导入|不能为空|无效|必须是|超过|不安全|只接收|重名|无法|不是|缺少|为空|不支持|不能修改|没有可开关|已存在|只支持|未知操作/.test(info.message)) status = 400;
    if (status >= 500) logger.warn?.('Comfy 工坊 API 错误', { code: info.code, message: clipText(info.message, 220) });
    sendJson(res, status, { ok: false, error: info.message, code: info.code });
  };
  const readBody = async (req: any, signal: AbortSignal, limit = MAX_API_BODY) => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      signal.throwIfAborted();
      const b = Buffer.from(chunk);
      total += b.length;
      if (total > limit) throw new AtelierError('BODY_TOO_LARGE', `请求超过 ${(limit / 1048576).toFixed(1)} MiB 上限。`);
      chunks.push(b);
    }
    if (!total) return {};
    try {
      const value = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not object');
      return value;
    } catch { throw new AtelierError('INVALID_JSON', '请求正文不是合法 JSON 对象。'); }
  };
  const route = (name: string, handler: (req: any, res: any, bodySignal: { signal: AbortSignal, sessionSignal: AbortSignal }) => Promise<void>) => {
    const wrapped = async (req: any, res: any, { signal }: any) => {
      const combined = AbortSignal.any([ctx.signal, signal]);
      try { await handler(req, res, { signal: combined, sessionSignal: combined }); }
      catch (error: any) { if (!res.headersSent) fail(res, error); else res.end(); }
    };
    // WhaleLife's ctx.web.api registers POST only; GET pages/endpoints use ctx.web.page.
    // Register the same path for both methods so read endpoints work in the real host.
    ctx.web.page(API + name, wrapped);
    ctx.web.api(API + name, wrapped);
  };

  for (const pagePath of [BASE, BASE + 'settings']) {
    ctx.web.page(pagePath, async (_req: any, res: any) => {
      try {
        const html = await fs.readFile(path.join(WEB_ROOT, 'index.html'));
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'");
        res.end(html);
      } catch { res.statusCode = 500; res.end('Comfy 工坊页面文件缺失。'); }
    }, { title: pagePath === BASE ? APP_NAME : `${APP_NAME} · 设置`, settings: pagePath !== BASE, navigation: pagePath === BASE });
  }
  const staticFiles: Record<string, string> = { 'app.css': 'text/css; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8' };
  for (const [name, mime] of Object.entries(staticFiles)) {
    ctx.web.page(BASE + 'assets/' + name, async (_req: any, res: any) => {
      try {
        const data = await fs.readFile(path.join(WEB_ROOT, name));
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.end(data);
      } catch { res.statusCode = 404; res.end('Not found'); }
    });
  }

  const decorateWorkflow = async (w: any) => {
    const files = await service.library.skillFiles(w.id);
    const counts = await service.library.nameCounts();
    const meta = publicWorkflow(w, { files }, counts.get(String(w.name || '').trim().toLowerCase()) || 1);
    return { ...meta, skillToken: files.length ? await service.library.skillRevision(w.id) : null };
  };

  route('config', async (req, res, { sessionSignal }) => {
    if (req.method === 'GET') return sendJson(res, 200, { ok: true, version: VERSION, config: publicConfig(await service.config()) });
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 GET/POST。' });
    const body = await readBody(req, sessionSignal);
    if (body.action !== 'save') throw new AtelierError('INVALID_ACTION', '未知操作。');
    const raw = await getRawConfig();
    const old = mergeConfig(raw);
    const next = applyConfigPatch(raw, body.patch);
    if (old.connection.baseUrl !== next.connection.baseUrl && await service.pm.hasOwnedInstance()) {
      if (await service.activeCount() > 0) throw new AtelierError('ACTIVE_TASKS', '还有本插件提交的任务在运行；全部完成后再更换 ComfyUI 地址。');
      await service.pm.stop({ reason: 'config-change', allowAdopted: false });
    }
    await ctx.config.save('config.json', next);
    logger.info?.('Comfy 工坊配置已更新', { baseUrl: redactUrl(next.connection.baseUrl), apiKeyConfigured: Boolean(next.connection.apiKey), idleMinutes: next.automation.idleMinutes });
    return sendJson(res, 200, { ok: true, config: publicConfig(next) });
  });

  route('status', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只支持 GET。' });
    sendJson(res, 200, await service.runtimeStatus());
  });
  route('runtime/start', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    await readBody(req, sessionSignal, 4096);
    sendJson(res, 200, { ok: true, status: await service.startManual() });
  });
  route('runtime/stop', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    await readBody(req, sessionSignal, 4096);
    sendJson(res, 200, { ok: true, ...(await service.stopManual()) });
  });
  route('runtime/preflight', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    await readBody(req, sessionSignal, 4096);
    // Read-only: inspect saved paths and files, never start/stop or rewrite config.
    sendJson(res, 200, { ok: true, preflight: await service.silentPreflight() });
  });
  route('runtime/clear-cache', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    await readBody(req, sessionSignal, 1024);
    sendJson(res, 200, await service.clearModelCache());
  });
  route('stats', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只支持 GET。' });
    const q = new URL(req.url, 'http://localhost').searchParams;
    const limit = Math.max(1, Math.min(100, Number(q.get('limit')) || 20));
    sendJson(res, 200, await service.statistics({ query: q.get('query') || '', workflow_id: q.get('workflow_id') || '', limit }, { forModel: false }));
  });
  route('maintenance', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只支持 GET。' });
    sendJson(res, 200, await service.cleanupPreview());
  });
  route('maintenance/cleanup', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    await readBody(req, sessionSignal, 4096);
    sendJson(res, 200, await service.runCleanup('manual'));
  });

  route('workflows', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只支持 GET。' });
    const list = await service.library.list({ includeDisabled: true });
    const workflows = [];
    for (const w of list) workflows.push(await decorateWorkflow(w));
    sendJson(res, 200, { ok: true, workflows });
  });
  route('workflows/import', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, 6 * 1024 * 1024);
    const record = await service.library.importWorkflow({ filename: body.filename, workflow: body.workflow, name: body.name, description: body.description, triggers: body.triggers, kind: body.kind, promptTemplate: body.promptTemplate, negativeTemplate: body.negativeTemplate });
    logger.info?.('已导入 API 工作流', { id: record.id, kind: record.kind, nodes: record.analysis.nodeCount });
    sendJson(res, 200, { ok: true, workflow: await decorateWorkflow(record) });
  });
  route('workflows/update', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal);
    const id = body.id; delete body.id;
    const record = await service.library.updateWorkflow(id, body);
    sendJson(res, 200, { ok: true, workflow: await decorateWorkflow(record) });
  });
  route('workflows/delete', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, 4096);
    if (typeof body.id !== 'string' || !/^wf_[a-f0-9]{10}$/.test(body.id)) throw new AtelierError('INVALID_INPUT', '工作流 ID 无效。');
    const removed = await service.library.deleteWorkflow(body.id);
    sendJson(res, removed ? 200 : 404, removed ? { ok: true } : { ok: false, error: '工作流不存在。' });
  });
  route('workflows/skill_save', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, MAX_SKILL_BODY);
    await service.library.saveMainSkill(body.id, body.content);
    const record = await service.library.get(body.id);
    sendJson(res, 200, { ok: true, workflow: await decorateWorkflow(record) });
  });
  route('workflows/skill_read', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, 8192);
    const record = await service.library.get(body.id);
    if (!record) throw new AtelierError('WORKFLOW_NOT_FOUND', '工作流不存在。');
    try {
      const skill = await service.library.readSkill(record.id, body.file, 300000);
      sendJson(res, 200, { ok: true, ...skill });
    } catch (e: any) {
      if (e?.code === 'SKILL_FILE_NOT_FOUND') throw new AtelierError('SKILL_FILE_NOT_FOUND', clipText(e.message, 1000));
      throw new AtelierError('INVALID_SKILL_FILE', clipText(e?.message || '读取技能失败', 500));
    }
  });
  route('workflows/skill_import', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, MAX_SKILL_BODY);
    await service.library.importSkillPack(body.id, body.files, { mode: 'replace' });
    const record = await service.library.get(body.id);
    sendJson(res, 200, { ok: true, workflow: await decorateWorkflow(record) });
  });
  route('workflows/skill_delete', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, 4096);
    await service.library.deleteSkill(body.id);
    const record = await service.library.get(body.id);
    sendJson(res, 200, { ok: true, workflow: await decorateWorkflow(record) });
  });

  route('assets', async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '只支持 GET。' });
    const q = new URL(req.url, 'http://localhost').searchParams;
    const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 60));
    const offset = Math.max(0, Number(q.get('offset')) || 0);
    const result = await service.listAssets({ kind: q.get('kind') || undefined, workflow_id: q.get('workflow_id') || undefined, limit, offset });
    sendJson(res, 200, result);
  });
  route('asset-file', async (req, res, { signal }) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: '只支持 GET/HEAD。' });
    const q = new URL(req.url, 'http://localhost').searchParams;
    const info = await service.assets.fileInfo(q.get('id'));
    if (!info) return sendJson(res, 404, { ok: false, error: '资产不存在或文件已删除。' });
    const { asset, abs, size } = info;
    const download = q.get('download') === '1';
    res.statusCode = 200;
    res.setHeader('Content-Type', asset.mime || 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=60');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${asset.id}${path.extname(asset.fileName).replace(/[^.a-z0-9]/gi, '')}"; filename*=UTF-8''${encodeURIComponent(asset.fileName)}`);
    let start = 0, end = size - 1;
    const range = req.headers?.range;
    if (typeof range === 'string' && /^bytes=\d*-\d*$/.test(range) && size > 0) {
      const m = range.match(/^bytes=(\d*)-(\d*)$/)!;
      if (m[1] === '' && m[2] !== '') { start = Math.max(0, size - Number(m[2])); }
      else { start = Number(m[1] || 0); if (m[2] !== '') end = Math.min(size - 1, Number(m[2])); }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= size) {
        res.statusCode = 416; res.setHeader('Content-Range', `bytes */${size}`); return res.end();
      }
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    }
    res.setHeader('Content-Length', String(Math.max(0, end - start + 1)));
    if (req.method === 'HEAD' || size === 0) return res.end();
    const stream = createReadStream(abs, { start, end });
    const abort = () => stream.destroy();
    signal.addEventListener('abort', abort, { once: true });
    res.on('close', () => { signal.removeEventListener('abort', abort); stream.destroy(); });
    stream.on('error', () => { if (!res.headersSent) res.statusCode = 500; res.end(); });
    stream.pipe(res);
  });
  route('assets/delete', async (req, res, { sessionSignal }) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '只支持 POST。' });
    const body = await readBody(req, sessionSignal, 4096);
    const ok = await service.assets.remove(body.id);
    sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: '资产不存在。' });
  });

  logger.info?.(`${APP_NAME} v${VERSION} 已加载`, { workflowsDir: path.join(DATA_ROOT, 'workflows'), assetsDir: path.join(DATA_ROOT, 'assets') });
}
