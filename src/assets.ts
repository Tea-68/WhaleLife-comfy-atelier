import { promises as fs } from 'node:fs';
import path from 'node:path';
import { JsonState, ensureDir, isInside, newId, nowIso, safeJoin } from './storage.ts';
import { tailText, APP_ID } from './config.ts';

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo', '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/opus',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.bin': 'application/octet-stream',
};
const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v', '.ts']);
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const AUDIO_EXT = new Set(['.mp3', '.wav', '.ogg', '.flac', '.opus']);
const SAFE_HEADER_MIME = new Set([...Object.values(EXT_MIME)].filter((m) => /^(image|video|audio)\//.test(m) && !m.includes('svg')));

export function classifyOutput(filename: string, outputKey = '', headerMime = '') {
  const ext = path.extname(filename).toLowerCase();
  const header = String(headerMime || '').split(';')[0].trim().toLowerCase();
  const mime = EXT_MIME[ext] || (SAFE_HEADER_MIME.has(header) ? header : 'application/octet-stream');
  let kind = 'other';
  if (VIDEO_EXT.has(ext) || mime.startsWith('video/')) kind = 'video';
  else if (IMAGE_EXT.has(ext) || mime.startsWith('image/')) kind = 'image';
  else if (AUDIO_EXT.has(ext) || mime.startsWith('audio/')) kind = 'audio';
  else if (/^(gifs?|videos?)$/i.test(outputKey) && /\.(gif|webp)$/i.test(filename)) kind = 'video';
  // Never preserve an unrecognized remote extension (e.g. .svg/.html) in the stored filename.
  return { ext: ext && EXT_MIME[ext] ? ext : '.bin', mime, kind };
}

export class AssetStore {
  root: string;
  dir: string;
  state: JsonState;
  constructor(root: string) {
    this.root = root;
    this.dir = path.join(root, 'assets');
    this.state = new JsonState(path.join(root, 'assets-index.json'), { schemaVersion: 1, assets: [] as any[] });
  }
  async initialize() { await ensureDir(this.dir); await this.state.read(); }

  async list({ kind, workflowId, taskId, offset = 0, limit = 100, includeDeleted = false }: any = {}) {
    const state = await this.state.read();
    let items = Array.isArray(state.assets) ? state.assets : [];
    if (!includeDeleted) items = items.filter((a: any) => !a.deletedAt);
    if (kind && kind !== 'all') items = items.filter((a: any) => a.kind === kind);
    if (workflowId) items = items.filter((a: any) => a.workflowId === workflowId);
    if (taskId) items = items.filter((a: any) => a.taskId === taskId);
    items = [...items].sort((a: any, b: any) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const total = items.length;
    const off = Math.max(0, Number.isInteger(offset) ? offset : 0);
    const lim = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 100));
    return { total, items: items.slice(off, off + lim).map(publicAsset) };
  }

  async get(id: any) {
    if (typeof id !== 'string' || !/^asset_[a-f0-9]{16}$/.test(id)) return null;
    const state = await this.state.read();
    return (state.assets || []).find((a: any) => a.id === id && !a.deletedAt) || null;
  }

  findBySource(taskId: string, nodeId: string, outputKey: string, filename: string) {
    return this.state.read().then((s: any) => (s.assets || []).find((a: any) => !a.deletedAt && a.taskId === taskId && a.nodeId === nodeId && a.outputKey === outputKey && a.fileName === filename) || null);
  }

  async fileInfo(id: any) {
    const asset = await this.get(id);
    if (!asset) return null;
    const abs = safeJoin(this.dir, asset.storedFile);
    if (!isInside(this.dir, abs)) return null;
    try { const stat = await fs.stat(abs); if (!stat.isFile()) return null; return { asset, abs, size: stat.size }; } catch { return null; }
  }

  /**
   * Reserve a private stored path. The caller streams into it and then calls register().
   * Only plugin-generated job metadata reaches this method; no caller-supplied disk path is accepted.
   */
  async reserve(taskId: string, sourceFilename: string, hintMime = '') {
    if (!/^task_[a-f0-9]{12}$/.test(taskId)) throw new Error('任务 ID 无效。');
    const { ext, mime, kind } = classifyOutput(sourceFilename, '', hintMime);
    const id = newId('asset', 8);
    const rel = `${taskId}/${id}${ext}`;
    const abs = safeJoin(this.dir, rel);
    await ensureDir(path.dirname(abs));
    return { id, rel, abs, ext, mime, kind };
  }

  async register(reservation: any, meta: any, actualMime = '') {
    const normalizedActual = String(actualMime || '').split(';')[0].trim().toLowerCase();
    const mime = SAFE_HEADER_MIME.has(normalizedActual) ? normalizedActual : reservation.mime;
    const kind = classifyOutput(meta.fileName, meta.outputKey || '', mime).kind;
    const record: any = {
      id: reservation.id,
      taskId: meta.taskId,
      promptId: meta.promptId || null,
      workflowId: meta.workflowId,
      workflowName: tailText(meta.workflowName || '', 100),
      workflowKind: meta.workflowKind || 'image',
      kind,
      mime,
      fileName: tailText(meta.fileName || path.basename(reservation.rel), 180),
      storedFile: reservation.rel,
      size: meta.size,
      createdAt: nowIso(),
      nodeId: String(meta.nodeId || ''),
      outputKey: String(meta.outputKey || ''),
      subfolder: tailText(meta.subfolder || '', 240),
      comfyType: tailText(meta.comfyType || '', 40),
      prompt: typeof meta.prompt === 'string' ? meta.prompt : '',
      negativePrompt: typeof meta.negativePrompt === 'string' ? meta.negativePrompt : '',
      applied: meta.applied && typeof meta.applied === 'object' ? meta.applied : {},
    };
    await this.state.update((s) => { if (!Array.isArray(s.assets)) s.assets = []; s.assets.push(record); });
    return structuredClone(record);
  }

  async remove(id: any) {
    const asset = await this.get(id);
    if (!asset) return false;
    const abs = safeJoin(this.dir, asset.storedFile);
    await fs.rm(abs, { force: true });
    try { await fs.rmdir(path.dirname(abs)); } catch { /* non-empty or already removed */ }
    await this.state.update((s) => {
      const i = (s.assets || []).findIndex((a: any) => a.id === id);
      if (i >= 0) s.assets.splice(i, 1);
    });
    return true;
  }
}

export function publicAsset(a: any) {
  const base = `/plugins/${APP_ID}/api/asset-file?id=${encodeURIComponent(a.id)}`;
  return {
    id: a.id, taskId: a.taskId, promptId: a.promptId || null,
    workflowId: a.workflowId, workflowName: a.workflowName, workflowKind: a.workflowKind,
    kind: a.kind, mime: a.mime, fileName: a.fileName, size: a.size,
    createdAt: a.createdAt, nodeId: a.nodeId, outputKey: a.outputKey,
    prompt: a.prompt || '', negativePrompt: a.negativePrompt || '', applied: a.applied || {},
    url: base, downloadUrl: `${base}&download=1`,
  };
}

export function guessHeaderKind(mime: string): string {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return 'other';
}
