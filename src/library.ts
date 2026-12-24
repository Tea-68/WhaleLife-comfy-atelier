import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  analyzeWorkflow, validateApiWorkflow, effectiveAdjustments, describeAnalysis,
  ANALYZER_VERSION, DEFAULT_ADJUSTMENTS, ADJUSTMENT_LABELS,
} from './workflow-analyzer.ts';
import { JsonState, ensureDir, isInside, newId, nowIso, pathExists, readJson, safeJoin, writeFileAtomic, writeJsonAtomic } from './storage.ts';
import { clipText } from './config.ts';

const SKILL_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv']);
const MAX_WORKFLOW_BYTES = 5 * 1024 * 1024;
const MAX_SKILL_FILES = 64;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_SKILL_TOTAL_BYTES = 1536 * 1024;

function sha256(data: any) { return createHash('sha256').update(data).digest('hex'); }
/** Deterministic JSON for duplicate detection only: object key order is irrelevant, array order is preserved. */
export function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => v === undefined ? 'null' : canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}
const TEMPLATE_FIELD_MAX = 16000;
export function normalizeTemplate(v: any, field = '模板'): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' || v.includes('\u0000')) throw new Error(`${field}必须是文本且不能包含 NUL 字符。`);
  const s = v.trim();
  if (s.length > TEMPLATE_FIELD_MAX) throw new Error(`${field}超过 ${TEMPLATE_FIELD_MAX} 字符上限。`);
  return s;
}
export function templateVariables(template: string): string[] {
  const names = new Set<string>();
  for (const m of String(template || '').matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,39})\s*\}\}/g)) names.add(m[1]);
  return [...names].sort();
}
export function renderPromptTemplate(template: string, varsInput: any): { text: string; used: string[] } {
  if (!template) { const e: any = new Error('这个工作流没有配置提示词模板。'); e.code = 'TEMPLATE_NOT_CONFIGURED'; throw e; }
  if (!varsInput || typeof varsInput !== 'object' || Array.isArray(varsInput)) { const e: any = new Error('template_vars 必须是变量名到文本或数字的对象。'); e.code = 'INVALID_TEMPLATE_VARS'; throw e; }
  const entries = Object.entries(varsInput);
  if (entries.length > 24) { const e: any = new Error('template_vars 最多 24 个变量。'); e.code = 'INVALID_TEMPLATE_VARS'; throw e; }
  const vars = new Map<string, string>();
  for (const [k, v] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/.test(k)) { const e: any = new Error(`模板变量名无效：${clipText(k, 50)}`); e.code = 'INVALID_TEMPLATE_VARS'; throw e; }
    if (typeof v !== 'string' && !(typeof v === 'number' && Number.isFinite(v))) { const e: any = new Error(`模板变量 ${k} 必须是文本或有限数字。`); e.code = 'INVALID_TEMPLATE_VARS'; throw e; }
    const text = String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim();
    if (!text || text.length > 4000) { const e: any = new Error(`模板变量 ${k} 不能为空且不能超过 4000 字符。`); e.code = 'INVALID_TEMPLATE_VARS'; throw e; }
    vars.set(k, text);
  }
  const used: string[] = [];
  const missing = new Set<string>();
  const text = template.replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,39})\s*\}\}/g, (_all: string, name: string) => {
    if (!vars.has(name)) { missing.add(name); return ''; }
    if (!used.includes(name)) used.push(name);
    return vars.get(name)!;
  });
  if (missing.size) { const e: any = new Error(`模板缺少变量：${[...missing].join('、')}。请传入 template_vars。`); e.code='TEMPLATE_VAR_MISSING'; throw e; }
  return { text, used };
}
function cleanName(v: any, fallback = '') {
  if (typeof v !== 'string') return fallback;
  const s = v.trim().replace(/[\u0000-\u001f]/g, '');
  return s ? s.slice(0, 100) : fallback;
}
function defaultNameFromFile(filename: any) {
  let s = typeof filename === 'string' ? filename : '';
  s = s.replace(/\\/g, '/').split('/').pop() || 'workflow';
  s = s.replace(/\.json$/i, '').trim();
  return cleanName(s, 'workflow');
}
function normalizeTriggers(input: any, fallbackName: string) {
  let list: any[];
  if (input === undefined || input === null) list = [fallbackName];
  else if (typeof input === 'string') list = input.split(/[,\n，、]+/);
  else if (Array.isArray(input)) list = input;
  else throw new Error('触发词必须是字符串数组或逗号分隔文本。');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim().replace(/[\u0000-\u001f]/g, ' ').slice(0, 64);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 30) break;
  }
  return out;
}

