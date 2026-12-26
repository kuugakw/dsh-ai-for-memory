import test from 'node:test';
import assert from 'node:assert/strict';

import { runMemoryAdminAction } from '../lib/tool-memory-admin.js';

function sweepContext(store, args = {}) {
  return {
    args,
    context: {},
    requested: 'session',
    source: { label: '测试' },
    store,
    config: { sweepGraceDays: 7, sweepMax: 50 },
    deps: {},
    remember: async () => null,
    pendingLine: () => '',
  };
}

test('sweep reports bulk-protection rows', async () => {
  const store = {
    sweepExpired() {
      return {
        ok: false,
        message: '拒绝批量归档',
        due: [{ doc_id: 'doc_a', category: 'project_facts', importance: 1 }],
      };
    },
  };

  const output = await runMemoryAdminAction('sweep', sweepContext(store, { apply: true }));

  assert.match(output, /拒绝批量归档/);
  assert.match(output, /- doc_a（project_facts，重要度 1）/);
  assert.match(output, /确认这批确实该归档，再传 force=true/);
});

test('sweep previews and applies due rows', async () => {
  let response = {
    ok: true,
    due: [{ doc_id: 'doc_b', category: 'project_facts', importance: 2, expires_at: '2026-01-01' }],
    dryRun: true,
    moved: 0,
    grace: 0,
  };
  const store = {
    ttlDays: 30,
    sweepExpired() {
      return response;
    },
  };

  const preview = await runMemoryAdminAction('sweep', sweepContext(store));
  assert.match(preview, /预演：1 篇知识已过期且超过宽限期，尚未移动/);
  assert.match(preview, /- doc_b（project_facts，重要度 2，到期 2026-01-01）/);

  response = { ok: true, due: response.due, dryRun: false, moved: 1, grace: 0 };
  const applied = await runMemoryAdminAction('sweep', sweepContext(store, { apply: true }));
  assert.match(applied, /已归档 1 篇过期知识/);
  assert.match(applied, /- doc_b（project_facts，重要度 2，到期 2026-01-01）/);
});

test('sweep reports restore and empty-grace outcomes', async () => {
  const restoredStore = {
    sweepExpired() {
      return { restored: 2, doc_ids: ['doc_c', 'doc_d'] };
    },
  };
  const restored = await runMemoryAdminAction('sweep', sweepContext(restoredStore, { restore: true }));
  assert.match(restored, /已从 archive\/knowledge-expired\/ 恢复 2 篇知识：doc_c、doc_d/);

  const emptyStore = {
    ttlDays: 30,
    sweepExpired() {
      return { ok: true, due: [], dryRun: false, moved: 0, grace: 2 };
    },
  };
  const empty = await runMemoryAdminAction('sweep', sweepContext(emptyStore, { apply: true }));
  assert.match(empty, /另有 2 篇已过期但仍在 7 天宽限期内/);
});
