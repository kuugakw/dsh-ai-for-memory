import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import { createTools, selectTools, CORE_TOOL_NAMES } from '../lib/tools.js';
import {
  disabledSkillNames, importSkill, parseSkillMarkdown, readSkill, removeSkill, scanSkills, SKILL_MAX_BYTES,
  searchSkills, setSkillEnabled, skillRoots,
} from '../lib/skill.js';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-skill-'));
}

function writeSkill(dir, name, description, body, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const frontmatter = ['---', `name: ${name}`];
  if (description !== undefined) frontmatter.push(`description: ${description}`);
  if (Array.isArray(extra.tags)) frontmatter.push(`tags: [${extra.tags.join(', ')}]`);
  frontmatter.push('---', '', body);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), frontmatter.join('\n'), 'utf8');
}

test('SKILL.md frontmatter and body are parsed without losing unknown keys', () => {
  const parsed = parseSkillMarkdown([
    '---',
    'name: demo-skill',
    'description: 一句话说明',
    'version: 2',
    '---',
    '',
    '# Title',
    '',
    'Body text.',
  ].join('\n'));
  assert.equal(parsed.data.name, 'demo-skill');
  assert.equal(parsed.data.description, '一句话说明');
  assert.equal(parsed.data.version, '2');
  assert.match(parsed.body, /^# Title/);
  assert.ok(!parsed.body.startsWith('---'));
  // A plain markdown file without frontmatter is still a body.
  assert.equal(parseSkillMarkdown('# Just a doc').data.name, undefined);
  // An unterminated header is not treated as frontmatter.
  assert.match(parseSkillMarkdown('---\nname: x\n# body').body, /^---/);
});

test('skill discovery prefers managed skills, searches descriptions and reads on demand', () => {
  const root = tempRoot();
  try {
    const managed = path.join(root, 'skills');
    const external = path.join(root, 'external');
    writeSkill(path.join(managed, 'alpha'), 'alpha', '端口冲突的排查步骤', '# 端口\n\n用 netstat 查看监听。');
    writeSkill(path.join(external, 'beta'), 'beta', 'Blender 建模流水线', '## 白模\n\n先定形状。');
    // Same name in the external root must not shadow the managed definition.
    writeSkill(path.join(external, 'alpha'), 'alpha', '外部同名技能', 'external body');

    const skills = scanSkills(root, { skillDirs: [external] }, root);
    assert.deepEqual(skills.map((entry) => entry.name), ['alpha', 'beta']);
    const alpha = skills.find((entry) => entry.name === 'alpha');
    assert.equal(alpha.source, 'managed');
    assert.match(alpha.description, /端口冲突/);
    // Bodies are kept for local search but catalog consumers only format lines.
    assert.ok(alpha.body.includes('netstat'));

    const hits = searchSkills(root, { skillDirs: [external] }, root, '端口 排查', 5);
    assert.equal(hits[0].entry.name, 'alpha');
    assert.ok(hits[0].matched.includes('端口'));
    assert.deepEqual(searchSkills(root, { skillDirs: [external] }, root, '完全不相关的词', 5), []);

    const read = readSkill(root, { skillDirs: [external] }, root, 'beta', { maxChars: 1000 });
    assert.equal(read.name, 'beta');
    assert.match(read.body, /先定形状/);
    assert.equal(read.truncated, false);
    // Unknown names return null rather than inventing a skill.
    assert.equal(readSkill(root, {}, root, 'missing'), null);

    // managed root is always first in skillRoots even with no config.
    assert.equal(skillRoots(root, {}, root).dirs[0], managed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('read truncates by maxChars and lists bundled resources', () => {
  const root = tempRoot();
  try {
    const dir = path.join(root, 'skills', 'long');
    writeSkill(dir, 'long', '长描述'.repeat(80), 'x'.repeat(500));
    fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'references', 'notes.md'), 'notes', 'utf8');
    // Catalog descriptions are pointers: cap them so a 2k-character description
    // cannot cost more than the body it is meant to defer.
    assert.equal(scanSkills(root, {})[0].description.length, 200);
    const read = readSkill(root, {}, root, 'long', { maxChars: 120 });
    assert.equal(read.truncated, true);
    assert.match(read.body, /已截断/);
    assert.ok(read.resources.some((file) => file.startsWith('references/notes.md')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('import rejects an oversized SKILL.md before buffering it', () => {
  const root = tempRoot();
  try {
    const source = path.join(root, 'vendor', 'huge');
    fs.mkdirSync(source, { recursive: true });
    const header = '---\nname: huge\ndescription: oversized\n---\n\n';
    fs.writeFileSync(path.join(source, 'SKILL.md'),
      header + 'x'.repeat(SKILL_MAX_BYTES + 1024), 'utf8');
    const imported = importSkill(root, {}, root, source);
    assert.equal(imported.ok, false);
    assert.match(imported.error, /上限/);
    const { managed } = skillRoots(root, {}, root);
    assert.equal(fs.existsSync(path.join(managed, 'huge')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('import copies a local skill, refuses overwrite and never escapes the managed root', () => {
  const root = tempRoot();
  try {
    const source = path.join(root, 'vendor', 'demo');
    writeSkill(source, 'demo', '演示技能', '# Demo\n\nsteps', { tags: ['demo', 'test'] });
    fs.writeFileSync(path.join(source, 'helper.py'), 'print(1)\n', 'utf8');
    const { managed } = skillRoots(root, {}, root);

    const first = importSkill(root, {}, root, source);
    assert.equal(first.ok, true);
    assert.equal(first.name, 'demo');
    assert.equal(first.files, 2);
    assert.ok(fs.existsSync(path.join(managed, 'demo', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(managed, 'demo', 'helper.py')));
    assert.equal(scanSkills(root, {}, root)[0].name, 'demo');

    const second = importSkill(root, {}, root, source);
    assert.equal(second.ok, false);
    assert.match(second.error, /已存在/);
    const overwritten = importSkill(root, {}, root, source, { overwrite: true });
    assert.equal(overwritten.ok, true);
    // Importing under a different name rewrites only the frontmatter name.
    const renamed = importSkill(root, {}, root, source, { name: 'demo-alias' });
    assert.equal(renamed.ok, true, renamed.error);
    assert.equal(renamed.name, 'demo-alias');
    assert.ok(fs.existsSync(path.join(managed, 'demo-alias', 'SKILL.md')));
    assert.deepEqual(scanSkills(root, {}).map((entry) => entry.name), ['demo', 'demo-alias']);

    // A skill without a description is rejected: the catalog line would be empty.
    const noDescription = path.join(root, 'vendor', 'nodesc');
    writeSkill(noDescription, 'nodesc', undefined, 'body');
    const bad = importSkill(root, {}, root, noDescription);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /description/);

    // A bad name is rejected before any directory is created.
    const badName = path.join(root, 'vendor', 'bad');
    writeSkill(badName, '../escape', 'x', 'body');
    const escaped = importSkill(root, {}, root, badName, { name: '../escape' });
    assert.equal(escaped.ok, false);

    // The managed skill can be removed; an external one cannot.
    const removed = removeSkill(root, {}, root, 'demo');
    assert.equal(removed.ok, true);
    assert.ok(!fs.existsSync(path.join(managed, 'demo')));
    const externalRoot = path.join(root, 'external');
    writeSkill(path.join(externalRoot, 'ext'), 'ext', '外部技能', 'body');
    const denied = removeSkill(root, { skillDirs: [externalRoot] }, root, 'ext');
    assert.equal(denied.ok, false);
    assert.match(denied.error, /只读外部目录/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_skill is an opt-in tool and serves search/read/import/remove on demand', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const source = path.join(root, 'vendor', 'demo');
    writeSkill(source, 'demo', '端口排查演示', '# 端口\n\nlsof -i', { tags: ['ports'] });
    const config = normalizeConfig({ root: memoryRoot });
    const tools = createTools(config, {});
    assert.equal(CORE_TOOL_NAMES.includes('aim_skill'), false);
    assert.equal(selectTools(tools, 'core').some((tool) => tool.name === 'aim_skill'), false);
    assert.ok(selectTools(tools, 'full').some((tool) => tool.name === 'aim_skill'));
    const tool = tools.find((item) => item.name === 'aim_skill');

    const imported = await tool.execute({ action: 'import', source });
    assert.match(imported, /已导入技能 demo/);
    const listed = await tool.execute({ action: 'list' });
    assert.match(listed, /demo — 端口排查演示/);
    const found = await tool.execute({ action: 'search', query: '端口 排查' });
    assert.match(found, /demo/);
    const read = await tool.execute({ action: 'read', name: 'demo' });
    assert.match(read, /lsof -i/);
    // remove needs a granted capability and an explicit force.
    const noCapability = await tool.execute({ action: 'remove', name: 'demo', force: true });
    assert.match(noCapability, /capabilityForget/);
    const enabled = normalizeConfig({ root: memoryRoot, capabilityForget: true });
    const granted = createTools(enabled, {}).find((item) => item.name === 'aim_skill');
    const noForce = await granted.execute({ action: 'remove', name: 'demo' });
    assert.match(noForce, /force=true/);
    const removed = await granted.execute({ action: 'remove', name: 'demo', force: true });
    assert.match(removed, /已删除技能 demo/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disabled skills leave the tool catalog but stay visible to the panel', () => {
  const root = tempRoot();
  try {
    writeSkill(path.join(root, 'skills', 'alpha'), 'alpha', 'alpha desc', 'alpha body');
    writeSkill(path.join(root, 'skills', 'beta'), 'beta', 'beta desc', 'beta body');
    assert.equal(setSkillEnabled(root, 'alpha', false).ok, true);
    assert.deepEqual([...disabledSkillNames(root)], ['alpha']);
    assert.deepEqual(scanSkills(root, {}, root).map((entry) => entry.name), ['beta']);
    assert.equal(searchSkills(root, {}, root, 'alpha', 5).length, 0);
    assert.equal(readSkill(root, {}, root, 'alpha'), null);
    const all = scanSkills(root, {}, root, { includeDisabled: true });
    assert.equal(all.find((entry) => entry.name === 'alpha').enabled, false);
    assert.equal(setSkillEnabled(root, 'alpha', true).ok, true);
    assert.deepEqual(scanSkills(root, {}, root).map((entry) => entry.name), ['alpha', 'beta']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