export function normalizeSkillPath(input: any, { stripCommonRoot = false } = {}) {
  if (typeof input !== 'string' || !input || input.length > 240) throw new Error('技能文件名无效。');
  let s = input.replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
  if (stripCommonRoot && s.includes('/')) {
    const parts = s.split('/');
    // Browser folder uploads often include the chosen folder as the first segment.
    if (!/^(SKILL\.md|README\.md|references?|agents?|assets?|scripts?)$/i.test(parts[0])) s = parts.slice(1).join('/');
  }
  const parts = s.split('/');
  if (!parts.length || parts.length > 8) throw new Error('技能文件路径层级过深。');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || /^[A-Za-z]:$/.test(part) || /[<>:"|?*\u0000-\u001f]/.test(part) || /[. ]$/.test(part)) throw new Error(`技能文件路径不安全：${input.slice(0, 80)}`);
    if (part.length > 100) throw new Error('技能文件名过长。');
  }
  const ext = path.extname(parts[parts.length - 1]).toLowerCase();
  if (!SKILL_EXTENSIONS.has(ext)) throw new Error(`技能包只接收文本文件（${[...SKILL_EXTENSIONS].join(' ')}）；${parts[parts.length - 1]} 不在白名单。`);
  return parts.join('/');
}

export class WorkflowLibrary {
  root: string;
  dir: string;
  state: JsonState;
  constructor(root: string) {
    this.root = root;
    this.dir = path.join(root, 'workflows');
    this.state = new JsonState(path.join(root, 'workflows-index.json'), { schemaVersion: 1, workflows: [] as any[] });
  }
  async initialize() { await ensureDir(this.dir); await this.state.read(); }

  private async normalizedList(): Promise<any[]> {
    const state = await this.state.read();
    let changed = false;
    const list = Array.isArray(state.workflows) ? state.workflows : [];
    for (const item of list) {
      if (!item?.analysis || item.analysis.analyzerVersion !== ANALYZER_VERSION) {
        try {
          const wf = await readJson(this.workflowPath(item.id), null);
          if (wf) {
            item.analysis = analyzeWorkflow(wf);
            item.adjustments = effectiveAdjustments(item.analysis, item.adjustments || {});
            changed = true;
          }
        } catch { /* a missing file is reported by reads */ }
      }
    }
    if (changed) await this.state.update((s) => { s.workflows = list; });
    return list;
  }

  async list({ includeDisabled = true } = {}) {
    const all = await this.normalizedList();
    return structuredClone(all.filter((w) => includeDisabled || w.enabled !== false));
  }

