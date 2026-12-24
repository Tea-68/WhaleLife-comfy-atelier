import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowLibrary, normalizeSkillPath, publicWorkflow, canonicalJson, renderPromptTemplate, templateVariables } from '../src/library.ts';
import { basicWorkflow, selectorWorkflow } from './fixtures.mjs';

async function tempLibrary(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'atelier-lib-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const lib = new WorkflowLibrary(root);
  await lib.initialize();
  return { root, lib };
}

test('imports API workflow, detects duplicates, and never exposes original prompt values in metadata', async (t) => {
  const { lib } = await tempLibrary(t);
  const wf = basicWorkflow(); wf['2'].inputs.text = 'PRIVATE PROMPT SENTINEL';
  const rec = await lib.importWorkflow({ filename: 'C:\\tmp\\雾港.json', workflow: wf, description: '适合雾天港口', triggers: '雾港, 港口,雾港' });
  assert.match(rec.id, /^wf_[a-f0-9]{10}$/);
  assert.equal(rec.name, '雾港');
  assert.deepEqual(rec.triggers, ['雾港', '港口']);
  assert.equal(rec.adjustments.steps, true);
  await assert.rejects(() => lib.importWorkflow({ filename: 'copy.json', workflow: structuredClone(wf) }), (e) => e.code === 'DUPLICATE_WORKFLOW');
  const pub = publicWorkflow(rec);
  assert.equal(JSON.stringify(pub).includes('PRIVATE PROMPT SENTINEL'), false);
  assert.equal(pub.analysis.promptAvailable, true);
  assert.equal(pub.analysisSummary.includes('PRIVATE PROMPT SENTINEL'), false);
  assert.equal((await lib.get('雾港')).id, rec.id);
  assert.equal(await lib.get('missing'), null);
  assert.equal((await lib.readWorkflow(rec.id))['2'].inputs.text, 'PRIVATE PROMPT SENTINEL');
});

test('rejects canvas and malformed workflows', async (t) => {
  const { lib } = await tempLibrary(t);
  await assert.rejects(() => lib.importWorkflow({ filename: 'ui.json', workflow: { nodes: [{ type: 'SaveImage' }], links: [] } }), /画布格式/);
  await assert.rejects(() => lib.importWorkflow({ filename: 'x.json', workflow: '{bad json' }), /不是合法 JSON/);
});

test('updates metadata, activation and only real adjustment switches', async (t) => {
  const { lib } = await tempLibrary(t);
  const rec = await lib.importWorkflow({ filename: 'selector.json', workflow: selectorWorkflow() });
  assert.equal(rec.adjustments.aspect_ratio, true);
  let updated = await lib.updateWorkflow(rec.id, { name: '玻璃花园', description: '测试', triggers: ['花园'], enabled: false, adjustments: { aspect_ratio: false, megapixels: false } });
  assert.equal(updated.enabled, false);
  assert.equal(updated.adjustments.aspect_ratio, false);
  assert.equal(updated.adjustments.megapixels, false);
  assert.equal((await lib.list({ includeDisabled: false })).length, 0);
  await assert.rejects(() => lib.updateWorkflow(rec.id, { adjustments: { frames: true } }), /没有可开关/);
  await assert.rejects(() => lib.updateWorkflow(rec.id, { evil: true }));
  await assert.rejects(() => lib.updateWorkflow(rec.id, { enabled: 'no' }));
  updated = await lib.updateWorkflow(rec.id, { triggers: ['玻璃', '玻璃', ' 花園 '] });
  assert.deepEqual(updated.triggers, ['玻璃', '花園']);
  assert.equal(await lib.deleteWorkflow(rec.id), true);
  assert.equal(await lib.get(rec.id), null);
  await assert.rejects(() => fs.access(lib.workflowPath(rec.id)));
});

