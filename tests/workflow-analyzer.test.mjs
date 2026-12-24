import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeWorkflow, applyWorkflowOverrides, effectiveAdjustments, validateApiWorkflow,
  resolveAspectChoice, OverrideError, guessWorkflowKind,
} from '../src/workflow-analyzer.ts';
import { basicWorkflow, linkedTextWorkflow, selectorWorkflow, videoWorkflow } from './fixtures.mjs';

test('validates API workflows and rejects canvas/wrapper formats', () => {
  assert.doesNotThrow(() => validateApiWorkflow(basicWorkflow()));
  assert.throws(() => validateApiWorkflow({ nodes: [], links: [] }), /画布格式/);
  assert.throws(() => validateApiWorkflow({ prompt: basicWorkflow() }), /包装对象/);
  assert.throws(() => validateApiWorkflow({ '1': { inputs: {} } }), /class_type/);
  assert.equal(guessWorkflowKind(videoWorkflow()), 'video');
  assert.equal(guessWorkflowKind(basicWorkflow()), 'image');
});

test('finds standard prompts and common sampling parameters', () => {
  const a = analyzeWorkflow(basicWorkflow());
  assert.equal(a.positivePrimary.nodeId, '2');
  assert.equal(a.negativePrimary.nodeId, '3');
  assert.equal(a.targets.steps[0].value, 20);
  assert.equal(a.targets.width[0].value, 768);
  assert.equal(a.targets.height[0].value, 1024);
  assert.equal(a.targets.cfg[0].value, 7);
  assert.equal(a.targets.batch[0].key, 'batch_size');
  assert.equal(a.available.width, true);
  assert.equal(a.available.frames, false);
  assert.deepEqual(effectiveAdjustments(a), {
    negative_prompt: true, steps: true, cfg: true, denoise: false, seed: true, sampler: false,
    scheduler: false, width: true, height: true, batch: true,
  });
});

test('applies only requested changes to a copy and preserves the imported workflow', () => {
  const wf = basicWorkflow();
  const before = JSON.stringify(wf);
  const a = analyzeWorkflow(wf);
  const enabled = effectiveAdjustments(a);
  const out = applyWorkflowOverrides(wf, a, { prompt: 'a fox reading', negative_prompt: 'text, watermark', steps: 28, cfg: 5.5, width: 1024, height: 768, seed: 12345 }, { enabled, maxBatch: 8 });
  assert.equal(JSON.stringify(wf), before);
  assert.equal(out.workflow['2'].inputs.text, 'a fox reading');
  assert.equal(out.workflow['3'].inputs.text, 'text, watermark');
  assert.equal(out.workflow['5'].inputs.steps, 28);
  assert.equal(out.workflow['5'].inputs.cfg, 5.5);
  assert.equal(out.workflow['5'].inputs.width, undefined);
  assert.equal(out.workflow['4'].inputs.width, 1024);
  assert.equal(out.workflow['4'].inputs.height, 768);
  assert.equal(out.workflow['5'].inputs.seed, 12345);
  assert.equal(out.applied.seed, 12345);
});

test('disabled or unavailable parameters are rejected, never silently ignored', () => {
  const wf = basicWorkflow(); const a = analyzeWorkflow(wf); const enabled = effectiveAdjustments(a);
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', denoise: 0.5 }, { enabled }), (e) => e.code === 'PARAM_DISABLED');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', sampler: 'dpmpp_2m' }, { enabled }), (e) => e.code === 'PARAM_DISABLED');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', megapixels: 2 }, { enabled }), (e) => e.code === 'PARAM_UNAVAILABLE');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', negative_prompt: 'text' }, { enabled: { ...enabled, negative_prompt: false } }), (e) => e.code === 'PARAM_DISABLED');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', magic: 1 }, { enabled }), (e) => e.code === 'UNKNOWN_PARAM');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', steps: 0 }, { enabled }), (e) => e.code === 'INVALID_VALUE');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', batch: 99 }, { enabled, maxBatch: 8 }), (e) => e.code === 'INVALID_VALUE');
});