  async nameCounts() {
    const counts = new Map<string, number>();
    for (const w of await this.normalizedList()) {
      const key = String(w.name || '').trim().toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  }

  async get(idOrName: any): Promise<any | null> {
    if (typeof idOrName !== 'string' || !idOrName.trim()) return null;
    const key = idOrName.trim();
    const all = await this.normalizedList();
    return all.find((w) => w.id === key) || all.find((w) => w.name === key) || all.find((w) => w.name.toLowerCase() === key.toLowerCase()) || null;
  }

  workflowPath(id: string) {
    if (!/^wf_[a-f0-9]{10}$/.test(id)) throw new Error('工作流 ID 无效。');
    return path.join(this.dir, id, 'workflow.json');
  }
  skillDir(id: string) {
    if (!/^wf_[a-f0-9]{10}$/.test(id)) throw new Error('工作流 ID 无效。');
    return path.join(this.dir, id, 'skill');
  }
  async readWorkflow(id: string) {
    return readJson(this.workflowPath(id), null);
  }

  async importWorkflow(input: any) {
    let obj = input?.workflow;
    if (typeof obj === 'string') {
      if (Buffer.byteLength(obj, 'utf8') > MAX_WORKFLOW_BYTES) throw new Error('工作流 JSON 超过 5 MiB 上限。');
      try { obj = JSON.parse(obj); } catch { throw new Error('工作流文件不是合法 JSON。'); }
    }
    validateApiWorkflow(obj);
    const bytes = Buffer.byteLength(JSON.stringify(obj), 'utf8');
    if (bytes > MAX_WORKFLOW_BYTES) throw new Error('工作流 JSON 超过 5 MiB 上限。');
    const workflowHash = sha256(canonicalJson(obj));
    await this.initialize();
    const existing = await this.list();
    let duplicate: any = null;
    for (const w of existing) {
      if (w.workflowHash === workflowHash) { duplicate = w; break; }
      // Older records were hashed with JSON.stringify in their original key order.
      const stored = await this.readWorkflow(w.id).catch(() => null);
      if (stored && sha256(canonicalJson(stored)) === workflowHash) { duplicate = w; break; }
    }
    if (duplicate) { const e: any = new Error(`这份工作流已经导入过（${duplicate.name}）。`); e.code = 'DUPLICATE_WORKFLOW'; e.existingId = duplicate.id; throw e; }
    const analysis = analyzeWorkflow(obj);
    const filename = cleanName(String(input?.filename || 'workflow.json').replace(/\\/g, '/').split('/').pop(), 'workflow.json').slice(0, 120);
    const name = cleanName(input?.name, defaultNameFromFile(filename));
    const sameName = existing.find((w) => w.name.trim().toLowerCase() === name.toLowerCase());
    if (sameName) { const e: any = new Error(`已存在同名工作流「${sameName.name}」。请换一个名称，或先在列表里重命名旧工作流；不会自动覆盖。`); e.code = 'DUPLICATE_WORKFLOW_NAME'; e.existingId = sameName.id; throw e; }
    const promptTemplate = normalizeTemplate(input?.promptTemplate, '正向提示词模板');
    const negativeTemplate = normalizeTemplate(input?.negativeTemplate, '负向提示词模板');
    if (negativeTemplate && !analysis.negativePrimary) throw new Error('这个工作流没有可编辑的独立负向提示词入口，不能配置负向模板；正向模板仍可使用。');
    const now = nowIso();
    const record: any = {
      id: newId('wf', 5),
      name,
      originalFilename: filename,
      workflowHash,
      kind: input?.kind === 'video' ? 'video' : input?.kind === 'image' ? 'image' : analysis.kind,
      description: typeof input?.description === 'string' ? input.description.trim().slice(0, 4000) : '',
      triggers: normalizeTriggers(input?.triggers, name),
      enabled: input?.enabled !== false,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      skillUpdatedAt: null,
      promptTemplate,
      negativeTemplate,
      adjustments: effectiveAdjustments(analysis),
      analysis,
    };
    const folder = path.join(this.dir, record.id);
    await ensureDir(folder);
    await writeJsonAtomic(this.workflowPath(record.id), obj);
    try {
      await this.state.update((s) => { if (!Array.isArray(s.workflows)) s.workflows = []; s.workflows.push(record); });
    } catch (error) {
      await fs.rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return structuredClone(record);
  }

  async updateWorkflow(id: any, patchInput: any) {
    if (typeof id !== 'string') throw new Error('工作流 ID 无效。');
    const patch = patchInput && typeof patchInput === 'object' ? patchInput : {};
    const allowed = ['name', 'description', 'triggers', 'kind', 'enabled', 'adjustments', 'promptTemplate', 'negativeTemplate'];
    for (const k of Object.keys(patch)) if (!allowed.includes(k)) throw new Error(`不能修改工作流字段 ${k}。`);
    return this.state.update((s) => {
      const w = s.workflows.find((x: any) => x.id === id);
      if (!w) throw new Error('工作流不存在。');
      if (patch.name !== undefined) {
        const n = cleanName(patch.name); if (!n) throw new Error('工作流名称不能为空。');
        const clash = s.workflows.find((x: any) => x.id !== id && String(x.name || '').trim().toLowerCase() === n.toLowerCase());
        if (clash) throw new Error(`已存在同名工作流「${clash.name}」，请换一个名称。`);
        w.name = n;
      }
      if (patch.description !== undefined) {
        if (typeof patch.description !== 'string' || patch.description.length > 4000) throw new Error('工作流说明最长 4000 字符。');
        w.description = patch.description.trim();
      }
      if (patch.triggers !== undefined) w.triggers = normalizeTriggers(patch.triggers, w.name);
      if (patch.kind !== undefined) { if (!['image', 'video'].includes(patch.kind)) throw new Error('类型只能是 image 或 video。'); w.kind = patch.kind; }
      if (patch.enabled !== undefined) { if (typeof patch.enabled !== 'boolean') throw new Error('enabled 必须是布尔值。'); w.enabled = patch.enabled; }
      if (patch.adjustments !== undefined) {
        if (!patch.adjustments || typeof patch.adjustments !== 'object' || Array.isArray(patch.adjustments)) throw new Error('adjustments 必须是对象。');
        const next = effectiveAdjustments(w.analysis, w.adjustments);
        for (const [k, v] of Object.entries(patch.adjustments)) {
          if (!(k in DEFAULT_ADJUSTMENTS) || !w.analysis.available?.[k]) throw new Error(`这个工作流没有可开关的参数 ${k}。`);
          if (typeof v !== 'boolean') throw new Error('参数开关必须是布尔值。');
          next[k] = v;
        }
        w.adjustments = next;
      }
      if (patch.promptTemplate !== undefined) w.promptTemplate = normalizeTemplate(patch.promptTemplate, '正向提示词模板');
      if (patch.negativeTemplate !== undefined) {
        const nextNegative = normalizeTemplate(patch.negativeTemplate, '负向提示词模板');
        if (nextNegative && !w.analysis.negativePrimary) throw new Error('这个工作流没有可编辑的独立负向提示词入口，不能保存负向模板；请留空负向模板，仅使用正向模板或自由 prompt。');
        w.negativeTemplate = nextNegative;
      }
      w.revision = (w.revision || 1) + 1;
      w.updatedAt = nowIso();
      return structuredClone(w);
    });
  }

  async deleteWorkflow(id: any) {
    if (typeof id !== 'string') throw new Error('工作流 ID 无效。');
    const removed = await this.state.update((s) => {
      const i = s.workflows.findIndex((x: any) => x.id === id);
      if (i < 0) return false;
      s.workflows.splice(i, 1);
      return true;
    });
    if (removed) await fs.rm(path.join(this.dir, id), { recursive: true, force: true });
    return removed;
  }

  async skillFiles(id: string) {
    const dir = this.skillDir(id);
    if (!(await pathExists(dir))) return [];
    const out: string[] = [];
    async function walk(cur: string, rel: string) {
      for (const ent of await fs.readdir(cur, { withFileTypes: true })) {
        const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) await walk(path.join(cur, ent.name), nextRel);
        else if (ent.isFile()) out.push(nextRel.replace(/\\/g, '/'));
      }
    }
    await walk(dir, '');
    return out.sort((a, b) => a.localeCompare(b));
  }

  async skillRevision(id: string) {
    const files = await this.skillFiles(id);
    if (!files.length) return null;
    const hash = createHash('sha256');
    hash.update(`skill-v1\0${id}\0`);
    for (const f of files) {
      const safe = normalizeSkillPath(f);
      const bytes = await fs.readFile(safeJoin(this.skillDir(id), safe));
      hash.update(`${f}\0${bytes.length}\0`); hash.update(bytes); hash.update('\0');
    }
    return hash.digest('hex');
  }

  async readSkill(id: string, requestedFile?: string, maxChars = 12000) {
    const files = await this.skillFiles(id);
    const token = await this.skillRevision(id);
    if (!files.length) return { files: [], file: null, content: '', chars: 0, truncated: false, skillToken: null, hasSkill: false };
    const main = files.find((f) => f.toLowerCase() === 'skill.md') || files.find((f) => f.toLowerCase() === 'readme.md') || files.find((f) => /\.(md|markdown|txt)$/i.test(f)) || files[0];
    let file = main;
    if (requestedFile !== undefined && requestedFile !== null && requestedFile !== '') {
      const wanted = normalizeSkillPath(requestedFile);
      const found = files.find((f) => f.toLowerCase() === wanted.toLowerCase());
      if (!found) { const e: any = new Error(`技能包里没有文件 ${wanted}。可用：${files.join(', ')}`); e.code = 'SKILL_FILE_NOT_FOUND'; throw e; }
      file = found;
    }
    const raw = await fs.readFile(safeJoin(this.skillDir(id), normalizeSkillPath(file)), 'utf8');
    const limit = Math.max(1000, Math.min(300000, Number.isInteger(maxChars) ? maxChars : 12000));
    const points = Array.from(raw);
    const truncated = points.length > limit;
    let content = raw;
    if (truncated) {
      if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
        let count = 0; const parts: string[] = [];
        for (const segment of new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(raw)) {
          const len = Array.from(segment.segment).length;
          if (count + len > limit) break;
          parts.push(segment.segment); count += len;
        }
        content = parts.join('');
      } else content = points.slice(0, limit).join('');
    }
    return { files, file, content, chars: points.length, truncated, skillToken: token, hasSkill: true };
  }

