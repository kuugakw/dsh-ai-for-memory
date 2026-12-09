import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeConfig } from '../lib/config.js';
import { createTools } from '../lib/tools.js';
import { UserProfile } from '../lib/user-profile.js';
import { fakeExec } from './helpers.mjs';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'aim-user-profile-'));
}

function profileOf(root) {
  return new UserProfile(root);
}

test('user profile stores one-sentence preferences and merges duplicates', () => {
  const root = tempRoot();
  try {
    const profile = profileOf(root);
    const first = profile.remember([
      { text: '用户喜欢先给结论再展开。', verified: true, confidence: 0.9 },
      { text: '用户偏好中文回答', verified: true },
    ], { source: 'user' });
    assert.equal(first.added.length, 2);
    assert.equal(first.merged.length, 0);

    // Same wording with different punctuation must merge, not duplicate.
    const second = profile.remember([
      { text: '用户喜欢先给结论再展开', confidence: 0.7 },
      { text: '用户用 Windows 11', category: 'environment', verified: true },
    ]);
    assert.equal(second.added.length, 1);
    assert.equal(second.merged.length, 1);
    // Once confirmed, later model-inferred merges cannot downgrade it.
    const merged = second.merged[0];
    assert.equal(merged.verified, true);
    assert.equal(merged.source, 'user');

    const rows = profile.list();
    assert.equal(rows.length, 3);
    assert.equal(profile.get(merged.id).text, '用户喜欢先给结论再展开');
    assert.equal(profile.list().some((row) => row.category === 'environment'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user profile update, retire and forget keep the file consistent', () => {
  const root = tempRoot();
  try {
    const profile = profileOf(root);
    const { added } = profile.remember([{ text: '用户不喜欢长段落', verified: true }], { source: 'user' });
    const id = added[0].id;

    const updated = profile.update(id, { text: '用户不喜欢超过三行的段落', confidence: 0.95 });
    assert.equal(updated.text, '用户不喜欢超过三行的段落');
    assert.equal(profile.list().length, 1);

    // Retired entries leave the injected/listed view but stay on disk.
    const retired = profile.update(id, { status: 'retired' });
    assert.equal(retired.status, 'retired');
    assert.equal(profile.list().length, 0);
    assert.equal(profile.list({ includeRetired: true }).length, 1);
    assert.equal(profile.stats().count, 0);

    profile.update(id, { status: 'active' });
    assert.equal(profile.list().length, 1);
    assert.equal(profile.forget(id), true);
    assert.equal(profile.list().length, 0);
    assert.equal(profile.forget(id), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user profile render is bounded, verified-first, and pending stays out by default', () => {
  const root = tempRoot();
  try {
    const profile = profileOf(root);
    profile.remember([
      { text: '用户确认的偏好：简洁', verified: true },
      { text: '模型推断的偏好：可能喜欢表格', verified: false },
    ]);
    // Injection default: pending entries are not injected at all, so a wrong
    // guess cannot steer the answer before the user confirms it.
    const injected = profile.render({ maxChars: 200 });
    assert.match(injected, /用户确认的偏好：简洁/);
    assert.doesNotMatch(injected, /模型推断的偏好/);

    // The panel view includes pending rows and marks them.
    const full = profile.render({ maxChars: 200, verifiedOnly: false });
    assert.match(full, /用户确认的偏好：简洁/);
    assert.match(full, /模型推断的偏好/);
    assert.match(full, /模型推断，未确认/);
    assert.ok(full.indexOf('用户确认的偏好') < full.indexOf('模型推断的偏好'));

    const tiny = profile.render({ maxChars: 10 });
    assert.ok(tiny.length < 60);
    assert.match(tiny, /…（其余条目在 aim_user show）/);
    assert.equal(profileOf(root).render({ maxChars: 0 }), '');
    // Only pending entries → nothing to inject.
    const pendingRoot = tempRoot();
    try {
      const pendingOnly = profileOf(pendingRoot);
      pendingOnly.remember([{ text: '只有推断' }]);
      assert.equal(pendingOnly.render({ maxChars: 400 }), '');
    } finally {
      fs.rmSync(pendingRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('seekret-like values are redacted before profile.json is written', () => {
  const root = tempRoot();
  try {
    const profile = profileOf(root);
    profile.remember([{ text: '用户的环境 token sk-abcdefghijklmnopqrstuvwxyz123456 不能泄漏', verified: true }], { source: 'user' });
    const raw = fs.readFileSync(path.join(root, 'user', 'profile.json'), 'utf8');
    assert.doesNotMatch(raw, /sk-abcdefghijklmnopqrstuvwxyz123456/);
    assert.match(raw, /REDACTED|已遮蔽|\[redacted\]/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_user tool writes, lists, updates and forgets through the user layer', async () => {
  const root = tempRoot();
  try {
    const tools = createTools(normalizeConfig({ root, capabilityForget: true, userProfileInject: true }), {});
    const tool = tools.find((row) => row.name === 'aim_user');
    assert.ok(tool, 'aim_user must be part of the tool set');
    const exec = fakeExec(root);

    const empty = await tool.execute({ action: 'show' }, exec);
    assert.match(empty, /用户层还是空的/);

    const written = await tool.execute({
      action: 'remember',
      // A model must not be able to self-verify, even if it passes the flag.
      verified: true,
      entries: [
        { text: '用户喜欢先给结论', category: 'style' },
        { text: '回答默认用中文', category: 'preferences' },
      ],
    }, exec);
    assert.match(written, /新增 2 条/);
    assert.match(written, /待确认/);
    assert.equal(profileOf(root).list().every((row) => row.verified === false), true);

    const shown = await tool.execute({ action: 'show' }, exec);
    assert.match(shown, /用户喜欢先给结论/);
    assert.match(shown, /待确认/);

    const id = shown.match(/(u_[a-z0-9_]+)/)?.[1];
    assert.ok(id, 'show must expose the entry id');
    // Editing wording keeps the pending status; verification is a panel action.
    const updated = await tool.execute({ action: 'update', doc_id: id, text: '用户喜欢先给结论，再给理由', verified: true }, exec);
    assert.match(updated, /已更新用户层条目/);
    assert.equal(profileOf(root).get(id).verified, false);
    // The panel route (simulated here) is what confirms it.
    profileOf(root).update(id, { verified: true });
    assert.match(profileOf(root).render({ maxChars: 400 }), /用户喜欢先给结论，再给理由/);

    const forgotten = await tool.execute({ action: 'forget', doc_id: id }, exec);
    assert.match(forgotten, /已删除用户层条目/);
    assert.equal(profileOf(root).list().length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('aim_user forget respects the capability gate', async () => {
  const root = tempRoot();
  try {
    const tools = createTools(normalizeConfig({ root, userProfileInject: true }), {});
    const tool = tools.find((row) => row.name === 'aim_user');
    const exec = fakeExec(root);
    const { added } = profileOf(root).remember([{ text: '一条待删除偏好', verified: true }], { source: 'user' });
    const denied = await tool.execute({ action: 'forget', doc_id: added[0].id }, exec);
    assert.match(denied, /「forget」能力未开启/);
    assert.equal(profileOf(root).list().length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
