/**
 * API-format workflow inspector and safe common-parameter editor.
 *
 * Design goals:
 *  - Never guess executable control flow. Only literal widget inputs of well-known
 *    classes are made editable; uncommon/custom node internals stay untouched.
 *  - Work on a deep copy so the imported workflow remains reproducible.
 *  - Report unavailable/disabled parameters instead of silently ignoring them.
 */

export const ANALYZER_VERSION = 2;

export const DEFAULT_ADJUSTMENTS = Object.freeze({
  negative_prompt: true,
  steps: true,
  cfg: true,
  denoise: false,
  seed: true,
  sampler: false,
  scheduler: false,
  width: true,
  height: true,
  aspect_ratio: true,
  megapixels: true,
  batch: true,
  frames: true,
});

export const ADJUSTMENT_LABELS = Object.freeze({
  negative_prompt: '负面提示词',
  steps: '采样步数',
  cfg: 'CFG 引导强度',
  denoise: '降噪幅度',
  seed: '随机种子',
  sampler: '采样器',
  scheduler: '调度器',
  width: '宽度',
  height: '高度',
  aspect_ratio: '画幅比例',
  megapixels: '百万像素',
  batch: '批量张数',
  frames: '视频帧数',
});

export const CANONICAL_OVERRIDE_KEYS = Object.freeze([
  'prompt', 'negative_prompt', 'steps', 'cfg', 'denoise', 'seed', 'sampler',
  'scheduler', 'width', 'height', 'aspect_ratio', 'megapixels', 'batch', 'frames',
]);

export class OverrideError extends Error {
  code: string;
  details: any;
  constructor(code: string, message: string, details: any = undefined) {
    super(message);
    this.name = 'OverrideError';
    this.code = code;
    this.details = details;
  }
}

const isObject = (v: any) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLink = (v: any) => Array.isArray(v) && v.length === 2 && (typeof v[0] === 'string' || typeof v[0] === 'number') && Number.isInteger(v[1]);
const strLink = (v: any) => String(v[0]);
const titleOf = (node: any) => typeof node?._meta?.title === 'string' && node._meta.title.trim() ? node._meta.title.trim() : '';

export function validateApiWorkflow(value: any) {
  if (!isObject(value)) throw new Error('工作流必须是 JSON 对象。');
  if (Array.isArray(value.nodes)) throw new Error('这是 ComfyUI 画布格式，不是 API 格式。请在 ComfyUI 使用导出 API / Save (API Format)。');
  const entries = Object.entries(value);
  if (!entries.length) throw new Error('工作流 JSON 是空的。');
  if (entries.length > 10000) throw new Error('工作流节点过多（上限 10000）。');
  if (Object.keys(value).some((k) => ['prompt', 'workflow', 'extra_data'].includes(k) && isObject(value[k]) && !value[k].class_type)) {
    throw new Error('工作流看起来是导出包装对象；请直接导入节点表本身（顶层为节点 ID → 节点对象）。');
  }
  for (const [id, node] of entries as [string, any][]) {
    if (!id || id.length > 128 || /[\u0000-\u001f]/.test(id)) throw new Error('工作流包含无效节点 ID。');
    if (!isObject(node) || typeof node.class_type !== 'string' || !node.class_type.trim() || node.class_type.length > 256) {
      throw new Error(`节点 ${id.slice(0, 40)} 缺少有效的 class_type，不是 API 格式。`);
    }
    if (!isObject(node.inputs)) throw new Error(`节点 ${id.slice(0, 40)} 缺少 inputs 对象。`);
  }
  return value;
}

export function guessWorkflowKind(workflow: any) {
  const classes = Object.values(workflow).map((n: any) => String(n.class_type));
  if (classes.some((c) => /^(SaveVideo|SaveWEBM|SaveAnimatedWEBM|SaveAnimatedWEBP|VHS_VideoCombine|SaveVideoUI)$/i.test(c))) return 'video';
  if (classes.some((c) => /^(SaveImage|PreviewImage|SaveAudio|SaveAnimatedPNG)$/i.test(c))) return 'image';
  return 'image';
}