  async saveMainSkill(id: any, content: any) {
    const w = await this.get(id);
    if (!w) throw new Error('工作流不存在。');
    if (typeof content !== 'string' || !content.trim()) throw new Error('SKILL.md 内容不能为空；要移除技能包请使用删除。');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_SKILL_FILE_BYTES) throw new Error('SKILL.md 超过 256 KiB 上限。');
    if (content.includes('\u0000')) throw new Error('SKILL.md 含有二进制 NUL 字符。');
    await this.importSkillPack(id, [{ path: 'SKILL.md', content }], { mode: 'merge' });
    return this.state.update((s) => { const item = s.workflows.find((x: any) => x.id === w.id); if (item) item.skillUpdatedAt = nowIso(); });
  }

  async importSkillPack(id: any, filesInput: any, { mode = 'replace' } = {}) {
    const w = await this.get(id);
    if (!w) throw new Error('工作流不存在。');
    if (!Array.isArray(filesInput) || !filesInput.length || filesInput.length > MAX_SKILL_FILES) throw new Error(`技能包需要 1–${MAX_SKILL_FILES} 个文本文件。`);
    const canonical: { path: string; content: string }[] = [];
    let total = 0;
    const seen = new Set<string>();
    for (const item of filesInput) {
      const rel = normalizeSkillPath(item?.path);
      const lower = rel.toLowerCase();
      if (seen.has(lower)) throw new Error(`技能包内存在重名文件：${rel}`);
      seen.add(lower);
      if (typeof item.content !== 'string' || item.content.includes('\u0000')) throw new Error(`${rel} 不是有效的 UTF-8 文本。`);
      const bytes = Buffer.byteLength(item.content, 'utf8');
      if (bytes > MAX_SKILL_FILE_BYTES) throw new Error(`${rel} 超过单文件 256 KiB 上限。`);
      total += bytes;
      if (total > MAX_SKILL_TOTAL_BYTES) throw new Error('技能包总大小超过 1.5 MiB 上限。');
      canonical.push({ path: rel, content: item.content });
    }
    const dir = this.skillDir(w.id);
    if (mode === 'replace') { await fs.rm(dir, { recursive: true, force: true }); await ensureDir(dir); }
    await ensureDir(dir);
    const oldFiles = await this.skillFiles(w.id);
    const preserveMain = mode === 'merge' && oldFiles.some((f) => f.toLowerCase() === 'skill.md') && !canonical.some((f) => f.path.toLowerCase() === 'skill.md');
    if (mode === 'merge' && !preserveMain) {
      // saveMainSkill uses merge only to avoid deleting reference files that came with a pack.
      await ensureDir(dir);
    }
    for (const f of canonical) {
      const dest = safeJoin(dir, f.path);
      if (!isInside(dir, dest)) throw new Error('技能文件路径越界。');
      await writeFileAtomic(dest, f.content);
    }
    const skillUpdatedAt = nowIso();
    await this.state.update((s) => { const item = s.workflows.find((x: any) => x.id === w.id); if (item) { item.skillUpdatedAt = skillUpdatedAt; item.revision = (item.revision || 1) + 1; item.updatedAt = skillUpdatedAt; } });
    const files = await this.skillFiles(w.id);
    return { id: w.id, files, skillToken: await this.skillRevision(w.id), skillUpdatedAt };
  }

  async deleteSkill(id: any) {
    const w = await this.get(id);
    if (!w) throw new Error('工作流不存在。');
    await fs.rm(this.skillDir(w.id), { recursive: true, force: true });
    await this.state.update((s) => { const item = s.workflows.find((x: any) => x.id === w.id); if (item) { item.skillUpdatedAt = null; item.revision = (item.revision || 1) + 1; item.updatedAt = nowIso(); } });
    return true;
  }
}

