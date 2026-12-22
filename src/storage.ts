import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function newId(prefix: string, bytes = 8) {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export async function pathExists(p: string) {
  try { await fs.access(p); return true; } catch { return false; }
}

export async function ensureDir(p: string) {
  await fs.mkdir(p, { recursive: true });
}

/** Resolve a child and reject anything that escapes the supplied root. */
export function safeJoin(root: string, relative: string) {
  const rootAbs = path.resolve(root);
  const target = path.resolve(rootAbs, relative);
  const rel = path.relative(rootAbs, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Path escapes managed directory.');
  return target;
}

export function isInside(root: string, target: string) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function readJson<T = any>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch (error: any) {
    if (error?.code === 'ENOENT') return structuredClone(fallback);
    if (error instanceof SyntaxError) {
      // Keep a recovery copy so a damaged state file is never silently overwritten without evidence.
      try { await fs.copyFile(file, `${file}.corrupt-${Date.now()}`); } catch { /* best effort */ }
      return structuredClone(fallback);
    }
    throw error;
  }
}

export async function writeFileAtomic(file: string, data: string | Uint8Array) {
  await ensureDir(path.dirname(file));
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(temp, data);
  try {
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function writeJsonAtomic(file: string, value: any) {
  await writeFileAtomic(file, JSON.stringify(value, null, 2));
}

/** Serialize mutations of one state file inside this plugin process. */
export class JsonState<T = any> {
  file: string;
  fallback: T;
  private chain: Promise<any> = Promise.resolve();
  constructor(file: string, fallback: T) {
    this.file = file;
    this.fallback = fallback;
  }
  async read(): Promise<T> {
    return readJson(this.file, this.fallback);
  }
  update<R>(mutator: (state: T) => R | Promise<R>): Promise<R> {
    const run = async () => {
      const state = await this.read();
      const result = await mutator(state);
      await writeJsonAtomic(this.file, state);
      return result;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }
}

/**
 * Tiny shell-like argument splitter for an explicitly configured launch-argument
 * field. It never invokes a shell; it only separates already-trusted config text.
 */
export function splitArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  const chars = Array.from(String(input || ''));
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && (chars[i + 1] === '"' || chars[i + 1] === '\\')) { cur += chars[++i]; }
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (quote) throw new Error('启动参数里有未闭合的引号。');
  if (cur) out.push(cur);
  return out;
}