function target(nodeId: string, node: any, key: string, value: any) {
  return {
    nodeId,
    key,
    value,
    classType: node.class_type,
    title: titleOf(node) || node.class_type,
    label: `${titleOf(node) || node.class_type} #${nodeId}.${key}`,
  };
}

/** Known unified conditioning nodes whose text input is the actual user prompt (not a control field). */
const CONDITIONING_PROMPT_INPUTS: Record<string, string[]> = Object.freeze({
  minimaxh3unified: ['prompt'],
});

/** Find literal string leaves feeding a text encoder's text input. Empty literals are valid editable placeholders. */
function gatherTextFromProducer(workflow: any, nodeId: string, visited: Set<string>): any[] {
  const key = `p:${nodeId}`;
  if (visited.has(key)) return [];
  visited.add(key);
  const node = workflow[nodeId];
  if (!node) return [];
  const cls = String(node.class_type);
  const inputs = node.inputs || {};
  const out: any[] = [];
  if (/ConditioningZeroOut/i.test(cls)) return out;
  for (const [k, v] of Object.entries(inputs)) {
    if (typeof v === 'string' && /^(value|text|string|prompt|positive_prompt|positive|negative_prompt|negative|prefix|suffix|string_\d+|text_\d+|.*_text)$/i.test(k)) {
      out.push(target(nodeId, node, k, v));
    } else if (isLink(v) && /^(value|text|string|prompt|positive_prompt|positive|negative|string_\d+|text_\d+|.*_text|conditioning.*)$/i.test(k)) {
      out.push(...gatherTextFromProducer(workflow, strLink(v), visited));
    }
  }
  return out;
}

/** Follow conditioning links until CLIP/text encoder leaves are found. */
function gatherConditioningText(workflow: any, nodeId: string, visited: Set<string>): any[] {
  const key = `c:${nodeId}`;
  if (visited.has(key)) return [];
  visited.add(key);
  const node = workflow[nodeId];
  if (!node) return [];
  const cls = String(node.class_type);
  const inputs = node.inputs || {};
  const out: any[] = [];
  if (/ConditioningZeroOut/i.test(cls)) return out;
  const encoder = /CLIPTextEncode|TextEncode|EncoderText|PromptEncode/i.test(cls);
  if (encoder) {
    for (const [k, v] of Object.entries(inputs)) {
      if (!/^(text|text_g|text_l|prompt|positive_prompt|negative_prompt)$/i.test(k)) continue;
      if (typeof v === 'string') out.push(target(nodeId, node, k, v));
      else if (isLink(v)) out.push(...gatherTextFromProducer(workflow, strLink(v), visited));
    }
    return out;
  }
  // Unified multi-modal conditioners often take prompt through a linked plain-text node
  // rather than producing a CLIP conditioning themselves. Only explicitly known adapters
  // are followed; arbitrary custom fields are never guessed as prompts.
  const adapterKeys = CONDITIONING_PROMPT_INPUTS[cls.toLowerCase()];
  if (adapterKeys) {
    for (const k of adapterKeys) {
      const v = inputs[k];
      if (typeof v === 'string') out.push(target(nodeId, node, k, v));
      else if (isLink(v)) out.push(...gatherTextFromProducer(workflow, strLink(v), visited));
    }
    return out;
  }
  // Some custom encoders expose only a "text" widget and a non-standard class name.
  if (typeof inputs.text === 'string' && inputs.text.trim() && !inputs.positive && !inputs.negative) {
    out.push(target(nodeId, node, 'text', inputs.text));
    return out;
  }
  for (const [k, v] of Object.entries(inputs)) {
    if (isLink(v) && /(condition|positive|negative|^text$|^prompt$)/i.test(k)) {
      out.push(...gatherConditioningText(workflow, strLink(v), visited));
    }
  }
  return out;
}

function dedupeTargets(list: any[]) {
  const seen = new Set<string>();
  return list.filter((t) => { const k = `${t.nodeId}\u0000${t.key}`; if (seen.has(k)) return false; seen.add(k); return true; }).map((t) => ({ ...t, chars: typeof t.value === 'string' ? t.value.length : 0 }));
}