test('optional sampler is validated against ComfyUI combo choices when enabled', () => {
  const wf = basicWorkflow(); const a = analyzeWorkflow(wf); const enabled = { ...effectiveAdjustments(a), sampler: true };
  const choices = { '5.sampler_name': ['euler', 'euler_ancestral', 'dpmpp_2m'] };
  const out = applyWorkflowOverrides(wf, a, { prompt: 'x', sampler: 'DPMPP_2M' }, { enabled, choices });
  assert.equal(out.workflow['5'].inputs.sampler_name, 'dpmpp_2m');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', sampler: 'bogus' }, { enabled, choices }), (e) => e.code === 'INVALID_VALUE');
});

test('seed randomizes only when enabled; deterministic stub and integer boundaries', () => {
  const wf = basicWorkflow(); const a = analyzeWorkflow(wf);
  const off = { ...effectiveAdjustments(a), seed: false };
  assert.equal(applyWorkflowOverrides(wf, a, { prompt: 'x' }, { enabled: off }).workflow['5'].inputs.seed, 42);
  const enabledOn = effectiveAdjustments(a);
  const randomized = applyWorkflowOverrides(wf, a, { prompt: 'x' }, { enabled: enabledOn, randomInt: (n) => n - 1 });
  assert.equal(typeof randomized.applied.seed, 'number');
  assert.ok(randomized.applied.seed > 42 && randomized.applied.seed <= 2 ** 48);
  assert.equal(randomized.workflow['5'].inputs.seed, randomized.applied.seed);
  assert.equal(applyWorkflowOverrides(wf, a, { prompt: 'x', seed: 'random' }, { enabled: enabledOn, randomInt: () => 7 }).applied.seed, 7 * 0x100000000 + 7);
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', seed: 'random' }, { enabled: off }), (e) => e.code === 'PARAM_DISABLED');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', seed: -1 }, { enabled: enabledOn }), (e) => e.code === 'INVALID_VALUE');
});

test('follows linked text primitives and keeps workflow style suffix intact', () => {
  const wf = linkedTextWorkflow(); const a = analyzeWorkflow(wf);
  assert.equal(a.positivePrimary.nodeId, '12');
  assert.equal(a.negativePrimary.nodeId, '15');
  assert.ok(a.positives.some((t) => t.nodeId === '43'));
  // Partial KSamplerAdvanced keeps sampling values fixed but still exposes its seed.
  assert.equal(a.targets.steps.length, 1);
  assert.equal(a.targets.steps[0].nodeId, '30');
  assert.equal(a.targets.cfg[0].nodeId, '30');
  assert.deepEqual(a.targets.seed.map((t) => t.nodeId).sort(), ['21', '30']);
  assert.ok(a.warnings.some((w) => w.includes('#21')));
  const out = applyWorkflowOverrides(wf, a, { prompt: 'a new scene', seed: 5 }, { enabled: effectiveAdjustments(a) });
  assert.equal(out.workflow['12'].inputs.value, 'a new scene');
  assert.equal(out.workflow['43'].inputs.value, 'soft cinematic finish');
  assert.equal(out.workflow['21'].inputs.steps, 8);
  assert.equal(out.workflow['30'].inputs.steps, 4);
  assert.equal(out.workflow['21'].inputs.noise_seed, 5);
  assert.equal(out.workflow['30'].inputs.seed, 5);
});

test('resolution selector maps natural language to real combo options', () => {
  const opts = ['16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)', '4:3 (Standard)', '3:2 (Photo)'];
  assert.equal(resolveAspectChoice('portrait', opts), '9:16 (Portrait)');
  assert.equal(resolveAspectChoice('竖版', opts), '9:16 (Portrait)');
  assert.equal(resolveAspectChoice('横版', opts), '16:9 (Widescreen)');
  assert.equal(resolveAspectChoice('9：16', opts), '9:16 (Portrait)');
  assert.equal(resolveAspectChoice('square', opts), '1:1 (Square)');
  assert.equal(resolveAspectChoice('4:3', opts), '4:3 (Standard)');
  assert.throws(() => resolveAspectChoice('21:9', opts), /不支持/);
  assert.throws(() => resolveAspectChoice('16:9', []), (e) => e.code === 'ASPECT_OPTIONS_UNAVAILABLE');
  const wf = selectorWorkflow(); const a = analyzeWorkflow(wf);
  assert.equal(a.available.aspect_ratio, true);
  assert.equal(a.available.megapixels, true);
  assert.equal(a.available.width, false);
  const out = applyWorkflowOverrides(wf, a, { prompt: 'glass butterflies', aspect_ratio: '竖版', megapixels: 1.5, batch: 2 }, { enabled: effectiveAdjustments(a), choices: { '13.aspect_ratio': opts } });
  assert.equal(out.workflow['13'].inputs.aspect_ratio, '9:16 (Portrait)');
  assert.equal(out.workflow['13'].inputs.megapixels, 1.5);
  assert.equal(out.workflow['4'].inputs.batch_size, 2);
  assert.equal(out.applied.aspect_ratio, '9:16 (Portrait)');
  assert.equal(out.requested.aspect_ratio, '竖版');
});

