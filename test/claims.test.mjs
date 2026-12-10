import test from 'node:test';
import assert from 'node:assert/strict';

import { DOCS } from '../scripts/recall-dataset.mjs';
import { detectClaimConflict, detectClaimConflicts } from '../lib/claims.js';
import { findConflicts } from '../lib/knowledge.js';

const byId = Object.fromEntries(DOCS.map((doc) => [doc.doc_id, doc]));

const CONFLICT_PAIRS = [
  ['k_mcp_auth', 'k_mcp_open'],
  ['k_sqlite_mirror', 'k_sqlite_only'],
  ['k_cross_private', 'k_cross_public'],
  ['k_snapshot_state', 'k_snapshot_archive'],
  ['k_engine_loopback', 'k_engine_lan'],
  ['k_engine_loopback', 'k_engine_any'],
  ['k_conflict_confirm', 'k_conflict_overwrite'],
  ['k_restore_tail', 'k_restore_all'],
  ['k_export_capability', 'k_export_free'],
  ['k_cleanup_archive', 'k_cleanup_drop'],
];

test('claim conflict detection covers the known verified-distractor shapes', () => {
  for (const [left, right] of CONFLICT_PAIRS) {
    const detected = detectClaimConflict(byId[left].text, byId[right].text);
    assert.ok(detected, `${left} vs ${right} should be a contradiction`);
    assert.ok(detected.shared.length >= 2);
  }
});

test('claim conflict detection does not fire on unrelated facts', () => {
  assert.equal(detectClaimConflict(byId.k_port_fixed.text, byId.k_tool_pnpm.text), null);
  assert.equal(detectClaimConflict(byId.k_redact_tokens.text, byId.k_ui_theme.text), null);
  assert.equal(detectClaimConflict(byId.k_snapshot_state.text, byId.k_restore_tail.text), null);
});

test('the write gate reports a semantic conflict even below the lexical floor', () => {
  const conflicts = findConflicts(byId.k_mcp_open.text, [byId.k_mcp_auth]);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].doc_id, 'k_mcp_auth');
  assert.equal(conflicts[0].kind, 'semantic');
  assert.match(conflicts[0].conflict_type, /default-state/);
});

test('ranked rows expose conflict pairs without picking a winner', () => {
  const rows = [
    { doc_id: 'k_mcp_auth', text: byId.k_mcp_auth.text },
    { doc_id: 'k_mcp_open', text: byId.k_mcp_open.text },
    { doc_id: 'k_tool_pnpm', text: byId.k_tool_pnpm.text },
  ];
  const conflicts = detectClaimConflicts(rows);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].left, 'k_mcp_auth');
  assert.equal(conflicts[0].right, 'k_mcp_open');
  assert.match(conflicts[0].type, /default-state/);
});
