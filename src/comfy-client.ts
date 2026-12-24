import { promises as fs } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { clipText } from './config.ts';

export class ComfyError extends Error {
  code: string;
  status: number | null;
  details: any;
  constructor(code: string, message: string, status: number | null = null, details: any = undefined) {
    super(message);
    this.name = 'ComfyError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function joinedSignal(signal: AbortSignal | undefined, timeoutMs: number) {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function readLimited(res: Response, maxBytes: number) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > maxBytes) throw new ComfyError('RESPONSE_TOO_LARGE', `ComfyUI 返回内容超过 ${maxBytes} 字节上限。`, res.status);
  if (!res.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res.body as any) {
    const b = Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new ComfyError('RESPONSE_TOO_LARGE', `ComfyUI 返回内容超过 ${maxBytes} 字节上限。`, res.status);
    chunks.push(b);
  }
  return Buffer.concat(chunks, total);
}

function summarizeNodeErrors(nodeErrors: any) {
  const out: string[] = [];
  if (!nodeErrors || typeof nodeErrors !== 'object') return out;
  for (const [nodeId, info] of Object.entries(nodeErrors)) {
    const errors = Array.isArray((info as any)?.errors) ? (info as any).errors : [];
    for (const e of errors) {
      const message = typeof e?.message === 'string' ? e.message : '节点校验失败';
      const details = typeof e?.details === 'string' ? `：${clipText(e.details, 220)}` : '';
      out.push(`节点 #${String(nodeId).slice(0, 32)} ${clipText(message, 160)}${details}`);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

function queueIds(entries: any[]) {
  const ids: string[] = [];
  for (const item of entries) {
    const id = Array.isArray(item) ? item[1] : (item?.prompt_id ?? item?.promptId);
    if (typeof id === 'string' && /^[A-Za-z0-9_.-]{1,160}$/.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export class ComfyClient {
  baseUrl: string;
  timeoutMs: number;
  private auth: string;
  private fetchImpl: any;
  private infoCache: Map<string, { value: any; expiresAt: number }>;
  private infoTtlMs: number;
  private now: () => number;
  private clientId: string;

  constructor({ baseUrl, apiKey = '', timeoutMs = 30000, fetchImpl = globalThis.fetch, infoTtlMs = 60000, now = Date.now }: any) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.auth = apiKey ? `Bearer ${apiKey}` : '';
    this.infoCache = new Map();
    this.infoTtlMs = Math.max(0, Number(infoTtlMs) || 0);
    this.now = now;
    this.clientId = randomUUID();
  }

  private async request(pathname: string, { method = 'GET', body, signal, timeoutMs, maxBytes = 16 * 1024 * 1024 }: any = {}) {
    if (typeof this.fetchImpl !== 'function') throw new ComfyError('FETCH_UNAVAILABLE', '当前 Node 运行环境没有 fetch。');
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.auth) headers.Authorization = this.auth;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: any;
    try {
      res = await this.fetchImpl(this.baseUrl + pathname, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: joinedSignal(signal, timeoutMs ?? this.timeoutMs),
        redirect: 'error',
      });
    } catch (error: any) {
      if (signal?.aborted) throw error;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ComfyError('TIMEOUT', `请求 ComfyUI 超时（${timeoutMs ?? this.timeoutMs} ms）。`);
      const cause = clipText(error?.cause?.code || error?.cause?.message || error?.message || '网络错误', 180);
      throw new ComfyError('UNREACHABLE', `连不上 ComfyUI（${cause}）。`);
    }
    let bytes: Buffer;
    try { bytes = await readLimited(res, maxBytes); } catch (error: any) {
      if (error instanceof ComfyError) throw error;
      throw new ComfyError('RESPONSE_READ_FAILED', '读取 ComfyUI 响应失败。', res.status);
    }
    let parsed: any = null;
    if (bytes.length) { try { parsed = JSON.parse(bytes.toString('utf8')); } catch { parsed = null; } }
    if (!res.ok) {
      let remote = '';
      if (parsed && typeof parsed === 'object') {
        const e = parsed.error;
        remote = typeof e === 'string' ? e : (typeof e?.message === 'string' ? e.message : (typeof parsed.message === 'string' ? parsed.message : ''));
      } else remote = bytes.subarray(0, 240).toString('utf8');
      const code = res.status === 401 || res.status === 403 ? 'AUTH_FAILED' : 'HTTP_ERROR';
      throw new ComfyError(code, `ComfyUI HTTP ${res.status}${remote ? '：' + clipText(remote, 280) : ''}`, res.status, parsed ? summarizeNodeErrors(parsed.node_errors) : undefined);
    }
    if (!parsed && bytes.length) throw new ComfyError('BAD_JSON', 'ComfyUI 返回了无法解析的 JSON。', res.status);
    return parsed;
  }

  async health(signal?: AbortSignal, timeoutMs = 5000) {
    try {
      const raw = await this.request('/system_stats', { signal, timeoutMs, maxBytes: 2 * 1024 * 1024 });
      const sys = raw?.system || {};
      const devices = Array.isArray(raw?.devices) ? raw.devices.slice(0, 8).map((d: any) => ({
        name: clipText(d?.name || 'unknown', 100), type: clipText(d?.type || '', 20),
        vramFreeMiB: Number.isFinite(d?.vram_free) ? Math.round(d.vram_free / 1048576) : null,
        vramTotalMiB: Number.isFinite(d?.vram_total) ? Math.round(d.vram_total / 1048576) : null,
      })) : [];
      return {
        online: true,
        version: typeof sys.comfyui_version === 'string' ? clipText(sys.comfyui_version, 40) : '',
        python: typeof sys.python_version === 'string' ? clipText(sys.python_version, 40) : '',
        devices,
      };
    } catch (error: any) {
      return { online: false, error: clipText(error?.message || '无法连接', 240), code: error?.code || 'UNREACHABLE' };
    }
  }

  /**
   * Read-only queue probe used before idle shutdown. Unknown/unreachable is kept distinct
   * from idle so process policy can fail safe instead of killing a possibly manual job.
   */
  async queueActivity(signal?: AbortSignal, timeoutMs = 4000) {
    try {
      const raw = await this.request('/queue', { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 });
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.queue_running) || !Array.isArray(raw.queue_pending)) {
        return { known: false, active: null, running: 0, pending: 0, error: 'queue response has an unexpected shape' };
      }
      const running = raw.queue_running.length;
      const pending = raw.queue_pending.length;
      return { known: true, active: running + pending > 0, running, pending, runningIds: queueIds(raw.queue_running), pendingIds: queueIds(raw.queue_pending) };
    } catch (error: any) {
      return { known: false, active: null, running: 0, pending: 0, runningIds: [] as string[], pendingIds: [] as string[], error: clipText(error?.message || 'queue probe failed', 180) };
    }
  }

  private checkPromptId(promptId: unknown) {
    if (typeof promptId !== 'string' || !/^[A-Za-z0-9_.-]{1,160}$/.test(promptId)) throw new ComfyError('INVALID_PROMPT_ID', 'prompt_id 格式无效。');
    return promptId;
  }

  /** Remove only the named prompt from ComfyUI's pending queue. Never clears the whole queue. */
  async removePending(promptId: string, signal?: AbortSignal) {
    this.checkPromptId(promptId);
    await this.request('/queue', { method: 'POST', body: { delete: [promptId] }, signal, timeoutMs: Math.min(this.timeoutMs, 10000) });
    return { requested: true, promptId };
  }

  /**
   * Ask ComfyUI to interrupt a specific prompt. Newer backends honor prompt_id and ignore it
   * for a non-running prompt; older backends interrupt whatever is currently running. The
   * service therefore rechecks ownership in GET /queue immediately before calling this.
   */
  async interrupt(promptId: string, signal?: AbortSignal) {
    this.checkPromptId(promptId);
    await this.request('/interrupt', { method: 'POST', body: { prompt_id: promptId }, signal, timeoutMs: Math.min(this.timeoutMs, 10000) });
    return { requested: true, promptId };
  }

  async submit(workflow: any, signal?: AbortSignal) {
    try {
      const res = await this.request('/prompt', { method: 'POST', body: { prompt: workflow, client_id: this.clientId }, signal });
      if (!res || typeof res.prompt_id !== 'string' || !res.prompt_id) throw new ComfyError('BAD_RESPONSE', 'ComfyUI 没有返回 prompt_id。');
      return { promptId: res.prompt_id, number: Number.isFinite(res.number) ? res.number : null, nodeErrors: res.node_errors || null };
    } catch (error: any) {
      if (error instanceof ComfyError && error.code === 'HTTP_ERROR' && error.status === 400) {
        const details = Array.isArray(error.details) ? error.details : [];
        const message = `ComfyUI 拒绝了工作流：${details.length ? details.join('；') : error.message}`;
        throw new ComfyError('COMFY_REJECTED', clipText(message, 1600), 400, details);
      }
      throw error;
    }
  }

  async history(promptId: string, signal?: AbortSignal) {
    if (!/^[A-Za-z0-9_.-]{1,160}$/.test(promptId)) throw new ComfyError('INVALID_PROMPT_ID', 'prompt_id 格式无效。');
    const res = await this.request(`/history/${encodeURIComponent(promptId)}`, { signal, timeoutMs: Math.min(this.timeoutMs, 15000) });
    if (!res || typeof res !== 'object') return null;
    // Standard ComfyUI keys history by prompt_id. Some proxies expose {prompt_id: entry} or {data: entry}.
    const entry = res[promptId] ?? res.data ?? res.history ?? null;
    if (!entry || typeof entry !== 'object') return null;
    if (entry.prompt_id && entry.prompt_id !== promptId) return null;
    return entry;
  }

  async comboOptions(classType: string, signal?: AbortSignal): Promise<any> {
    const cached = this.infoCache.get(classType);
    if (cached && this.now() < cached.expiresAt) return cached.value;
    if (cached) this.infoCache.delete(classType);
    try {
      const res = await this.request(`/object_info/${encodeURIComponent(classType)}`, { signal, timeoutMs: Math.min(this.timeoutMs, 20000), maxBytes: 8 * 1024 * 1024 });
      const def = res?.[classType];
      const value = def && typeof def === 'object' ? def : null;
      if (this.infoTtlMs > 0) this.infoCache.set(classType, { value, expiresAt: this.now() + this.infoTtlMs });
      return value;
    } catch (error) {
      // A failed lookup must never poison subsequent calls.
      this.infoCache.delete(classType);
      throw error;
    }
  }

  /** Drop cached node definitions without touching ComfyUI or any running job. */
  clearInfoCache() {
    const count = this.infoCache.size;
    this.infoCache.clear();
    return count;
  }

  /** Read combo choices used by a target, e.g. ResolutionSelector.aspect_ratio. */
  async choicesFor(classType: string, inputName: string, signal?: AbortSignal): Promise<string[]> {
    try {
      const def = await this.comboOptions(classType, signal);
      const spec = def?.input?.required?.[inputName] ?? def?.input?.optional?.[inputName];
      const first = Array.isArray(spec) ? spec[0] : null;
      return Array.isArray(first) && first.every((x: any) => typeof x === 'string') ? first : [];
    } catch { return []; }
  }

  async downloadToFile(entry: any, targetFile: string, maxBytes: number, signal?: AbortSignal) {
    const filename = entry?.filename, subfolder = entry?.subfolder ?? '', type = entry?.type ?? 'output';
    if (typeof filename !== 'string' || !filename || typeof subfolder !== 'string' || typeof type !== 'string') throw new ComfyError('BAD_OUTPUT', 'ComfyUI 输出条目缺少 filename/subfolder/type。');
    const qs = new URLSearchParams({ filename, subfolder, type }).toString();
    const headers: Record<string, string> = {};
    if (this.auth) headers.Authorization = this.auth;
    let res: any;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/view?${qs}`, { method: 'GET', headers, signal: joinedSignal(signal, Math.max(this.timeoutMs, 60000)), redirect: 'error' });
    } catch (error: any) {
      if (signal?.aborted) throw error;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new ComfyError('DOWNLOAD_TIMEOUT', '下载 ComfyUI 输出文件超时。');
      throw new ComfyError('DOWNLOAD_FAILED', '下载 ComfyUI 输出文件失败。');
    }
    if (!res.ok) throw new ComfyError('DOWNLOAD_FAILED', `下载 ComfyUI 输出文件失败（HTTP ${res.status}）。`, res.status);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > maxBytes) throw new ComfyError('ASSET_TOO_LARGE', `输出文件超过 ${Math.round(maxBytes / 1048576)} MiB 上限。`);
    if (!res.body) throw new ComfyError('DOWNLOAD_FAILED', 'ComfyUI 输出响应没有正文。');
    const handle = await fs.open(targetFile, 'wx');
    let total = 0;
    try {
      for await (const chunk of res.body as any) {
        const b = Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) throw new ComfyError('ASSET_TOO_LARGE', `输出文件超过 ${Math.round(maxBytes / 1048576)} MiB 上限。`);
        await handle.write(b);
      }
    } catch (error: any) {
      await handle.close().catch(() => {});
      await fs.rm(targetFile, { force: true }).catch(() => {});
      if (error instanceof ComfyError) throw error;
      throw new ComfyError('DOWNLOAD_FAILED', '保存 ComfyUI 输出文件时中断。');
    }
    await handle.close().catch(() => {});
    if (!total) { await fs.rm(targetFile, { force: true }).catch(() => {}); throw new ComfyError('EMPTY_OUTPUT', 'ComfyUI 输出文件为空。'); }
    return { bytes: total, mime: String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() };
  }
}