test('skill packs: optional, editable, token-bound, path-safe and replaceable', async (t) => {
  const { lib } = await tempLibrary(t);
  const rec = await lib.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  const none = await lib.readSkill(rec.id);
  assert.equal(none.hasSkill, false); assert.equal(none.skillToken, null); assert.equal(none.content, '');
  await lib.saveMainSkill(rec.id, '# Basic\nUse calm lighting.');
  let skill = await lib.readSkill(rec.id);
  assert.equal(skill.hasSkill, true); assert.equal(skill.file, 'SKILL.md'); assert.match(skill.content, /calm lighting/);
  const token1 = skill.skillToken; assert.match(token1, /^[a-f0-9]{64}$/);
  await lib.importSkillPack(rec.id, [{ path: 'references/style.md', content: 'pastel colors' }, { path: 'notes.txt', content: 'short notes' }], { mode: 'replace' });
  assert.deepEqual(await lib.skillFiles(rec.id), ['notes.txt', 'references/style.md']);
  const ref = await lib.readSkill(rec.id, 'references/style.md');
  assert.equal(ref.content, 'pastel colors');
  await assert.rejects(() => lib.readSkill(rec.id, '../secret.txt'), /不安全/);
  await assert.rejects(() => lib.readSkill(rec.id, 'references/missing.md'), (e) => e.code === 'SKILL_FILE_NOT_FOUND');
  for (const bad of ['../x.md', '/abs.md', 'a/../../x.md', 'C:\\x.md', 'a/evil.exe', 'a/b\u0000.md', '']) {
    assert.throws(() => normalizeSkillPath(bad), undefined, `should reject ${JSON.stringify(bad)}`);
  }
  const oldToken = await lib.skillRevision(rec.id);
  await lib.saveMainSkill(rec.id, '# Updated\nBrighter palette.');
  const after = await lib.readSkill(rec.id);
  assert.notEqual(after.skillToken, oldToken);
  assert.equal(await lib.readSkill(rec.id, 'references/style.md').then((r) => r.content), 'pastel colors');
  await assert.rejects(() => lib.importSkillPack(rec.id, [{ path: 'huge.txt', content: 'x'.repeat(300 * 1024) }]), /256 KiB/);
  await assert.rejects(() => lib.importSkillPack(rec.id, [{ path: 'a.md', content: 'x' }, { path: 'A.md', content: 'y' }]), /重名/);
  assert.equal(await lib.deleteSkill(rec.id), true);
  assert.equal((await lib.readSkill(rec.id)).hasSkill, false);
});

test('long skill reads are bounded', async (t) => {
  const { lib } = await tempLibrary(t);
  const rec = await lib.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await lib.saveMainSkill(rec.id, 'x'.repeat(5000));
  const r = await lib.readSkill(rec.id, undefined, 1000);
  assert.equal(r.content.length, 1000); assert.equal(r.charCount, undefined); assert.equal(r.chars, 5000); assert.equal(r.truncated, true);
});

test('duplicate detection is independent of object key order while preserving array order', async (t) => {
  const { lib } = await tempLibrary(t);
  const wf = basicWorkflow();
  assert.equal(canonicalJson({ b: 1, a: { d: [1, 2], c: 'x' } }), '{"a":{"c":"x","d":[1,2]},"b":1}');
  assert.notEqual(canonicalJson({ list: [1, 2] }), canonicalJson({ list: [2, 1] }));
  const rec = await lib.importWorkflow({ filename: 'basic.json', workflow: wf });
  const reordered = Object.fromEntries(Object.entries(wf).reverse().map(([k, v]) => [k, Object.fromEntries(Object.entries(v).reverse().map(([nk, nv]) => [nk, nk === 'inputs' ? Object.fromEntries(Object.entries(nv).reverse()) : nv]))]));
  await assert.rejects(() => lib.importWorkflow({ filename: 'reordered.json', workflow: reordered, name: '另一个名字' }), (e) => e.code === 'DUPLICATE_WORKFLOW' && e.existingId === rec.id);
});

