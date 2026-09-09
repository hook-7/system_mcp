import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SkillRegistry } from '../src/core/skill-registry.mjs';
import { PROJECT_ROOT, SKILLS_DIR } from '../src/paths.mjs';

test('multi-skill registry discovers, gets, reads and digests all bundled skills', async () => {
  const registry = await new SkillRegistry({ root: SKILLS_DIR }).load();
  const listed = registry.list();
  assert.deepEqual(listed.skills.map(skill => skill.frontmatter.name).sort(), ['browser-cdp-first', 'planning', 'software-engineering']);
  for (const skill of listed.skills) {
    assert.match(skill.digest, /^sha256:[0-9a-f]{64}$/); assert.ok(skill.summary); assert.ok(skill.resources.length >= 1);
    assert.deepEqual(registry.get(skill.uri).skill, skill);
    const resource = registry.read(skill.uri).contents[0]; assert.equal(resource.uri, skill.uri); assert.ok(resource.text.includes('---'));
  }
  const planning = listed.skills.find(skill => skill.frontmatter.name === 'planning');
  assert.ok(planning.resources.some(resource => resource.uri.endsWith('/UPSTREAM.md')));
  assert.throws(() => registry.read('skill://windows-computer-control/nope/SKILL.md'), { code: 'UNKNOWN_RESOURCE' });
  assert.throws(() => registry.get('skill://windows-computer-control/nope/SKILL.md'), { code: 'UNKNOWN_SKILL' });
});

test('planning skill preserves the requested behavioral boundary separately from server enforcement', async () => {
  const text = await readFile(path.join(SKILLS_DIR, 'planning', 'SKILL.md'), 'utf8');
  assert.match(text, /Phase 1: Explore the project/); assert.match(text, /Phase 2: Clarify requirements/); assert.match(text, /Phase 3: Produce the implementation plan/);
  assert.match(text, /Do not use `apply_patch`/); assert.match(text, /explicitly asks to execute/); assert.match(text, /Do not create a global plan-mode flag/);
  assert.match(text, /ordinary Markdown/i); assert.match(text, /behavioral guidance, not a server-enforced global read-only mode/i);
});

test('pinned Codex plan snapshot, license and notice match recorded source metadata', async () => {
  const thirdParty = path.join(PROJECT_ROOT, 'third_party', 'codex-plan');
  const source = JSON.parse(await readFile(path.join(thirdParty, 'SOURCE.json'), 'utf8'));
  const plan = await readFile(path.join(thirdParty, 'plan.md'));
  assert.equal(source.commit, '6bfc58a688a73c287da51797d99c3345caecbae8');
  assert.equal(source.source_path, 'codex-rs/collaboration-mode-templates/templates/plan.md');
  const normalizedPlan = Buffer.from(plan.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  assert.equal(source.digest_normalization, 'lf');
  assert.equal(source.sha256, createHash('sha256').update(normalizedPlan).digest('hex'));
  assert.match(await readFile(path.join(thirdParty, 'LICENSE'), 'utf8'), /Apache License/);
  assert.match(await readFile(path.join(thirdParty, 'NOTICE'), 'utf8'), /OpenAI Codex/);
});