/** Safe metadata for the browser and model tools. Original prompt strings are not leaked here. */
export function publicWorkflow(record: any, skill: any = null, duplicateNameCount = 1) {
  const a = record.analysis;
  const available = Object.keys(DEFAULT_ADJUSTMENTS).filter((k) => a.available?.[k]).map((k) => ({ key: k, label: (ADJUSTMENT_LABELS as any)[k], enabled: Boolean(record.adjustments?.[k]) }));
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    description: record.description || '',
    triggers: record.triggers || [],
    enabled: record.enabled !== false,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    originalFilename: record.originalFilename,
    revision: record.revision,
    analysis: {
      kind: a.kind,
      nodeCount: a.nodeCount,
      promptAvailable: Boolean(a.positivePrimary),
      negativeAvailable: Boolean(a.negativePrimary),
      available,
      warnings: a.warnings || [],
      outputs: a.outputs || [],
    },
    analysisSummary: describeAnalysis(a),
    hasSkill: Boolean(skill?.files?.length),
    duplicateNameCount,
    ...(duplicateNameCount > 1 ? { duplicateNameWarning: '存在历史同名工作流；按名称调用可能有歧义，请优先用 id 或手动重命名其中一个。' } : {}),
    skillFiles: skill?.files || [],
    skillUpdatedAt: record.skillUpdatedAt || null,
    promptTemplate: record.promptTemplate || '',
    negativeTemplate: record.negativeTemplate || '',
  };
}