function resolveNumericInput(workflow: any, nodeId: string, key: string, { primitiveOnly = false }: any = {}) {
  const node = workflow[nodeId];
  if (!node) return null;
  const v = node.inputs?.[key];
  if (typeof v === 'number' && Number.isFinite(v)) return { nodeId, key, value: v };
  if (!isLink(v)) return null;
  const up = workflow[strLink(v)];
  if (!up) return null;
  if (primitiveOnly && !/^(Primitive(?:Int|Float|Number)|INTConstant|FLOATConstant)$/i.test(String(up.class_type))) return null;
  const ui = up.inputs || {};
  for (const k of [key, 'value', 'int', 'number', 'width', 'height']) {
    if (typeof ui[k] === 'number' && Number.isFinite(ui[k])) return { nodeId: strLink(v), key: k, value: ui[k] };
  }
  return null;
}

function addResolved(workflow: any, buckets: any, category: string, nodeId: string, key: string, opts: any = {}) {
  const r = resolveNumericInput(workflow, nodeId, key, opts);
  if (!r) return false;
  const node = workflow[r.nodeId];
  // The upstream primitive may be shared by several nodes; dedupe later by node/key.
  buckets[category].push(target(r.nodeId, node, r.key, r.value));
  return true;
}

export function analyzeWorkflow(workflow: any) {
  validateApiWorkflow(workflow);
  const buckets: Record<string, any[]> = {};
  for (const key of Object.keys(DEFAULT_ADJUSTMENTS)) buckets[key] = [];
  const positives: any[] = [];
  const negatives: any[] = [];
  const warnings: string[] = [];
  const outputs: any[] = [];
  let foundSampler = false;

  for (const [nodeId, rawNode] of Object.entries(workflow) as [string, any][]) {
    const node = rawNode;
    const cls = String(node.class_type);
    const inputs = node.inputs || {};
    const c = cls.toLowerCase();

    if (CONDITIONING_PROMPT_INPUTS[c] && typeof inputs.media_state === 'string') {
      warnings.push(`节点 #${nodeId}（${cls}）还带有模型专用的媒体状态（media_state）；插件只改写已确认的提示词，不会替换或修复其中引用的参考素材。若缺少参考文件，请先在 ComfyUI 中补齐素材并重新导出 API 工作流。`);
    }
    const customSampler = c === 'samplercustom' || c === 'samplercustomadvanced';
    if ((/^ksampler/.test(c) && c !== 'ksamplerselect') || customSampler) {
      foundSampler = true;
      let positive = inputs.positive ?? inputs.conditioning;
      const negative = inputs.negative;
      // SamplerCustom/SamplerCustomAdvanced route conditioning through a guider node.
      // Follow only the standard BasicGuider adapter used by unified audio/video models.
      if (customSampler && isLink(inputs.guider)) {
        const guider = workflow[strLink(inputs.guider)];
        if (guider && /^BasicGuider$/i.test(String(guider.class_type)) && !isLink(positive) && isLink(guider.inputs?.conditioning)) {
          positive = guider.inputs.conditioning;
        }
      }
      if (isLink(positive)) positives.push(...gatherConditioningText(workflow, strLink(positive), new Set()));
      if (isLink(negative)) negatives.push(...gatherConditioningText(workflow, strLink(negative), new Set()));
      if (!customSampler) {
        let partial = false;
        if (c === 'ksampleradvanced') {
          const start = typeof inputs.start_at_step === 'number' ? inputs.start_at_step : 0;
          const end = typeof inputs.end_at_step === 'number' ? inputs.end_at_step : Number.MAX_SAFE_INTEGER;
          const total = typeof inputs.steps === 'number' ? inputs.steps : 0;
          partial = start > 0 || (total > 0 && end < total);
        }
        if (!partial) {
          // Literal values and simple numeric Primitive* constants are both unambiguous.
          for (const key of ['steps', 'cfg', 'denoise']) addResolved(workflow, buckets, key, nodeId, key, { primitiveOnly: true });
          for (const key of ['sampler_name', 'scheduler']) {
            if (typeof inputs[key] === 'string' && inputs[key].trim()) buckets[key === 'sampler_name' ? 'sampler' : 'scheduler'].push(target(nodeId, node, key, inputs[key]));
          }
        } else {
          warnings.push(`节点 #${nodeId}（${cls}）只处理采样区间的一部分，步数/CFG/降噪等保持原值；仅开放随机种子。`);
        }
      } else {
        // Standard helper nodes used by ComfyUI's custom-sampling templates. Only their
        // named widgets are exposed; arbitrary custom guider internals stay fixed.
        for (const [inputKey, expected, fields] of [
          ['noise', /^RandomNoise$/i, { seed: ['noise_seed'] }],
          ['sampler', /^KSamplerSelect$/i, { sampler: ['sampler_name'] }],
          ['sigmas', /^BasicScheduler$/i, { steps: ['steps'], denoise: ['denoise'], scheduler: ['scheduler'] }],
        ] as [string, RegExp, Record<string, string[]>][]) {
          if (!isLink(inputs[inputKey])) continue;
          const helperId = strLink(inputs[inputKey]);
          const helper = workflow[helperId];
          if (!helper || !expected.test(String(helper.class_type))) continue;
          for (const [category, keys] of Object.entries(fields)) {
            for (const key of keys) {
              const v = helper.inputs?.[key];
              if (category === 'seed' && typeof v === 'number' && Number.isInteger(v)) buckets.seed.push(target(helperId, helper, key, v));
              else if (category === 'steps' && typeof v === 'number' && Number.isFinite(v)) buckets.steps.push(target(helperId, helper, key, v));
              else if (category === 'denoise' && typeof v === 'number' && Number.isFinite(v)) buckets.denoise.push(target(helperId, helper, key, v));
              else if ((category === 'sampler' || category === 'scheduler') && typeof v === 'string' && v.trim()) buckets[category].push(target(helperId, helper, key, v));
            }
          }
        }
        warnings.push(`节点 #${nodeId}（${cls}）是自定义采样流程，CFG 等未确认的引导参数保持原值；仅开放 RandomNoise、KSamplerSelect、BasicScheduler 等标准辅助节点的同名参数。`);
      }
      // Direct seeds on KSampler/KSamplerAdvanced, or linked numeric constants, stay editable.
      for (const key of ['seed', 'noise_seed']) {
        const raw = inputs[key];
        if (typeof raw === 'number' && Number.isInteger(raw)) buckets.seed.push(target(nodeId, node, key, raw));
        else if (!customSampler && isLink(raw)) {
          const r = resolveNumericInput(workflow, nodeId, key, { primitiveOnly: true });
          if (r && Number.isInteger(r.value)) buckets.seed.push(target(r.nodeId, workflow[r.nodeId], r.key, r.value));
        }
      }
    }

    const outputClass = /^(SaveImage|PreviewImage|SaveVideo|SaveWEBM|SaveAnimatedWEBM|SaveAnimatedWEBP|SaveAudio|SaveAnimatedPNG|VHS_VideoCombine|SaveVideoUI)$/i.test(cls);
    if (outputClass) outputs.push({ nodeId, classType: cls, title: titleOf(node) || cls });

    // Resolution control widgets belong to selectors, not samplers.
    const isResolutionSelector = /Resolution|AspectRatio/i.test(cls) || (typeof inputs.aspect_ratio === 'string' && typeof inputs.megapixels === 'number');
    if (isResolutionSelector) {
      if (typeof inputs.aspect_ratio === 'string' && inputs.aspect_ratio.trim()) buckets.aspect_ratio.push(target(nodeId, node, 'aspect_ratio', inputs.aspect_ratio));
      if (typeof inputs.megapixels === 'number' && Number.isFinite(inputs.megapixels)) buckets.megapixels.push(target(nodeId, node, 'megapixels', inputs.megapixels));
    }

    // Only latent generators get resolution edits; upscalers and output nodes stay untouched.
    if (/^(Empty|SD3Latent|StableCascade)/i.test(cls) || /LatentImage$/i.test(cls)) {
      if (typeof inputs.width === 'number' || isLink(inputs.width)) addResolved(workflow, buckets, 'width', nodeId, 'width');
      if (typeof inputs.height === 'number' || isLink(inputs.height)) addResolved(workflow, buckets, 'height', nodeId, 'height');
      if (typeof inputs.batch_size === 'number' || isLink(inputs.batch_size)) addResolved(workflow, buckets, 'batch', nodeId, 'batch_size');
      for (const key of ['length', 'frame_count', 'frames', 'num_frames', 'video_frames']) {
        if (typeof inputs[key] === 'number' || isLink(inputs[key])) addResolved(workflow, buckets, 'frames', nodeId, key);
      }
    }
  }

  // Text sources reachable through a zero-out are not a user-editable negative prompt.
  const pos = dedupeTargets(positives);
  const neg = dedupeTargets(negatives);
  const posKeys = new Set(pos.map((x) => `${x.nodeId}\u0000${x.key}`));
  buckets.negative_prompt = neg.filter((x) => !posKeys.has(`${x.nodeId}\u0000${x.key}`));
  for (const k of Object.keys(buckets)) buckets[k] = dedupeTargets(buckets[k]);

  if (!foundSampler) warnings.push('没有发现标准 KSampler 节点；工作流可能是自定义管线，提示词和采样参数不会自动改写。');
  if (!pos.length) warnings.push('没有追踪到正向文本编码输入；可能需要把自定义文本节点换成标准 CLIPTextEncode，或由技能提示词在工作流内部处理。');
  if (!outputs.length) warnings.push('没有发现标准 SaveImage/SaveVideo 输出节点；仍可运行工作流，但资产可能无法自动归档。');
  if (!buckets.width.length && !buckets.height.length && !buckets.aspect_ratio.length) warnings.push('没有发现可自动修改的宽高或画幅选择器。');

  const positivePrimary = [...pos].sort((a, b) => b.chars - a.chars || a.nodeId.localeCompare(b.nodeId))[0] || null;
  const negativePrimary = [...buckets.negative_prompt].sort((a, b) => b.chars - a.chars || a.nodeId.localeCompare(b.nodeId))[0] || null;

  const available: Record<string, boolean> = { prompt: Boolean(positivePrimary) };
  for (const k of Object.keys(DEFAULT_ADJUSTMENTS)) available[k] = Boolean(buckets[k]?.length);
  return {
    analyzerVersion: ANALYZER_VERSION,
    kind: guessWorkflowKind(workflow),
    nodeCount: Object.keys(workflow).length,
    outputs,
    positives: pos,
    negatives: buckets.negative_prompt,
    positivePrimary,
    negativePrimary,
    targets: buckets,
    available,
    warnings,
  };
}