test('new duplicate names are rejected without renaming legacy records silently', async (t) => {
  const { lib } = await tempLibrary(t);
  const a = await lib.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow(), name: 'Shared Name' });
  await assert.rejects(() => lib.importWorkflow({ filename: 'selector.json', workflow: selectorWorkflow(), name: ' shared name ' }), (e) => e.code === 'DUPLICATE_WORKFLOW_NAME');
  const b = await lib.importWorkflow({ filename: 'selector.json', workflow: selectorWorkflow(), name: 'Other Name' });
  await assert.rejects(() => lib.updateWorkflow(b.id, { name: 'Shared Name' }), /已存在同名/);
  assert.equal((await lib.get(a.id)).name, 'Shared Name');
});

test('optional workflow templates render named variables strictly and round-trip metadata', async (t) => {
  const { lib } = await tempLibrary(t);
  const rec = await lib.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow(), promptTemplate: '{{subject}} in {{ lighting }} light', negativeTemplate: '{{avoid}}' });
  assert.deepEqual(templateVariables(rec.promptTemplate), ['lighting', 'subject']);
  assert.deepEqual(renderPromptTemplate(rec.promptTemplate, { subject: 'a glass cat', lighting: 'warm' }), { text: 'a glass cat in warm light', used: ['subject', 'lighting'] });
  assert.throws(() => renderPromptTemplate(rec.promptTemplate, { subject: 'cat' }), (e) => e.code === 'TEMPLATE_VAR_MISSING' && /lighting/.test(e.message));
  assert.throws(() => renderPromptTemplate(rec.promptTemplate, { subject: { nested: true }, lighting: 'warm' }), (e) => e.code === 'INVALID_TEMPLATE_VARS');
  assert.equal(publicWorkflow(rec).promptTemplate, '{{subject}} in {{ lighting }} light');
  const u = await lib.updateWorkflow(rec.id, { negativeTemplate: 'blurry, {{ avoid }}', promptTemplate: '' });
  assert.equal(u.promptTemplate, ''); assert.equal(u.negativeTemplate, 'blurry, {{ avoid }}');
});

test('negative templates are rejected when the workflow has no editable independent negative encoder', async (t) => {
  const { lib } = await tempLibrary(t);
  const noNegative = basicWorkflow(); delete noNegative['3']; noNegative['5'].inputs.negative = ['2', 0];
  await assert.rejects(() => lib.importWorkflow({ filename: 'no-negative.json', workflow: noNegative, negativeTemplate: 'bad {{thing}}' }), /没有可编辑的独立负向提示词入口/);
  const rec = await lib.importWorkflow({ filename: 'positive-only.json', workflow: noNegative, promptTemplate: '{{subject}} in rainy night' });
  assert.equal(rec.negativeTemplate, ''); assert.equal(rec.promptTemplate, '{{subject}} in rainy night');
  await assert.rejects(() => lib.updateWorkflow(rec.id, { negativeTemplate: '{{avoid}}' }), /不能保存负向模板/);
  const fixed = await lib.updateWorkflow(rec.id, { negativeTemplate: '' }); assert.equal(fixed.negativeTemplate, '');
});

test('skill truncation counts and slices Unicode code points without splitting an emoji', async (t) => {
  const { lib } = await tempLibrary(t);
  const rec = await lib.importWorkflow({ filename: 'basic.json', workflow: basicWorkflow() });
  await lib.saveMainSkill(rec.id, 'a'.repeat(998) + '😀' + 'b'.repeat(20));
  const r = await lib.readSkill(rec.id, undefined, 1000);
  assert.equal(r.truncated, true); assert.equal(r.content.includes('😀b'), true); assert.equal(Array.from(r.content).length, 1000); assert.equal(r.chars, 1019);
  assert.equal(/[\uD800-\uDFFF]/.test(r.content.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false, 'no lone surrogate remains');
  const family = '👨‍👩‍👧‍👦'; await lib.saveMainSkill(rec.id, 'a'.repeat(998) + family + 'tail');
  const z = await lib.readSkill(rec.id, undefined, 1000);
  assert.equal(z.content, 'a'.repeat(998), 'a multi-code-point grapheme is kept whole or excluded, never split');
});