test('video workflows expose frames and still require explicit optional switches', () => {
  const wf = videoWorkflow(); const a = analyzeWorkflow(wf);
  assert.equal(a.kind, 'video');
  assert.equal(a.available.frames, true);
  assert.equal(a.targets.frames[0].value, 97);
  const out = applyWorkflowOverrides(wf, a, { prompt: 'sunrise', frames: 121 }, { enabled: effectiveAdjustments(a) });
  assert.equal(out.workflow['4'].inputs.length, 121);
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'sunrise', frames: 0 }, { enabled: effectiveAdjustments(a) }), (e) => e instanceof OverrideError);
});

test('empty standard prompt placeholders are editable without disturbing unrelated text', () => {
  const wf = {
    '1': { class_type: 'KSampler', inputs: { seed: 42, steps: 20, cfg: 7, positive: ['2', 0], negative: ['3', 0] } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: ['4', 0] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
    '4': { class_type: 'PrimitiveStringMultiline', inputs: { value: '' } },
  };
  const a = analyzeWorkflow(wf);
  assert.equal(a.positivePrimary.nodeId, '4'); assert.equal(a.positivePrimary.value, '');
  assert.equal(a.negativePrimary.nodeId, '3'); assert.equal(a.negativePrimary.value, '');
  assert.equal(a.available.prompt, true); assert.equal(a.available.negative_prompt, true);
  const out = applyWorkflowOverrides(wf, a, { prompt: 'new scene', negative_prompt: 'blur' }, { enabled: effectiveAdjustments(a) });
  assert.equal(out.workflow['4'].inputs.value, 'new scene');
  assert.equal(out.workflow['3'].inputs.text, 'blur');
  assert.equal(wf['4'].inputs.value, '', 'imported workflow remains untouched');
});

test('ordinary KSampler resolves unambiguous numeric primitives while partial advanced pass stays protected', () => {
  const wf = {
    '10': { class_type: 'KSampler', inputs: { seed: 42, steps: ['100', 0], cfg: ['101', 0], denoise: ['102', 0], positive: ['20', 0], negative: ['21', 0], sampler_name: 'euler', scheduler: 'simple' } },
    '100': { class_type: 'PrimitiveInt', inputs: { value: 35 } },
    '101': { class_type: 'PrimitiveFloat', inputs: { value: 2.5 } },
    '102': { class_type: 'ComfySwitchNode', inputs: { on_true: 0.8, on_false: 1 } },
    '20': { class_type: 'CLIPTextEncode', inputs: { text: ['30', 0] } },
    '21': { class_type: 'CLIPTextEncode', inputs: { text: '' } },
    '30': { class_type: 'PrimitiveStringMultiline', inputs: { value: '' } },
    '40': { class_type: 'KSamplerAdvanced', inputs: { noise_seed: 99, steps: 8, cfg: 1, sampler_name: 'er_sde', scheduler: 'beta', start_at_step: 5, end_at_step: 99, positive: ['41', 0], negative: ['42', 0] } },
    '41': { class_type: 'CLIPTextEncode', inputs: { text: ['30', 0] } },
    '42': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['41', 0] } },
  };
  const a = analyzeWorkflow(wf);
  assert.deepEqual(a.positives.map((x) => `${x.nodeId}.${x.key}`), ['30.value']);
  assert.deepEqual(a.negatives.map((x) => `${x.nodeId}.${x.key}`), ['21.text']);
  assert.equal(a.targets.steps.length, 1); assert.equal(a.targets.steps[0].nodeId, '100');
  assert.equal(a.targets.cfg[0].nodeId, '101');
  assert.equal(a.targets.denoise.length, 0, 'a switch expression is not guessed as a constant');
  assert.deepEqual(a.targets.seed.map((x) => x.nodeId).sort(), ['10', '40']);
  assert.ok(a.warnings.some((w) => w.includes('#40') && w.includes('采样区间')));
  const out = applyWorkflowOverrides(wf, a, { prompt: 'portrait', negative_prompt: 'text', steps: 28, cfg: 3, seed: 123 }, { enabled: effectiveAdjustments(a) });
  assert.equal(out.workflow['30'].inputs.value, 'portrait'); assert.equal(out.workflow['21'].inputs.text, 'text');
  assert.equal(out.workflow['100'].inputs.value, 28); assert.equal(out.workflow['101'].inputs.value, 3);
  assert.equal(out.workflow['10'].inputs.seed, 123); assert.equal(out.workflow['40'].inputs.noise_seed, 123);
  assert.equal(out.workflow['40'].inputs.steps, 8); assert.equal(out.workflow['40'].inputs.cfg, 1);
});