/** Fill gaps with conservative defaults; stored choices only apply to existing categories. */
export function effectiveAdjustments(analysis: any, stored: any = {}) {
  const out: Record<string, boolean> = {};
  for (const key of Object.keys(DEFAULT_ADJUSTMENTS)) {
    if (!analysis.available?.[key]) continue;
    out[key] = typeof stored?.[key] === 'boolean' ? stored[key] : (DEFAULT_ADJUSTMENTS as any)[key];
  }
  return out;
}

function intInRange(value: any, min: number, max: number, label: string) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new OverrideError('INVALID_VALUE', `${label} 必须是 ${min}–${max} 的整数，收到 ${JSON.stringify(value)}。`);
  }
  return value;
}
function floatInRange(value: any, min: number, max: number, label: string) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new OverrideError('INVALID_VALUE', `${label} 必须是 ${min}–${max} 之间的数字，收到 ${JSON.stringify(value)}。`);
  }
  return value;
}

function canonicalRatio(input: string) {
  const m = input.match(/(\d+(?:\.\d+)?)\s*[:：xX×/]\s*(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const strip = (s: string) => s.replace(/^0+(?=\d)/, '').replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1');
  const a = Number(m[1]), b = Number(m[2]);
  if (!(a > 0 && b > 0)) return null;
  // Preserve common ratios; reduce only when the relationship is exact.
  const simple: Record<string, string> = { '2:1': '2:1', '21:9': '21:9', '16:9': '16:9', '9:16': '9:16', '4:3': '4:3', '3:4': '3:4', '3:2': '3:2', '2:3': '2:3', '1:1': '1:1', '5:4': '5:4', '4:5': '4:5' };
  const rawA = strip(m[1]), rawB = strip(m[2]);
  const raw = `${rawA}:${rawB}`;
  if (simple[raw]) return simple[raw];
  // Scale equivalents such as 32:18 → 16:9.
  for (const key of ['16:9', '9:16', '21:9', '9:21', '4:3', '3:4', '3:2', '2:3', '1:1', '5:4', '4:5']) {
    const [x, y] = key.split(':').map(Number);
    if (a / b === x / y) return key;
  }
  return raw;
}

/** Map natural-language or numeric requests to the exact combo option of a node. */
export function resolveAspectChoice(input: any, choices: string[] = [], current = '') {
  if (typeof input !== 'string' || !input.trim() || input.length > 100) throw new OverrideError('INVALID_VALUE', 'aspect_ratio 必须是非空字符串，例如 "16:9"、"portrait" 或节点里的完整选项。');
  const s = input.trim();
  const options = Array.isArray(choices) ? choices.filter((x) => typeof x === 'string') : [];
  if (!options.length) {
    if (s === current) return current;
    throw new OverrideError('ASPECT_OPTIONS_UNAVAILABLE', '无法从 ComfyUI 取得这个画幅选择器的可选项；请先确认节点可用，或直接设置 width/height。');
  }
  const exact = options.find((x) => x.toLowerCase() === s.toLowerCase());
  if (exact) return exact;
  let ratio = canonicalRatio(s);
  if (!ratio) {
    if (/portrait|vertical|竖|手机|长图|海报/i.test(s)) ratio = '9:16';
    else if (/square|方|头像|图标/i.test(s)) ratio = '1:1';
    else if (/ultra.?wide|超宽|带鱼/i.test(s)) ratio = '21:9';
    else if (/landscape|horizontal|横|宽屏|桌面/i.test(s)) ratio = '16:9';
  }
  if (!ratio) throw new OverrideError('INVALID_VALUE', `无法理解画幅 "${s}"。可用值：${options.slice(0, 16).join('、')}`);
  const find = options.find((o) => canonicalRatio(o) === ratio);
  if (find) return find;
  // Friendly fallback for selectors that name orientations rather than ratios.
  if (ratio === '9:16') {
    const p = options.find((o) => /portrait|vertical|竖/i.test(o));
    if (p) return p;
  }
  if (ratio === '16:9') {
    const l = options.find((o) => /landscape|widescreen|horizontal|横/i.test(o));
    if (l) return l;
  }
  if (ratio === '1:1') {
    const q = options.find((o) => /square|1\s*[:：]\s*1|正方/i.test(o));
    if (q) return q;
  }
  throw new OverrideError('INVALID_VALUE', `该节点不支持画幅 ${ratio}（${s}）。可选：${options.slice(0, 20).join('、')}`);
}

function setTargets(workflow: any, targets: any[], value: any) {
  for (const t of targets) workflow[t.nodeId].inputs[t.key] = value;
}

function randomSafeSeed(randomInt: (n: number) => number) {
  // 48 bits stay exactly representable in JSON/JavaScript and are accepted by ComfyUI samplers.
  const hi = randomInt(0xffff + 1);
  const lo = randomInt(0xffffffff + 1);
  return hi * 0x100000000 + lo;
}

/**
 * Apply only explicitly requested changes plus optional automatic seed randomization.
 * `options.enabled` is the effective per-workflow toggle map.
 */
export function applyWorkflowOverrides(workflowInput: any, analysis: any, changesInput: any, options: any = {}) {
  const workflow = structuredClone(workflowInput);
  const changes = isObject(changesInput) ? changesInput : {};
  const enabled = options.enabled || {};
  const choices = isObject(options.choices) ? options.choices : {};
  const maxBatch = Number.isInteger(options.maxBatch) ? options.maxBatch : 8;
  const randomInt = typeof options.randomInt === 'function' ? options.randomInt : (n: number) => Math.floor(Math.random() * n);
  const applied: Record<string, any> = {};
  const requested: Record<string, any> = {};
  const warnings: string[] = [];

  for (const key of Object.keys(changes)) {
    if (!CANONICAL_OVERRIDE_KEYS.includes(key)) throw new OverrideError('UNKNOWN_PARAM', `不支持的参数 "${key}"。可用参数：${CANONICAL_OVERRIDE_KEYS.join(', ')}。`);
    if (changes[key] === undefined) continue;
    if (key !== 'prompt' && !enabled[key]) {
      if (!analysis.available?.[key]) {
        throw new OverrideError('PARAM_UNAVAILABLE', `当前工作流没有发现可自动修改的 ${key} 参数。可用：${Object.keys(analysis.available).filter((k) => analysis.available[k]).join(', ')}。`);
      }
      throw new OverrideError('PARAM_DISABLED', `参数 ${key} 在这个工作流里被关闭了。请让用户在 Comfy 工坊的「工作流 → 参数开关」中启用后再改。`);
    }
  }

  if (changes.prompt !== undefined) {
    if (typeof changes.prompt !== 'string' || !changes.prompt.trim()) throw new OverrideError('INVALID_VALUE', 'prompt 必须是非空字符串。');
    const p = changes.prompt.trim();
    const max = Number.isInteger(options.maxPromptChars) ? options.maxPromptChars : 30000;
    if (p.length > max) throw new OverrideError('INVALID_VALUE', `prompt 过长（${p.length} 字符，上限 ${max}）。`);
    if (!analysis.positivePrimary) {
      throw new OverrideError('PROMPT_NOT_WIRED', '没有追踪到这个工作流的正向提示词节点，无法安全自动替换 prompt。');
    }
    const t = analysis.positivePrimary;
    workflow[t.nodeId].inputs[t.key] = p;
    applied.prompt = { nodeId: t.nodeId, key: t.key, chars: p.length };
  }

  if (changes.negative_prompt !== undefined && changes.negative_prompt !== null) {
    if (typeof changes.negative_prompt !== 'string') throw new OverrideError('INVALID_VALUE', 'negative_prompt 必须是字符串。');
    const p = changes.negative_prompt.trim();
    if (p) {
      if (!analysis.negativePrimary) throw new OverrideError('PARAM_UNAVAILABLE', '这个工作流没有可单独修改的负面提示词节点（可能已内部零化或固定）。');
      if (p.length > 10000) throw new OverrideError('INVALID_VALUE', 'negative_prompt 过长（上限 10000 字符）。');
      const t = analysis.negativePrimary;
      workflow[t.nodeId].inputs[t.key] = p;
      applied.negative_prompt = { nodeId: t.nodeId, key: t.key, chars: p.length };
    }
  }

  const scalar: Record<string, { target: string; validate: (v: any, t: any) => any }> = {
    steps: { target: 'steps', validate: (v) => intInRange(v, 1, 200, 'steps') },
    cfg: { target: 'cfg', validate: (v) => floatInRange(v, 0, 100, 'cfg') },
    denoise: { target: 'denoise', validate: (v) => floatInRange(v, 0, 1, 'denoise') },
    width: { target: 'width', validate: (v) => { const n = intInRange(v, 16, 16384, 'width'); if (n % 8 !== 0) warnings.push(`width=${n} 不是 8 的倍数，部分模型会拒绝或画质下降。`); return n; } },
    height: { target: 'height', validate: (v) => { const n = intInRange(v, 16, 16384, 'height'); if (n % 8 !== 0) warnings.push(`height=${n} 不是 8 的倍数，部分模型会拒绝或画质下降。`); return n; } },
    megapixels: { target: 'megapixels', validate: (v) => floatInRange(v, 0.05, 32, 'megapixels') },
    batch: { target: 'batch', validate: (v) => intInRange(v, 1, maxBatch, `batch（上限 ${maxBatch}）`) },
    frames: { target: 'frames', validate: (v) => intInRange(v, 1, 1200, 'frames') },
  };
  for (const [name, def] of Object.entries(scalar)) {
    if (changes[name] === undefined) continue;
    const value = def.validate(changes[name], analysis.targets[def.target]?.[0]);
    setTargets(workflow, analysis.targets[def.target], value);
    applied[name] = value;
  }

  for (const name of ['sampler', 'scheduler']) {
    if (changes[name] === undefined) continue;
    if (typeof changes[name] !== 'string' || !changes[name].trim() || changes[name].length > 100 || !/^[A-Za-z0-9_. +\-/]+$/.test(changes[name])) {
      throw new OverrideError('INVALID_VALUE', `${name} 必须是简短的名称字符串。`);
    }
    let value: string = changes[name].trim();
    for (const t of analysis.targets[name]) {
      const opts = choices[`${t.nodeId}.${t.key}`];
      if (Array.isArray(opts) && opts.length) {
        const match = opts.find((x: any) => typeof x === 'string' && x.toLowerCase() === value.toLowerCase());
        if (!match) throw new OverrideError('INVALID_VALUE', `${name}="${value}" 不在节点 #${t.nodeId} 的可选值里：${opts.slice(0, 24).join('、')}`);
        value = match;
      }
    }
    setTargets(workflow, analysis.targets[name], value);
    applied[name] = value;
  }

  if (changes.aspect_ratio !== undefined) {
    const resolved: any[] = [];
    for (const t of analysis.targets.aspect_ratio) {
      const opts = choices[`${t.nodeId}.${t.key}`] || [];
      const value = resolveAspectChoice(changes.aspect_ratio, opts, t.value);
      workflow[t.nodeId].inputs[t.key] = value;
      if (!resolved.includes(value)) resolved.push(value);
    }
    // Preserve what was requested separately from what was actually written to the nodes.
    requested.aspect_ratio = changes.aspect_ratio;
    applied.aspect_ratio = resolved.length === 1 ? resolved[0] : resolved;
  }

  if (changes.seed !== undefined && changes.seed !== null) {
    let seed: number;
    if (changes.seed === 'random') seed = randomSafeSeed(randomInt);
    else if (typeof changes.seed === 'number' && Number.isInteger(changes.seed) && changes.seed >= 0 && changes.seed <= Number.MAX_SAFE_INTEGER) seed = changes.seed;
    else throw new OverrideError('INVALID_VALUE', 'seed 必须是 0–9007199254740991 的整数，或字符串 "random"。');
    setTargets(workflow, analysis.targets.seed, seed);
    applied.seed = seed;
  } else if (enabled.seed && analysis.targets.seed.length) {
    // Fresh generation should not be trapped on a workflow author's fixed seed.
    const seed = randomSafeSeed(randomInt);
    setTargets(workflow, analysis.targets.seed, seed);
    applied.seed = seed;
  }

  return { workflow, applied, requested, warnings };
}

/** Human/agent-readable description of the static analysis. */
export function describeAnalysis(analysis: any) {
  const lines: string[] = [];
  lines.push(`类型：${analysis.kind === 'video' ? '视频' : '图片'}；节点数：${analysis.nodeCount}。`);
  for (const key of Object.keys(DEFAULT_ADJUSTMENTS)) {
    const ts = analysis.targets[key] || [];
    if (!ts.length) continue;
    const sample = ts.slice(0, 6).map((t: any) => `${t.label}=${typeof t.value === 'string' ? JSON.stringify(t.value.length > 48 ? t.value.slice(0, 48) + '…' : t.value) : t.value}`).join('；');
    lines.push(`- ${key}（${(ADJUSTMENT_LABELS as any)[key]}）：${sample}${ts.length > 6 ? ` 等 ${ts.length} 处` : ''}`);
  }
  if (analysis.positivePrimary) lines.push(`- 正向提示词写入：节点 #${analysis.positivePrimary.nodeId}.${analysis.positivePrimary.key}（当前 ${analysis.positivePrimary.chars} 字符；同链路其它文本片段保留）`);
  if (analysis.negativePrimary) lines.push(`- 负面提示词写入：节点 #${analysis.negativePrimary.nodeId}.${analysis.negativePrimary.key}（当前 ${analysis.negativePrimary.chars} 字符）`);
  for (const w of analysis.warnings || []) lines.push(`注意：${w}`);
  return lines.join('\n');
}