test('SamplerCustomAdvanced follows BasicGuider and known unified conditioner, exposing only standard helper controls', () => {
  const wf = {
    '10': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['19', 0], guider: ['3', 0], sampler: ['5', 0], sigmas: ['16', 0] } },
    '19': { class_type: 'RandomNoise', inputs: { noise_seed: 465771737964315 } },
    '3': { class_type: 'BasicGuider', inputs: { conditioning: ['25', 0], model: ['6', 0] } },
    '25': { class_type: 'MiniMaxH3Unified', inputs: { prompt: ['20', 0], media_state: '{"reference":"kept"}' } },
    '20': { class_type: 'CR Text', inputs: { text: '' } },
    '5': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'lcm' } },
    '16': { class_type: 'BasicScheduler', inputs: { scheduler: 'simple', steps: 8, denoise: 1 } },
  };
  const a = analyzeWorkflow(wf);
  assert.equal(a.positivePrimary.nodeId, '20'); assert.equal(a.positivePrimary.key, 'text'); assert.equal(a.negativePrimary, null);
  assert.equal(a.available.prompt, true); assert.equal(a.available.negative_prompt, false); assert.equal(a.available.cfg, false);
  for (const key of ['steps', 'denoise', 'seed', 'sampler', 'scheduler']) assert.equal(a.available[key], true, `${key} should be exposed from its standard helper`);
  assert.equal(a.targets.steps[0].nodeId, '16'); assert.equal(a.targets.denoise[0].nodeId, '16');
  assert.equal(a.targets.seed[0].nodeId, '19'); assert.equal(a.targets.sampler[0].nodeId, '5'); assert.equal(a.targets.scheduler[0].nodeId, '16');
  assert.ok(a.warnings.some((w) => w.includes('#10') && w.includes('自定义采样')));
  assert.ok(a.warnings.some((w) => w.includes('#25') && w.includes('参考素材')), 'opaque reference-media dependency is surfaced, never rewritten');
  const enabled = { ...effectiveAdjustments(a), sampler: true, scheduler: true, denoise: true };
  const out = applyWorkflowOverrides(wf, a, { prompt: 'a drifting lantern', seed: 123, steps: 12, denoise: 0.5, sampler: 'euler', scheduler: 'normal' }, { enabled });
  assert.equal(out.workflow['20'].inputs.text, 'a drifting lantern');
  assert.equal(out.workflow['19'].inputs.noise_seed, 123); assert.equal(out.workflow['16'].inputs.steps, 12); assert.equal(out.workflow['16'].inputs.denoise, 0.5);
  assert.equal(out.workflow['5'].inputs.sampler_name, 'euler'); assert.equal(out.workflow['16'].inputs.scheduler, 'normal');
  assert.equal(out.workflow['25'].inputs.media_state, '{"reference":"kept"}', 'opaque unified-node state is never overwritten');
  assert.throws(() => applyWorkflowOverrides(wf, a, { prompt: 'x', cfg: 2 }, { enabled }), (e) => e.code === 'PARAM_UNAVAILABLE');
});
