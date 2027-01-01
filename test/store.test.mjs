import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { MemoryStore } from '../lib/store.js';
import { MemoryStoreCore, hotDataCache } from '../lib/store-core.js';
import { defaultMemoryDirIgnoreStatus, ensureDefaultMemoryDirIgnored, ensureGitignoreEntry } from '../lib/gitignore.js';
import { MemoryScopes, sessionKey } from '../lib/scopes.js';
import { decodeWorkspaceBucket, dshSessionsDir, encodeWorkspace, resolveWorkspacePath, workspaceIndex } from '../lib/dsh-workspace.js';
import { userModelsDir } from '../lib/model-paths.js';
import { isSessionActive } from '../lib/activity.js';
import { externalConfigFrom, embedEndpoint, rerankEndpoint } from '../lib/external.js';
import { evaluateDecision } from '../lib/decision.js';
import { realPathInside } from '../lib/safe-path.js';
import { search, __retrievalCacheStats, __setLibraryCacheBudget, __setLibraryCacheFloor } from '../lib/retrieval.js';
import { BoundedCache, SCHEMA_VERSION, appendJsonLine, dshHome, hourKey, listJsonlFiles, readJson, readJsonState, readJsonl, renameWithRetry, tryFileLockSync, withFileLock, withFileLockSync, writeJson } from '../lib/util.js';
import { migrateStore, planMigrations } from '../lib/migrate.js';
import { buildUiState } from '../lib/ui-state.js';
import { listLocalModels, resetLocalModelsCache } from '../lib/model-catalog.js';
import { listCloudProviders, probeCloudApi, removeCloudProvider, saveCloudProvider } from '../lib/cloud-api.js';
import { createCloudLimiter, readCloudLimits, readModelLimit, saveModelLimit } from '../lib/cloud-rate-limit.js';
import { isCurrentDshChild, parseLlamaServerCommandLine, resolveModel, restoreLocalEngines } from '../lib/local-engine.js';
import { createEndpointGate } from '../lib/engine-gate.js';
import { initSync, readSyncConfig, writeSyncConfig, parseGitRemote } from '../lib/git-sync.js';
import { handleMcpMessage, MCP_MAX_BATCH, MCP_PATH, mcpToolNames } from '../lib/mcp.js';
import { packageVersion } from '../lib/version.js';
import { AUTO_SNAPSHOT_PREFIX } from '../lib/snapshot.js';
import { defaultRegistryDir, listRootRows, rememberRoot, resolveRegisteredRoot } from '../lib/registry.js';
import { repairSessionLog, resolveSessionLogTarget } from '../lib/session-repair.js';
import { isTextArtifactMime, writeArtifactAtomic } from '../lib/artifact-egress.js';
import { workerBudgetSnapshot } from '../lib/worker-budget.js';
import { WORKER_POLICY } from '../lib/worker-policy.js';
import { installApi, isTrustedRequest, openInFileManager } from '../lib/api.js';
import { apply, Config, installContextManagement, normalizeConfig } from '../index.js';
import { drainContextMaintenance } from '../lib/context-management.js';
import { tempRoot, makeDirLink, tryHardLink, restoreDshHome, freePort, zstdAvailable, writeSyntheticSessionLog, eventsWithMisplacedNotice, REPO_ROOT } from './helpers.mjs';

test('a torn last line is repaired before the next append', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    const file = path.join(store.stagingDir, `staging_${hourKey()}.jsonl`);
    fs.writeFileSync(file, '{"kind":"action","content":"ok"}\n{"kind":"action","content":"torn', 'utf8');
    store.stage({ content: '正常记录' });
    const records = store.stagingRecords();
    assert.deepEqual(records.map((row) => row.content), ['ok', '正常记录']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('user data writes are fsynced; derived bookkeeping skips the flush', () => {
  const root = tempRoot();
  const original = fs.fsyncSync;
  let flushed = 0;
  fs.fsyncSync = (...args) => {
    flushed += 1;
    return original.apply(fs, args);
  };
  try {
    writeJson(path.join(root, 'knowledge', 'k_a.json'), { doc_id: 'k_a', text: 'x' });
    assert.equal(flushed > 0, true, 'a knowledge write must flush the file');
    const before = flushed;
    writeJson(path.join(root, 'meta', 'usage.json'), { docs: {} }, { durable: false });
    assert.equal(flushed, before, 'a derived counter write must not flush');
    appendJsonLine(path.join(root, 'archive', 'a.jsonl'), { id: 1 });
    assert.equal(flushed > before, true, 'an archive append must flush');
    const afterArchive = flushed;
    appendJsonLine(path.join(root, 'staging', 's.jsonl'), { id: 2 }, { durable: false });
    assert.equal(flushed, afterArchive, 'a staging append must not flush');
  } finally {
    fs.fsyncSync = original;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshots are safe-named, unique and restorable', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const first = store.snapshot({ name: '../evil/name', state: { step: 1 } });
    const second = store.snapshot({ name: '../evil/name', state: { step: 2 } });
    assert.notEqual(first.snapshot_id, second.snapshot_id);
    assert.equal(path.dirname(path.join(root, first.file)), path.join(root, 'snapshots'));

    assert.deepEqual(store.restoreSnapshot(first.snapshot_id), { step: 1 });
    assert.deepEqual(store.restoreSnapshot('../evil/name'), { step: 2 });
    assert.equal(store.listSnapshots().length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot order comes from the record, not a coarse filesystem mtime', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const first = store.snapshot({ name: 'coarse', state: { step: 1 } });
    const second = store.snapshot({ name: 'coarse', state: { step: 2 } });
    // tmpfs, synced/network mounts, FAT32 and some container volumes report one
    // mtime for every write inside a tick. Pin both files to the same stamp: the
    // read path must still pick the newest snapshot, not whichever random
    // suffix happened to sort last.
    const stamp = new Date('2026-01-01T00:00:00.000Z');
    for (const file of [first.file, second.file]) {
      fs.utimesSync(path.join(root, file), stamp, stamp);
    }
    assert.deepEqual(store.restoreSnapshot('coarse'), { step: 2 });
    const rows = store.listSnapshots();
    assert.deepEqual(rows.map((row) => row.snapshot_id), [first.snapshot_id, second.snapshot_id]);
    // The id carries its own millisecond segment, so filename order also equals
    // creation order instead of depending on the random suffix.
    assert.ok(first.snapshot_id < second.snapshot_id, 'snapshot ids must sort chronologically');
    // Automatic retention deletes by name/row: it must remove the newest one.
    assert.equal(store.removeSnapshot('coarse'), true);
    assert.deepEqual(store.restoreSnapshot('coarse'), { step: 1 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot listing reuses its metadata cache until a snapshot file changes', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    const saved = store.snapshot({ name: 'cached', state: { step: 1 } });
    const file = path.join(root, saved.file);
    assert.equal(store.listSnapshots().length, 1);
    const originalRead = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (/** @type {any} */ target, ...rest) {
      if (String(target) === file) reads += 1;
      return originalRead.call(fs, target, ...rest);
    };
    try {
      assert.equal(store.listSnapshots().length, 1);
      assert.equal(reads, 0, 'unchanged snapshot metadata must not be reparsed');
      fs.writeFileSync(
        path.join(store.snapshotDir, 'external.json'),
        JSON.stringify({ snapshot_id: 'external', name: 'external', timestamp: '2026-12-31T00:00:00.000Z', state: {} }),
        'utf8',
      );
      const rows = store.listSnapshots();
      assert.deepEqual(rows.map((row) => row.snapshot_id).sort(), ['external', saved.snapshot_id].sort());
    } finally {
      fs.readFileSync = originalRead;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a snapshot written by an older build still resolves by name', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.init();
    // 0.6.4 id shape: <stem>_<YYYYMMDD>_<HHMMSS>_<random8>, no millisecond.
    const legacyId = 'legacy_20260101_000000_deadbeef';
    fs.writeFileSync(
      path.join(store.snapshotDir, `${legacyId}.json`),
      JSON.stringify({
        snapshot_id: legacyId,
        name: 'legacy',
        timestamp: '2026-01-01T00:00:00.000Z',
        state: { step: 'old' },
      }),
      'utf8',
    );
    const fresh = store.snapshot({ name: 'legacy', state: { step: 'new' } });
    assert.deepEqual(store.restoreSnapshot('legacy'), { step: 'new' });
    assert.deepEqual(store.restoreSnapshot(legacyId), { step: 'old' });
    assert.deepEqual(store.listSnapshots().map((row) => row.snapshot_id), [legacyId, fresh.snapshot_id]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ui state exposes every memory layer', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.stage({ content: '点击设置', kind: 'action' });
    store.stage({ content: '保存超时', kind: 'error', risk: 'medium' });
    const stats = store.archive();
    assert.equal(stats.archived, 0);
    assert.equal(stats.skipped, 2);
    const snap = store.snapshot({ name: 'before-cleanup', state: { step: 1 } });
    store.remember({ doc_id: 'err_1', text: '超时重试三次', category: 'errors_fixes' });
    store.remember({
      doc_id: 'k_evidence',
      text: '服务端口 8081',
      category: 'project_facts',
      source: 'user-confirmed',
      provenance: 'user',
      verified: true,
      evidence: [{ kind: 'user-confirm', ref: 'panel' }],
      changes: [{
        at: '2026-01-01T00:00:00.000Z',
        kind: 'number',
        before: ['8080'],
        after: ['8081'],
        previous_text: '服务端口 8080',
      }],
    });
    store.recordDecision(evaluateDecision({
      decision: '删除全部文件', risk: 'high', thesis: '空间不足', antithesis: '可能丢失数据',
      irreversible: true,
    }));

    const state = buildUiState(store);
    assert.equal(state.counts.staging, 2);
    assert.equal(state.counts.archive, 2);
    assert.equal(state.counts.snapshots, 1);
    assert.equal(state.counts.knowledge, 2);
    assert.equal(state.counts.decisions, 1);
    assert.equal(state.archive.find((group) => group.category === 'errors_fixes').count, 1);
    assert.equal(state.snapshots[0].snapshot_id, snap.snapshot_id);
    assert.match(state.snapshots[0].state_text, /step/);
    assert.equal(state.decisions[0].outcome, 'rejected');
    const evidenceDoc = state.knowledge.find((doc) => doc.doc_id === 'k_evidence');
    assert.equal(evidenceDoc.evidence[0].kind, 'user-confirm');
    assert.equal(evidenceDoc.last_change_before, '8080');
    assert.equal(evidenceDoc.last_change_after, '8081');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('registry only resolves roots it recorded', () => {
  const root = tempRoot();
  try {
    const registryDir = path.join(root, 'registry');
    const alpha = path.join(root, 'alpha');
    const beta = path.join(root, 'beta');
    rememberRoot(alpha, path.join(root, 'workspace-alpha'), registryDir);
    rememberRoot(beta, path.join(root, 'workspace-beta'), registryDir);

    const rows = listRootRows(registryDir);
    assert.equal(rows.length, 2);
    assert.equal(resolveRegisteredRoot(alpha, registryDir), alpha);
    assert.equal(resolveRegisteredRoot(path.join(root, 'unknown'), registryDir), null);
    assert.equal(resolveRegisteredRoot('', registryDir), rows[0].root);
    assert.equal(resolveRegisteredRoot(path.join(root, 'fixed'), registryDir, [path.join(root, 'fixed')]), path.join(root, 'fixed'));

    const fixedRows = listRootRows(registryDir, path.join(root, 'fixed'));
    assert.equal(fixedRows[0].fixed, true);
    assert.equal(fixedRows.length, 3);

    // A row pruned/capped out of roots.json must be restored by the next use,
    // not stay invisible until process restart.
    fs.writeFileSync(path.join(registryDir, 'roots.json'), JSON.stringify({ version: 1, roots: [] }));
    rememberRoot(alpha, path.join(root, 'workspace-alpha'), registryDir);
    assert.equal(resolveRegisteredRoot(alpha, registryDir), alpha);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DSH_HOME falls back instead of becoming a literal "undefined" path', () => {
  const home = path.join(os.homedir(), '.dsh');
  // `process.env.X = undefined` stores "undefined"; interpolation then makes a
  // relative `undefined/ai-for-memory` directory inside the working tree.
  for (const env of [{}, { DSH_HOME: '' }, { DSH_HOME: 'undefined' }, { DSH_HOME: 'null' }, { DSH_HOME: '  undefined  ' }]) {
    assert.equal(dshHome(env), home);
    assert.ok(path.isAbsolute(defaultRegistryDir(env)));
    assert.equal(defaultRegistryDir(env), path.join(home, 'ai-for-memory'));
    assert.equal(userModelsDir(env), path.join(home, 'ai-for-memory', 'models'));
    assert.equal(dshSessionsDir(env), path.join(home, 'sessions'));
  }
  const custom = path.join(os.tmpdir(), 'dsh-home-custom');
  assert.equal(dshHome({ DSH_HOME: custom }), custom);
  assert.equal(defaultRegistryDir({ DSH_HOME: custom }), path.join(custom, 'ai-for-memory'));
});

test('endpoint probe caches a successful capability result', async () => {
  let calls = 0;
  const gate = createEndpointGate({
    timeoutMs: 100,
    ttlMs: 0,
    fetchImpl: async (url) => {
      calls += 1;
      if (url.endsWith('/props')) return { ok: true, json: async () => ({ has_embeddings: true }) };
      throw new Error('no inference expected');
    },
  });
  const config = { externalEmbedBaseUrl: 'http://probe:9999' };
  assert.equal(await gate.configuredEndpointReachable('embedding', config), true);
  assert.equal(await gate.configuredEndpointReachable('embedding', config), true);
  // Capability does not appear or disappear, and re-probing a paid endpoint on
  // every turn is a billing problem: a success outlives the short TTL.
  assert.equal(calls, 1);
});

test('conversation scopes isolate records and resolve by id or prefix', () => {
  const root = tempRoot();
  try {
    const scopes = new MemoryScopes(root);
    const alpha = scopes.sessionStoreFor('session-alpha-with-a-long-id', { workspace: root });
    const beta = scopes.sessionStoreFor('session-beta', { parent_session_id: 'session-alpha-with-a-long-id' });
    assert.notEqual(alpha.key, beta.key);
    assert.match(alpha.key, /^s_[0-9a-f]{16}$/);
    assert.equal(sessionKey('session-alpha-with-a-long-id'), alpha.key);

    alpha.store.stage({ content: 'A 的过程记录', kind: 'action' });
    alpha.store.remember({ doc_id: 'alpha_doc', text: '只属于 A 的知识', category: 'errors_fixes' });
    beta.store.remember({ doc_id: 'beta_doc', text: '只属于 B 的知识', category: 'ui_facts' });
    scopes.sharedStore().stage({ content: '共享层记录', kind: 'action' });

    assert.equal(alpha.store.stagingRecords().length, 1);
    assert.equal(beta.store.stagingRecords().length, 0);
    assert.deepEqual(beta.store.documents().map((doc) => doc.doc_id), ['beta_doc']);
    assert.equal(scopes.sharedStore().stagingRecords().length, 1);

    const rows = scopes.listSessions();
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.key === beta.key).parentSessionId, 'session-alpha-with-a-long-id');
    assert.equal(scopes.resolve(alpha.key).sessionId, 'session-alpha-with-a-long-id');
    assert.equal(scopes.resolve('session-beta').key, beta.key);
    assert.equal(scopes.resolve('session-alpha').key, alpha.key);
    assert.equal(scopes.resolve('session-beta').meta.workspace ?? '', '');
    assert.equal(scopes.resolve('s_ffffffffffffffff'), null);
    assert.equal(scopes.sharedHasData(), true);

    const counts = scopes.counts(alpha.key);
    assert.equal(counts.staging, 1);
    assert.equal(counts.knowledge, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('session metadata cache reuses unchanged parses and sees same-length edits', () => {
  const root = tempRoot();
  try {
    const scopes = new MemoryScopes(root);
    const alpha = scopes.sessionStoreFor('meta-cache-session', { label: 'one' });
    assert.equal(scopes.readMeta(alpha.key).label, 'one');
    assert.equal(scopes.readMeta(alpha.key).label, 'one');
    const file = path.join(scopes.sessionDir(alpha.key), 'session.json');
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    meta.label = 'two';
    fs.writeFileSync(file, JSON.stringify(meta), 'utf8');
    assert.equal(scopes.readMeta(alpha.key).label, 'two');
    scopes.touch(alpha.key, { label: 'three' });
    assert.equal(scopes.readMeta(alpha.key).label, 'three');
    fs.rmSync(file);
    assert.equal(scopes.readMeta(alpha.key), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ui state merges conversation sources and labels rows', () => {
  const root = tempRoot();
  try {
    const scopes = new MemoryScopes(root);
    const alpha = scopes.sessionStoreFor('conv-alpha', {});
    const beta = scopes.sessionStoreFor('conv-beta', {});
    alpha.store.stage({ content: 'A 记录', kind: 'action' });
    beta.store.stage({ content: 'B 记录', kind: 'error' });
    beta.store.stage({ content: 'B 记录二', kind: 'action' });
    scopes.sharedStore().stage({ content: '共享记录', kind: 'state' });

    const sources = [
      { store: alpha.store, scope: 'session', key: alpha.key, sessionId: 'conv-alpha', label: '本对话' },
      { store: beta.store, scope: 'session', key: beta.key, sessionId: 'conv-beta', label: '对话 conv-beta' },
      { store: scopes.sharedStore(), scope: 'shared', key: '', sessionId: '', label: '共享' },
    ];
    const state = buildUiState(sources);
    assert.equal(state.scope, 'all');
    assert.equal(state.counts.staging, 4);
    assert.equal(state.staging.length, 4);
    const labels = new Set(state.staging.map((row) => row.session_label));
    assert.deepEqual([...labels].sort(), ['共享', '对话 conv-beta', '本对话'].sort());
    const row = state.staging.find((item) => item.content === 'B 记录');
    assert.equal(row.session_id, 'conv-beta');
    assert.equal(row.session_key, beta.key);

    // Single-source calls keep their scope and still work with a bare store.
    const single = buildUiState([sources[0]]);
    assert.equal(single.scope, 'session');
    assert.equal(single.counts.staging, 1);
    const legacy = buildUiState(alpha.store);
    assert.equal(legacy.counts.staging, 1);
    assert.equal(legacy.staging[0].session_label, '共享');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ui state keeps pending-review and ownership scope for shared and all views', () => {
  const root = tempRoot();
  try {
    const scopes = new MemoryScopes(root);
    const shared = scopes.sharedStore();
    const alpha = scopes.sessionStoreFor('conv-alpha', {});
    const sharedPending = shared.recordPendingPromotion({
      update_of: 'k_shared',
      text: '共享待确认更新',
      category: 'project_facts',
      source: 'staging',
    });
    const alphaPending = alpha.store.recordPendingPromotion({
      update_of: 'k_alpha',
      text: '对话待确认更新',
      category: 'project_facts',
      source: 'staging',
    });
    assert.ok(sharedPending && alphaPending);
    const state = buildUiState([
      { store: alpha.store, scope: 'session', key: alpha.key, sessionId: 'conv-alpha', label: '对话 A', owned: false },
      { store: shared, scope: 'shared', key: '', sessionId: '', label: '共享', owned: true },
    ]);
    const sharedRow = state.knowledgePendingUpdates.find((row) => row.pending_id === sharedPending.pending_id);
    assert.ok(sharedRow);
    assert.equal(sharedRow.session_scope, 'shared');
    assert.equal(sharedRow.session_key, '');
    assert.equal(sharedRow.session_owned, true);
    const alphaRow = state.knowledgePendingUpdates.find((row) => row.pending_id === alphaPending.pending_id);
    assert.ok(alphaRow);
    assert.equal(alphaRow.session_scope, 'session');
    assert.equal(alphaRow.session_key, alpha.key);
    assert.equal(alphaRow.session_owned, false);

    const sharedOnly = buildUiState([{ store: shared, scope: 'shared', key: '', sessionId: '', label: '共享', owned: true }]);
    assert.equal(sharedOnly.knowledgePendingUpdates[0]?.session_scope, 'shared');
    assert.equal(sharedOnly.knowledgePendingUpdates[0]?.session_key, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP allowlist accepts the knowledge relation tools explicitly', () => {
  const config = normalizeConfig({ mcpTools: ['aim_related', 'aim_relate'] });
  assert.deepEqual(config.mcpTools, ['aim_related', 'aim_relate']);
});

test('default memory directory is appended to an existing project .gitignore once', () => {
  const root = tempRoot();
  try {
    const workspace = path.join(root, 'project');
    fs.mkdirSync(workspace, { recursive: true });
    const file = path.join(workspace, '.gitignore');
    fs.writeFileSync(file, 'node_modules\n');

    const first = ensureGitignoreEntry(workspace, '.ai-for-memory/');
    assert.equal(first.changed, true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'node_modules\n.ai-for-memory/\n');

    const second = ensureGitignoreEntry(workspace, '.ai-for-memory/');
    assert.equal(second.changed, false);
    assert.equal(second.reason, 'already-ignored');

    // A user who wrote it with a leading or trailing variant is still covered.
    fs.writeFileSync(file, '/.ai-for-memory/\n');
    assert.equal(ensureGitignoreEntry(workspace, '.ai-for-memory/').reason, 'already-ignored');

    // No .gitignore means no file is invented, and custom roots are left alone.
    fs.rmSync(file);
    const missing = ensureDefaultMemoryDirIgnored(
      path.join(workspace, '.ai-for-memory'), workspace, '.ai-for-memory',
    );
    assert.equal(missing.reason, 'no-gitignore');
    assert.match(missing.warning, /没有 \.gitignore/);
    assert.equal(fs.existsSync(file), false);
    assert.equal(defaultMemoryDirIgnoreStatus(path.join(workspace, '.ai-for-memory'), workspace).state, 'no-gitignore');

    fs.writeFileSync(file, 'dist/\n');
    const custom = ensureDefaultMemoryDirIgnored(
      path.join(root, 'outside-memory'), workspace, '.ai-for-memory',
    );
    assert.equal(custom.reason, 'custom-root');
    assert.equal(fs.readFileSync(file, 'utf8'), 'dist/\n');
    const invalid = defaultMemoryDirIgnoreStatus(
      path.join(workspace, '.ai-for-memory'), workspace, 'nested/dir',
    );
    assert.equal(invalid.state, 'invalid-directory');
    assert.match(invalid.warning, /目录名不合法/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('closed conversations are invisible to other conversations', async () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = path.join(root, 'dsh-home');
  try {
    const memoryRoot = path.join(root, 'memory');
    const registered = [];
    apply({
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: () => undefined,
    }, { root: memoryRoot });
    const memory = registered.find((tool) => tool.name === 'aim_memory');
    const searchTool = registered.find((tool) => tool.name === 'aim_search');
    const contextTool = registered.find((tool) => tool.name === 'aim_context');

    const execA = { agent: { session: { id: 'conv-open', header: { cwd: root }, ownEvents: () => [] } } };
    const execB = { agent: { session: { id: 'conv-other', header: { cwd: root }, ownEvents: () => [] } } };

    await memory.execute({
      action: 'remember', doc_id: 'open_doc', text: '开放对话的部署笔记', category: 'errors_fixes',
    }, execA);
    await memory.execute({
      action: 'remember', doc_id: 'other_doc', text: '另一个对话的私有布置', category: 'errors_fixes',
    }, execB);

    const scopes = new MemoryScopes(memoryRoot);
    const keyA = sessionKey('conv-open');
    await scopes.setPublic(keyA, false);

    // The other conversation can still search its own knowledge only.
    const cross = await searchTool.execute({ query: '部署', scope: 'all' }, execB);
    assert.doesNotMatch(cross, /open_doc/);

    // Its own scope always sees its own data, even when closed.
    const own = await searchTool.execute({ query: '部署', scope: 'session' }, execA);
    assert.match(own, /open_doc/);

    const status = await memory.execute({ action: 'status' }, execB);
    assert.match(status, /另有 1 个对话未对外开放/);

    const conversations = await contextTool.execute({ action: 'sessions' }, execB);
    assert.match(conversations, /共 1 个对话/);
    assert.match(conversations, /另有 1 个对话未对外开放/);

    // Re-opening makes it visible again.
    await scopes.setPublic(keyA, true);
    const reopened = await searchTool.execute({ query: '部署', scope: 'all' }, execB);
    assert.match(reopened, /open_doc/);
  } finally {
    restoreDshHome(previousHome);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('config schema rejects unknown keys and bad values', () => {
  const validate = (raw) => Config['~standard'].validate(raw);
  const ok = validate({ defaultTopK: 9, capabilityForget: true });
  assert.ok(ok.value);
  assert.equal(ok.value.defaultTopK, 9);
  assert.equal(ok.value.capabilityForget, true);

  // A typo in a capability name used to be silently ignored and fall back to
  // "off"; the strict validator must name it instead.
  const typo = validate({ capabilityExprot: true });
  assert.ok(typo.issues?.length > 0);
  const messages = typo.issues.map((issue) => issue.message).join('\n');
  assert.match(messages, /未知配置项 capabilityExprot/);
  assert.match(messages, /允许的键/);

  const bad = validate({ defaultTopK: '9' });
  assert.ok(bad.issues?.length > 0);
  assert.match(bad.issues[0].message, /defaultTopK 必须是/);
});

test('MCP egress lists and routes root-scoped memory tools', async () => {
  const root = tempRoot();
  try {
    const roots = [
      { root: path.join(root, 'mem-a'), workspace: path.join(root, 'work-a'), label: 'a' },
      { root: path.join(root, 'mem-b'), workspace: path.join(root, 'work-b'), label: 'b' },
    ];
    const calls = [];
    const deps = {
      version: '0.3.0',
      listRoots: () => roots,
      runTool: async (name, args, target) => {
        calls.push({ name, args, target });
        return `${name}:${args.query ?? args.text ?? ''}@${target.root}`;
      },
    };
    assert.equal(MCP_PATH, '/ai-for-memory/mcp');
    assert.ok(mcpToolNames().includes('aim_search'));
    assert.ok(mcpToolNames().includes('aim_remember'));
    assert.ok(mcpToolNames().includes('aim_related'));
    assert.ok(mcpToolNames().includes('aim_relate'));

    const init = await handleMcpMessage({
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' },
    }, deps);
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'ai-for-memory');
    assert.equal(init.result.serverInfo.version, '0.3.0');
    // Without an injected version, MCP falls back to package.json, not a
    // hand-maintained string.
    const initDefault = await handleMcpMessage({
      jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2025-06-18' },
    }, { ...deps, version: undefined });
    assert.equal(initDefault.result.serverInfo.version, packageVersion());

    const listed = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps);
    assert.ok(listed.result.tools.some((tool) => tool.name === 'aim_context_list'));
    assert.equal(listed.result.tools.find((tool) => tool.name === 'aim_search').annotations.readOnlyHint, true);
    assert.equal(listed.result.tools.find((tool) => tool.name === 'aim_remember').annotations.readOnlyHint, false);

    const limited = await handleMcpMessage(
      { jsonrpc: '2.0', id: 21, method: 'tools/list' },
      { ...deps, allowedTools: ['aim_search'] },
    );
    assert.deepEqual(limited.result.tools.map((tool) => tool.name), ['aim_search']);
    const denied = await handleMcpMessage({
      jsonrpc: '2.0', id: 22, method: 'tools/call',
      params: { name: 'aim_roots', arguments: {} },    }, { ...deps, allowedTools: ['aim_search'] });
    assert.match(denied.error.message, /未授权工具/);

    const callsBeforeNotification = calls.length;
    const notification = await handleMcpMessage({
      jsonrpc: '2.0', method: 'tools/call',
      params: { name: 'aim_search', arguments: { query: '发布', root: roots[1].root } },
    }, deps);
    assert.equal(notification, null);
    assert.equal(calls.length, callsBeforeNotification, 'a no-id tools/call must not execute');

    const search = await handleMcpMessage({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'aim_search', arguments: { query: '发布', root: roots[1].root } },
    }, deps);
    assert.equal(search.result.isError, false);
    assert.ok(search.result.content[0].text.endsWith(`@${roots[1].root}`));
    assert.equal(calls[0].target.workspace, roots[1].workspace);

    const remembered = await handleMcpMessage({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'aim_remember', arguments: { text: '发布前跑测试', root: roots[0].root } },
    }, deps);
    assert.equal(remembered.result.isError, false);
    assert.equal(calls[1].name, 'aim_memory');
    assert.equal(calls[1].args.action, 'remember');
    assert.equal(calls[1].args.scope, 'shared');
    assert.equal(calls[1].args.source, 'mcp');

    const related = await handleMcpMessage({
      jsonrpc: '2.0', id: 42, method: 'tools/call',
      params: { name: 'aim_related', arguments: { doc_id: 'k1', root: roots[1].root, depth: 3 } },
    }, deps);
    assert.equal(related.result.isError, false);
    assert.equal(calls.at(-1).name, 'aim_related');
    assert.equal(calls.at(-1).args.depth, 3);

    const relationship = await handleMcpMessage({
      jsonrpc: '2.0', id: 43, method: 'tools/call',
      params: {
        name: 'aim_relate',
        arguments: { from: 'doc:k1', to: 'concept:机械', type: 'part_of', root: roots[0].root },
      },
    }, deps);
    assert.equal(relationship.result.isError, false);
    assert.equal(calls.at(-1).name, 'aim_memory');
    assert.equal(calls.at(-1).args.action, 'relate');
    assert.equal(calls.at(-1).args.relation, 'part_of');
    assert.equal(calls.at(-1).args.scope, 'shared');
    assert.equal(calls.at(-1).args.source, 'mcp');

    const missingRoot = await handleMcpMessage({
      jsonrpc: '2.0', id: 41, method: 'tools/call',
      params: { name: 'aim_search', arguments: { query: '发布' } },
    }, deps);
    assert.equal(missingRoot.result.isError, true);
    assert.match(missingRoot.result.content[0].text, /必须显式提供 root/);

    const missing = await handleMcpMessage({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'aim_status', arguments: { root: path.join(root, 'nope') } },
    }, deps);
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /没有登记这个记忆根目录/);

    const notice = await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, deps);
    assert.equal(notice, null);
    const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 6, method: 'nope' }, deps);
    assert.equal(unknown.error.code, -32601);

    // One batch is fanned out with Promise.all, so its size is capped before any
    // tool runs; an oversized batch must not multiply the per-call budget.
    const callsBeforeBatch = calls.length;
    const tooMany = Array.from({ length: MCP_MAX_BATCH + 1 }, (_, index) => ({
      jsonrpc: '2.0',
      id: 100 + index,
      method: 'tools/call',
      params: { name: 'aim_search', arguments: { query: '发布', root: roots[0].root } },
    }));
    const overflow = await handleMcpMessage(tooMany, deps);
    assert.equal(overflow.error.code, -32600);
    assert.match(overflow.error.message, /批次最多/);
    assert.equal(calls.length, callsBeforeBatch);

    // Nested batches are not valid JSON-RPC and would recurse around the cap.
    const nested = await handleMcpMessage([[
      { jsonrpc: '2.0', id: 200, method: 'ping' },
    ]], deps);
    assert.equal(nested.length, 1);
    assert.equal(nested[0].error.code, -32600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a conversation groups by the workspace that opened it, not its live cwd', () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const workspace = path.join(root, '工作区');
    const subFolder = path.join(workspace, 'repo');
    fs.mkdirSync(subFolder, { recursive: true });

    // DSH keeps one bucket per workspace, named after the encoded path.
    const dshDir = path.join(root, 'dsh-sessions');
    const bucket = encodeWorkspace(workspace);
    fs.mkdirSync(path.join(dshDir, bucket, 'session-abc'), { recursive: true });

    const scopes = new MemoryScopes(memoryRoot, { dshSessionsDir: dshDir });
    // The conversation recorded its panel metadata while sitting in a sub-folder.
    scopes.sessionStoreFor('abc', { workspace: subFolder });
    const row = scopes.listSessions().find((item) => item.sessionId === 'abc');
    assert.ok(row, 'expected the conversation to be listed');
    assert.equal(row.workspace, workspace);

    // Encoding round-trips, including the hyphen ambiguity.
    assert.equal(resolveWorkspacePath(decodeWorkspaceBucket(bucket)), workspace);
    const hyphened = path.join(root, 'my-project');
    fs.mkdirSync(hyphened, { recursive: true });
    assert.equal(resolveWorkspacePath(decodeWorkspaceBucket(encodeWorkspace(hyphened))), hyphened);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 0.4 workspace v3 environment membership overrides the legacy session bucket', () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const legacyWorkspace = path.join(root, 'legacy-workspace');
    const currentWorkspace = path.join(root, 'environment-workspace');
    const dshDir = path.join(root, 'sessions');
    fs.mkdirSync(path.join(dshDir, encodeWorkspace(legacyWorkspace), 'session-abc'), { recursive: true });
    fs.mkdirSync(path.join(root, 'storages'), { recursive: true });
    fs.writeFileSync(path.join(root, 'storages', 'workspace.json'), JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      tables: {
        workspaces: {
          'ws-1': {
            title: '环境工作区',
            defaultEnvironmentId: 'env-1',
            sessionIds: ['session-abc'],
          },
        },
        environments: {
          'env-1': { resources: [{ kind: 'dir', path: currentWorkspace }] },
        },
      },
    }));

    assert.equal(workspaceIndex(dshDir).get('session-abc'), currentWorkspace);
    const scopes = new MemoryScopes(memoryRoot, { dshSessionsDir: dshDir });
    scopes.sessionStoreFor('abc', { workspace: path.join(legacyWorkspace, 'sub') });
    const row = scopes.listSessions().find((item) => item.sessionId === 'abc');
    assert.ok(row);
    assert.equal(row.workspace, currentWorkspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 0.4 workspaceRegistry service provides workspace paths without JSON storage', () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const legacyWorkspace = path.join(root, 'legacy-workspace');
    const liveWorkspace = path.join(root, 'sqlite-workspace');
    const dshDir = path.join(root, 'sessions');
    fs.mkdirSync(path.join(dshDir, encodeWorkspace(legacyWorkspace), 'session-live-1'), { recursive: true });
    const registry = {
      environments: {
        mainDirectory(id) { return id === 'env-live' ? liveWorkspace : ''; },
      },
      list() {
        return [{
          id: 'ws-live',
          title: '服务工作区',
          defaultEnvironmentId: 'env-live',
          sessionIds: ['session-live-1'],
        }];
      },
    };
    const index = workspaceIndex(dshDir, registry);
    assert.equal(index.get('live-1'), liveWorkspace);
    assert.equal(index.get('session-live-1'), liveWorkspace);
    const scopes = new MemoryScopes(memoryRoot, { dshSessionsDir: dshDir, workspaceRegistry: registry });
    scopes.sessionStoreFor('live-1', { workspace: path.join(legacyWorkspace, 'stale-sub') });
    const row = scopes.listSessions().find((item) => item.sessionId === 'live-1');
    assert.ok(row);
    assert.equal(row.workspace, liveWorkspace);
    const again = scopes.listSessions().find((item) => item.sessionId === 'live-1');
    assert.ok(again);
    assert.equal(again.workspace, liveWorkspace);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('workspace buckets decode to the path style DSH actually used', () => {
  // DSH's projectKey collapses `:`/`\`/`/` into one `-`; a Windows drive
  // bucket is not a POSIX absolute path and vice versa.
  assert.equal(encodeWorkspace('D:\\ai\\工作区'), '--D-ai-~5DE5~4F5C~533A--');
  assert.equal(encodeWorkspace('/tmp/工作区'), '--tmp-~5DE5~4F5C~533A--');
  // A long CJK path is truncated at 251 characters; never cut inside `~XXXX`.
  const long = encodeWorkspace(`/tmp/${'工作区'.repeat(80)}`);
  const inner = long.slice(2, -2);
  assert.ok(inner.length <= 251);
  assert.doesNotMatch(inner, /~[0-9A-F]{0,3}$/);
  assert.equal(decodeWorkspaceBucket('--D-ai-~5DE5~4F5C~533A--'), 'D:\\ai\\工作区');
  assert.equal(decodeWorkspaceBucket('--tmp-~5DE5~4F5C~533A--'), '/tmp/工作区');

  // A POSIX bucket that no longer exists must still fall back to POSIX, not
  // to a backslash pseudo-path (which used to split one workspace into many
  // panel groups).
  const fallback = resolveWorkspacePath('/definitely/missing/工作区');
  assert.equal(fallback, '/definitely/missing/工作区');
});

test('cache views invalidate across store instances and retention is archive-safe', () => {
  const root = tempRoot();
  try {
    const first = new MemoryStore(root);
    const second = new MemoryStore(root);
    first.remember({ text: '第一条跨实例缓存事实', category: 'project_facts' }, { confirm: true });
    assert.equal(second.documents().length, 1);
    // Prime second's cache, then write through first: the shared epoch must
    // make second see the new document immediately.
    assert.equal(second.documents().length, 1);
    first.remember({ text: '第二条跨实例缓存事实', category: 'project_facts' }, { confirm: true });
    assert.equal(second.documents().length, 2);
    // Cached document objects are frozen; handing them out must not let a caller
    // poison every later read within the TTL.
    const visible = first.documents()[0];
    assert.throws(() => { visible.text = 'MUTATED'; }, TypeError);
    assert.notEqual(first.documents()[0].text, 'MUTATED');

    // A staging hour file older than the cutoff stays until every record in it
    // is archived. Simulate a legacy raw line that predates auto-archiving (it
    // has no categorized copy), so the "never lose unarchived evidence" guard
    // is what the assertion exercises.
    first.stage({ content: '已经归档的旧记录', kind: 'action' });
    const stagingFile = listJsonlFiles(first.stagingDir)[0];
    const legacy = {
      dedup_id: 'legacy_raw_line',
      source_file: first.relative(stagingFile),
      entry_index: 99,
      timestamp: new Date().toISOString(),
      kind: 'action',
      content: '一条等待归档的旧记录',
      source: '',
      risk: 'low',
      verify: 'pending',
    };
    fs.appendFileSync(stagingFile, `${JSON.stringify(legacy)}\n`, 'utf8');
    const old = new Date(Date.now() - 31 * 86400000);
    fs.utimesSync(stagingFile, old, old);
    assert.equal(first.pruneStaging(30), 0);
    assert.equal(fs.existsSync(stagingFile), true);
    first.archive();
    assert.equal(fs.existsSync(stagingFile), true);
    assert.equal(first.pruneStaging(30), 1);
    assert.equal(fs.existsSync(stagingFile), false);
    assert.equal(first.archivedCount(), 2);

    // Context/decision retention is explicit; contexts are restorable data.
    const saved = first.saveContext({
      label: 'old-context', sessionId: 's1', turnFrom: 1, turnTo: 1, turnCount: 1, chars: 2,
      turns: [{ turn: 1, user: '旧', assistant: '答案' }], text: '旧 答案',
    });
    const contextFile = path.join(first.contextDir, `${saved.context_id}.json`);
    fs.utimesSync(contextFile, old, old);
    assert.equal(first.pruneContexts(30), 1);
    assert.equal(first.listContexts().length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('staging retention keeps a file with a malformed line', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.stage({ content: '归档记录', kind: 'action' });
    const stagingFile = listJsonlFiles(store.stagingDir)[0];
    store.archive();
    // One valid archived row plus one line readJsonl cannot parse. The valid
    // row must not make retention delete the damaged line's only copy.
    const validLine = fs.readFileSync(stagingFile, 'utf8').trimEnd();
    fs.writeFileSync(stagingFile, `${validLine}\n{"kind":"action","content":\n`, 'utf8');
    const old = new Date(Date.now() - 31 * 86400000);
    fs.utimesSync(stagingFile, old, old);
    assert.equal(store.pruneStaging(30), 0);
    assert.equal(fs.existsSync(stagingFile), true);

    fs.writeFileSync(stagingFile, `${validLine}\n`, 'utf8');
    fs.utimesSync(stagingFile, old, old);
    assert.equal(store.pruneStaging(30), 1);
    assert.equal(fs.existsSync(stagingFile), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a locked save reloads another process range entries before merging', () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const first = new MemoryStore(memoryRoot);
    const second = new MemoryStore(memoryRoot);
    // Prime the second store's range cache while the first store has nothing;
    // a blind write-back would drop the first store's entry.
    second._loadContextRanges();
    first.saveContext({
      label: 'first', sessionId: 's-a', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    second.saveContext({
      label: 'second', sessionId: 's-b', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'c', assistant: 'd' }], text: 'cd',
    });
    const fresh = new MemoryStore(memoryRoot);
    assert.equal(Object.keys(fresh._loadContextRanges()).length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stale range rebuild keeps an unseen live session shard', () => {
  const root = tempRoot();
  try {
    const storeRoot = path.join(root, 'memory');
    const store = new MemoryStore(storeRoot);
    const a = store.saveContext({
      label: 'a', sessionId: 's-seen', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    const b = store.saveContext({
      label: 'b', sessionId: 's-unseen', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'c', assistant: 'd' }], text: 'cd',
    });
    // Simulate a prune pass that loaded its view before session B saved: the
    // aggregate is still the old one, while B's shard is already on disk.
    const stale = store._loadContextRanges();
    delete stale['s-unseen|1|1'];
    const rootOnly = { ...JSON.parse(fs.readFileSync(store.contextRangesFile(), 'utf8')) };
    delete rootOnly['s-unseen|1|1'];
    fs.writeFileSync(store.contextRangesFile(), JSON.stringify(rootOnly), 'utf8');

    store._saveContextRanges(stale);

    assert.equal(fs.existsSync(store.contextRangesShardFile('s-unseen')), true);
    const fresh = new MemoryStore(storeRoot)._loadContextRanges();
    assert.equal(fresh['s-seen|1|1'].context_id, a.context_id);
    assert.equal(fresh['s-unseen|1|1'].context_id, b.context_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a stale index rebuild keeps an unseen live archive row', () => {
  const root = tempRoot();
  try {
    const storeRoot = path.join(root, 'memory');
    const store = new MemoryStore(storeRoot);
    store.saveContext({
      label: 'a', sessionId: 's-index-seen', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    const b = store.saveContext({
      label: 'b', sessionId: 's-index-unseen', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'c', assistant: 'd' }], text: 'cd',
    });
    const stale = store._loadContextIndex();
    delete stale.files[`${b.context_id}.json`];
    store._saveContextIndex(stale);

    assert.equal(fs.existsSync(store.contextIndexShardFile('s-index-unseen')), true);
    const fresh = new MemoryStore(storeRoot);
    assert.equal(fresh.listContexts().length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a long-lived range cache sees another process shard write', () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const reader = new MemoryStore(memoryRoot);
    const writer = new MemoryStore(memoryRoot);
    reader._loadContextRanges();
    writer.saveContext({
      label: 'other process', sessionId: 's-other', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    const ranges = reader._loadContextRanges();
    assert.equal(ranges['s-other|1|1']?.context_id, writer._contextRanges?.['s-other|1|1']?.context_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a held save lock for one session does not block another session', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory')).init();
    const slowLock = path.join(store.contextDir, `.save-${store.contextShardKey('s-slow')}.lock`);
    /** @type {(() => void) | null} */
    let release = null;
    const held = withFileLock(slowLock, () => new Promise((resolve) => {
      release = () => resolve(undefined);
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pending = store.saveContextAsync({
      label: 'fast', sessionId: 's-fast', turnFrom: 1, turnTo: 2, text: 'fast path',
    });
    const winner = await Promise.race([
      pending.then(() => 'saved'),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 500)),
    ]);
    assert.equal(winner, 'saved', 'sessions must not queue on one another');
    release?.();
    await held;
    assert.ok((await pending).context_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context sidecars are sharded per session and keep a compatibility aggregate', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const a = store.saveContext({
      label: 'a', sessionId: 's-shard-a', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    const b = store.saveContext({
      label: 'b', sessionId: 's-shard-b', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'c', assistant: 'd' }], text: 'cd',
    });
    assert.ok(fs.existsSync(store.contextRangesShardFile('s-shard-a')));
    assert.ok(fs.existsSync(store.contextRangesShardFile('s-shard-b')));
    assert.ok(fs.existsSync(store.contextIndexShardFile('s-shard-a')));
    assert.ok(fs.existsSync(store.contextIndexShardFile('s-shard-b')));
    const ranges = JSON.parse(fs.readFileSync(store.contextRangesFile(), 'utf8'));
    assert.equal(ranges['s-shard-a|1|1'].context_id, a.context_id);
    assert.equal(ranges['s-shard-b|1|1'].context_id, b.context_id);
    const index = JSON.parse(fs.readFileSync(store.contextIndexFile(), 'utf8'));
    assert.ok(index.files[`${a.context_id}.json`]);
    assert.ok(index.files[`${b.context_id}.json`]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saveContext holds a per-session lock, not the shared range lock, across the body', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    let sessionLockSeen = false;
    let rangeLockSeen = false;
    const original = store._saveContextLocked;
    store._saveContextLocked = (input, ranges) => {
      sessionLockSeen = fs.readdirSync(store.contextDir)
        .some((name) => name.startsWith('.save-') && name.endsWith('.lock'));
      rangeLockSeen = fs.existsSync(`${store.contextRangesFile()}.lock`);
      return original.call(store, input, ranges);
    };
    store.saveContext({
      label: 'locked', sessionId: 's-lock', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    assert.equal(sessionLockSeen, true);
    // The range lock is deliberately released before the body so another
    // conversation can archive at the same time; it is reacquired only for the
    // short ranges/index write-back.
    assert.equal(rangeLockSeen, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saving in two conversations uses different per-session lock files', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const locks = new Set();
    const original = store._saveContextLocked;
    store._saveContextLocked = (input, ranges) => {
      for (const name of fs.readdirSync(store.contextDir)) {
        if (name.startsWith('.save-') && name.endsWith('.lock')) locks.add(name);
      }
      return original.call(store, input, ranges);
    };
    store.saveContext({
      label: 'a', sessionId: 's-lock-a', turnFrom: 1, turnTo: 1, chars: 1,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'a',
    });
    store.saveContext({
      label: 'b', sessionId: 's-lock-b', turnFrom: 1, turnTo: 1, chars: 1,
      turns: [{ turn: 1, user: 'c', assistant: 'd' }], text: 'b',
    });
    assert.equal(locks.size, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent conversations archive without dropping each other ranges', async () => {
  const root = tempRoot();
  try {
    const memoryRoot = path.join(root, 'memory');
    const storeUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'store.js')).href;
    const child = path.join(root, 'saver.mjs');
    fs.writeFileSync(child, [
      `import { MemoryStore } from ${JSON.stringify(storeUrl)};`,
      'const root = process.argv[2];',
      'const sessionId = process.argv[3];',
      'const store = new MemoryStore(root).init();',
      'for (let i = 1; i <= 5; i += 1) {',
      '  store.saveContext({',
      '    label: sessionId + "-" + i, sessionId, turnFrom: i, turnTo: i, chars: 2,',
      '    turns: [{ turn: i, user: "a", assistant: "b" }], text: "ab",',
      '  });',
      '}',
    ].join('\n'));
    const workers = ['s-concurrent-a', 's-concurrent-b'].map((sessionId) => new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [child, memoryRoot, sessionId], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      cp.stderr.on('data', (chunk) => { stderr += chunk; });
      cp.on('exit', (code) => (code === 0 ? resolve(undefined) : reject(new Error(`saver exited ${code}: ${stderr}`))));
      cp.on('error', reject);
    }));
    await Promise.all(workers);
    const fresh = new MemoryStore(memoryRoot);
    assert.equal(fresh.listContexts().length, 10);
    assert.equal(Object.keys(fresh._loadContextRanges()).length, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a window archived again updates one file instead of adding a near copy', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const first = store.saveContext({
      label: 'auto-pressure-5pct', sessionId: 's-dup', turnFrom: 1, turnTo: 2, chars: 10,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'a',
    });
    // A long task re-enters the same window many times as it grows. One archive
    // per reset is what turned a single conversation into thousands of near
    // copies (hundreds of megabytes) that every listing had to parse.
    const second = store.saveContext({
      label: 'auto-pressure-6pct', sessionId: 's-dup', turnFrom: 1, turnTo: 2, chars: 30,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }, { turn: 2, user: 'c', assistant: 'd' }], text: 'abcd',
    });
    assert.equal(second.context_id, first.context_id);
    assert.equal(store.listContexts().length, 1);
    assert.equal(store.loadContext(first.context_id).turn_count, 2);

    // A re-clear that carries nothing new (a subset of the same window) leaves
    // the stored archive as it is instead of rewriting identical bytes.
    const third = store.saveContext({
      label: 'auto-pressure-6pct', sessionId: 's-dup', turnFrom: 1, turnTo: 2, chars: 5,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'a',
    });
    assert.equal(third.context_id, first.context_id);
    assert.equal(third.turn_count, 2);
    assert.equal(store.loadContext(first.context_id).turn_count, 2);

    // A different window is still a separate archive.
    const other = store.saveContext({
      label: 'auto-pressure-6pct', sessionId: 's-dup', turnFrom: 3, turnTo: 4, chars: 8,
      turns: [{ turn: 3, user: 'e', assistant: 'f' }], text: 'ef',
    });
    assert.notEqual(other.context_id, first.context_id);
    assert.equal(store.listContexts().length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('re-saving a window preserves non-monotonic raw event order', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const raw = (seq, text) => ({
      type: 'assistant/message', seq, data: { text },
    });
    const window = { sessionId: 's-order', turnFrom: 1, turnTo: 1, label: 'order' };
    const first = store.saveContext({
      ...window,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }],
      text: 'a',
      chars: 1,
      raw_events: [raw(20, 'twenty'), raw(10, 'ten')],
    });
    // The incoming array is deliberately in numeric order. A merge must not
    // reorder the already archived [20, 10], because restore renders array
    // order and seq is an identity, not a clock.
    const second = store.saveContext({
      ...window,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }, { turn: 2, user: 'c', assistant: 'd' }],
      text: 'abcd',
      chars: 4,
      raw_events: [raw(10, 'ten'), raw(20, 'twenty'), raw(30, 'thirty')],
    });
    assert.equal(second.context_id, first.context_id);
    const stored = store.loadContext(first.context_id);
    assert.deepEqual(stored.raw_events.map((event) => event.seq), [20, 10, 30]);
    assert.equal(stored.raw_events[2].data.text, 'thirty');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a re-clear with unchanged raw seqs keeps newly completed turns and summary', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const raw = [100, 101, 102].map((seq) => ({
      type: 'assistant/message', seq, data: { text: `event ${seq}` },
    }));
    const window = {
      label: 'auto-pressure', sessionId: 's-body', turnFrom: 1, turnTo: 1,
    };
    const first = store.saveContext({
      ...window, chars: 10,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }],
      text: 'a',
      raw_events: raw,
    });
    // The finished turn count, rendered text and summary can grow while the
    // incoming raw seq set is completely unchanged.
    const second = store.saveContext({
      ...window, chars: 40,
      turns: [
        { turn: 1, user: 'a', assistant: 'b' },
        { turn: 2, user: 'c', assistant: 'd' },
      ],
      text: 'abcd',
      model_summary: '新增完成轮次',
      raw_events: raw,
    });
    assert.equal(second.context_id, first.context_id);
    assert.equal(store.listContexts().length, 1);
    const stored = store.loadContext(first.context_id);
    assert.equal(stored.turn_count, 2);
    assert.equal(stored.chars, 40);
    assert.equal(stored.text, 'abcd');
    assert.equal(stored.model_summary, '新增完成轮次');
    assert.deepEqual(stored.raw_events.map((event) => event.seq), [100, 101, 102]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('disjoint partial-reset batches in one turn stay in the archive', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const batch = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => ({
      type: 'assistant/message',
      seq: from + index,
      data: { text: `event ${from + index}` },
    }));
    const window = {
      label: 'auto-pressure', sessionId: 's-part', turnFrom: 1, turnTo: 1, chars: 10,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }],
    };
    // A partial (mid-turn) pressure reset clears steps 100..129; the next clear
    // in the same turn clears the *next* steps 130..149. The turn bounds are
    // identical, so counting rows treated the new batch as "no new content" and
    // dropped it.
    const first = store.saveContext({ ...window, text: 'first', raw_events: batch(100, 129) });
    const second = store.saveContext({ ...window, text: 'second', raw_events: batch(130, 149) });
    assert.equal(second.context_id, first.context_id);
    assert.equal(store.listContexts().length, 1);
    const merged = store.loadContext(first.context_id);
    assert.deepEqual(merged.raw_events.map((event) => event.seq),
      Array.from({ length: 50 }, (_, index) => 100 + index));

    // Re-clearing only the older batch must not replace the newer one either.
    const third = store.saveContext({ ...window, text: 'third', raw_events: batch(100, 119) });
    assert.equal(third.context_id, first.context_id);
    assert.deepEqual(store.loadContext(first.context_id).raw_events.map((event) => event.seq),
      Array.from({ length: 50 }, (_, index) => 100 + index));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cache rejects an equal-length rewrite under a coarse clock', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const file = path.join(root, 'coarse.json');
    fs.writeFileSync(file, JSON.stringify({ text: 'aaaa' }), 'utf8');
    // A whole-second mtime is what network/synced mounts report; within that
    // tick an equal-length rewrite keeps mtime and size identical.
    const coarseTick = Math.floor(Date.now() / 1000) * 1000;
    fs.utimesSync(file, new Date(coarseTick), new Date(coarseTick));
    const meta = store._statOf(file);
    assert.equal(meta.mtimeMs % 1000, 0);
    const entry = { ...store._cacheMetaOf(file, meta), value: { text: 'aaaa' } };

    fs.writeFileSync(file, JSON.stringify({ text: 'bbbb' }), 'utf8');
    fs.utimesSync(file, new Date(coarseTick), new Date(coarseTick));
    const after = store._statOf(file);
    assert.equal(after.size, meta.size);
    assert.equal(after.mtimeMs, meta.mtimeMs);

    // On the coarse mount ctime and the write generation are identical too;
    // only the content digest can tell the two versions apart.
    const sameMeta = { ...entry, ctimeMs: after.ctimeMs, gen: after.gen };
    assert.equal(store._cacheEntryFresh(file, after, sameMeta), false,
      'an equal-length rewrite in one coarse tick must not reuse the old parse');
    // A rewrite that changes length is already caught by size.
    fs.writeFileSync(file, JSON.stringify({ text: 'longer' }), 'utf8');
    assert.equal(store._cacheEntryFresh(file, store._statOf(file), sameMeta), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a context listing detects an equal-length rewrite instead of trusting mtime+size', () => {
  const root = tempRoot();
  try {
    const storeRoot = path.join(root, 'memory');
    const store = new MemoryStore(storeRoot);
    const first = store.saveContext({
      label: 'auto-pressure-6pct', sessionId: 's-index', turnFrom: 1, turnTo: 2, chars: 10,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'hello world',
    });
    const indexFile = path.join(storeRoot, 'context-index.json');
    // The sidecar is written by the archive save and must cover that archive.
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(Object.keys(index.files).length, 1);

    const archive = path.join(storeRoot, 'contexts', `${first.context_id}.json`);
    const stat = fs.statSync(archive);
    // Same length, still valid JSON, different text, and the timestamps are
    // reset to the old values: mtime+size alone cannot see this rewrite. The
    // sidecar's ctime/digest comparison must, or the listing would keep serving
    // a body that no longer exists on disk (a long task leaves hundreds of
    // archives of ~150 MB, far more than the file cache can hold).
    const body = fs.readFileSync(archive, 'utf8').replace('hello world', 'HELLO WORLD');
    assert.equal(body.length, fs.statSync(archive).size);
    fs.writeFileSync(archive, body, 'utf8');
    fs.utimesSync(archive, stat.atime, stat.mtime);
    // Windows keeps whole-millisecond file times, so re-align the sidecar with
    // the timestamp the filesystem actually retained.
    const after = fs.statSync(archive);
    const aligned = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    aligned.files[`${first.context_id}.json`].mtimeMs = after.mtimeMs;
    aligned.files[`${first.context_id}.json`].size = after.size;
    fs.writeFileSync(indexFile, JSON.stringify(aligned), 'utf8');

    const fresh = new MemoryStore(storeRoot);
    assert.equal(fresh.listContexts()[0].text, 'HELLO WORLD');

    // A torn index only costs one rebuild: the body is parsed again.
    fs.rmSync(indexFile, { force: true });
    fs.writeFileSync(archive, body.replace('HELLO WORLD', 'HELLO WORLD!'), 'utf8');
    // The view cache is shared per root and keyed by an epoch, so bump it the
    // same way a real write does before the next listing runs.
    new MemoryStore(storeRoot)._bumpEpoch();
    const rebuilt = new MemoryStore(storeRoot);
    assert.equal(rebuilt.listContexts()[0].text, 'HELLO WORLD!');
    assert.equal(Object.keys(JSON.parse(fs.readFileSync(indexFile, 'utf8')).files).length, 1);

    // A deleted archive is pruned from the sidecar instead of lingering.
    fs.rmSync(archive, { force: true });
    new MemoryStore(storeRoot)._bumpEpoch();
    assert.deepEqual(new MemoryStore(storeRoot).listContexts(), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(indexFile, 'utf8')).files, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the range index rebuilds from archive headers and skips unreadable files', () => {
  const root = tempRoot();
  try {
    const storeRoot = path.join(root, 'memory');
    const store = new MemoryStore(storeRoot);
    store.saveContext({
      label: 'a', sessionId: 's-rb', turnFrom: 1, turnTo: 1, chars: 5,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'x'.repeat(4000),
    });
    store.saveContext({
      label: 'a', sessionId: 's-rb', turnFrom: 2, turnTo: 3, chars: 9,
      turns: [{ turn: 2, user: 'c', assistant: 'd' }], text: 'y'.repeat(4000),
    });
    // A torn archive must not block the rebuild, and must not be indexed.
    fs.writeFileSync(path.join(storeRoot, 'contexts', 'context_19990101_000000_dead.json'), 'not json', 'utf8');
    fs.rmSync(path.join(storeRoot, 'context-ranges.json'), { force: true });

    const fresh = new MemoryStore(storeRoot);
    assert.equal(fresh.rebuildContextRanges(), 2);
    const ranges = JSON.parse(fs.readFileSync(path.join(storeRoot, 'context-ranges.json'), 'utf8'));
    assert.deepEqual(Object.keys(ranges).sort(), ['s-rb|1|1', 's-rb|2|3']);
    // The header carries the full range, so a coalesced window keeps working.
    assert.equal(ranges['s-rb|2|3'].turns, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retention prunes the archive file and its sidecar entries together', () => {
  const root = tempRoot();
  try {
    const storeRoot = path.join(root, 'memory');
    const store = new MemoryStore(storeRoot);
    const old = store.saveContext({
      label: 'a', sessionId: 's-ret', turnFrom: 1, turnTo: 1, chars: 5,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'a',
    });
    const kept = store.saveContext({
      label: 'a', sessionId: 's-ret', turnFrom: 2, turnTo: 2, chars: 5,
      turns: [{ turn: 2, user: 'c', assistant: 'd' }], text: 'c',
    });
    const ghost = store.saveContext({
      label: 'ghost', sessionId: 's-ghost', turnFrom: 1, turnTo: 1, chars: 5,
      turns: [{ turn: 1, user: 'e', assistant: 'f' }], text: 'e',
    });
    const oldFile = path.join(storeRoot, 'contexts', `${old.context_id}.json`);
    const ghostFile = path.join(storeRoot, 'contexts', `${ghost.context_id}.json`);
    const past = new Date(Date.now() - 5 * 86400000);
    fs.utimesSync(oldFile, past, past);
    fs.utimesSync(ghostFile, past, past);

    assert.equal(store.pruneContexts(1), 2);
    // A range entry left pointing at a deleted archive would make the next reset
    // reuse an id that no longer resolves.
    const ranges = JSON.parse(fs.readFileSync(path.join(storeRoot, 'context-ranges.json'), 'utf8'));
    assert.equal(ranges['s-ret|1|1'], undefined);
    assert.equal(ranges['s-ret|2|2'].context_id, kept.context_id);
    const index = JSON.parse(fs.readFileSync(path.join(storeRoot, 'context-index.json'), 'utf8'));
    assert.deepEqual(Object.keys(index.files), [`${kept.context_id}.json`]);
    // The session whose only archive was pruned must not leave a shard behind:
    // a new process would merge that ghost back into the aggregate.
    assert.equal(fs.existsSync(store.contextRangesShardFile('s-ghost')), false);
    assert.equal(fs.existsSync(store.contextIndexShardFile('s-ghost')), false);
    const fresh = new MemoryStore(storeRoot);
    const freshRanges = fresh._loadContextRanges();
    assert.equal(freshRanges['s-ghost|1|1'], undefined);
    assert.equal(freshRanges['s-ret|1|1'], undefined);
    assert.equal(freshRanges['s-ret|2|2'].context_id, kept.context_id);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auto activity retention removes only old decision_auto records', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    const old = new Date(Date.now() - 100 * 86400000);
    store.recordDecision({
      decision_id: 'decision_auto_t1_aaaaaaaa', decision: '常规活动', outcome: 'observed', kind: 'activity',
    });
    store.recordDecision({
      decision_id: 'decision_auto_t2_bbbbbbbb', decision: '最近的常规活动', outcome: 'observed', kind: 'activity',
    });
    store.recordDecision({
      decision_id: 'decision_abcd1234', decision: '用户审查过的决定', outcome: 'approved', kind: 'review',
    });
    const autoOld = path.join(store.decisionDir, 'decision_auto_t1_aaaaaaaa.json');
    const reviewOld = path.join(store.decisionDir, 'decision_abcd1234.json');
    fs.utimesSync(autoOld, old, old);
    fs.utimesSync(reviewOld, old, old);

    const removed = store.pruneRetention();
    assert.equal(removed.autoDecisions, 1);
    assert.equal(removed.decisions, 0);
    assert.equal(fs.existsSync(autoOld), false);
    // An old reviewed decision and a recent auto record both survive.
    assert.equal(fs.existsSync(reviewOld), true);
    assert.equal(fs.existsSync(path.join(store.decisionDir, 'decision_auto_t2_bbbbbbbb.json')), true);
    assert.equal(store.decisionStats().total, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decisionRecords serves review, auto and combined views from one scan', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory'));
    store.recordDecision({
      decision_id: 'decision_review_cache_old', decision: 'old review', outcome: 'approved',
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    store.recordDecision({
      decision_id: 'decision_review_cache', decision: 'new review', outcome: 'approved',
      timestamp: '2026-01-03T00:00:00.000Z',
    });
    store.recordDecision({
      decision_id: 'decision_auto_cache_old', decision: 'old auto', outcome: 'observed', origin: 'auto',
      timestamp: '2026-01-02T00:00:00.000Z',
    });
    store.recordDecision({
      decision_id: 'decision_auto_cache', decision: 'new auto', outcome: 'observed', origin: 'auto',
      timestamp: '2026-01-04T00:00:00.000Z',
    });
    const original = store._readJsonCached.bind(store);
    let reads = 0;
    store._readJsonCached = (/** @type {any} */ file, /** @type {any} */ meta) => {
      reads += 1;
      return original(file, meta);
    };
    assert.deepEqual(
      store.decisionRecords(10).map((row) => row.decision_id),
      ['decision_review_cache', 'decision_review_cache_old'],
    );
    const firstReads = reads;
    assert.ok(firstReads >= 4);
    assert.equal(store.decisionRecords(10, { onlyAuto: true }).length, 2);
    assert.deepEqual(
      store.decisionRecords(10, { includeAuto: true }).map((row) => row.decision_id),
      ['decision_auto_cache', 'decision_review_cache', 'decision_auto_cache_old', 'decision_review_cache_old'],
    );
    assert.equal(reads, firstReads, 'review and auto views share the cached scan');
    assert.equal(store.decisionRecords(20).length, 2);
    assert.ok(reads > firstReads, 'a wider limit rescans instead of serving a short cache');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('process-wide file caches stay bounded by entries and bytes', () => {
  // Entry budget: reading an entry refreshes it, so the least recently used one
  // is the one that leaves.
  const entries = new BoundedCache({ maxEntries: 2 });
  entries.set('a', 1);
  entries.set('b', 2);
  assert.equal(entries.get('a'), 1);
  entries.set('c', 3);
  assert.equal(entries.get('b'), undefined);
  assert.equal(entries.get('a'), 1);
  assert.equal(entries.get('c'), 3);
  assert.equal(entries.size, 2);

  // Byte budget uses the source file size as the weight.
  const bytes = new BoundedCache({ maxEntries: 10, maxBytes: 25 });
  bytes.set('x', 'x', 10);
  bytes.set('y', 'y', 10);
  bytes.set('z', 'z', 10); // 30 > 25: evicts x
  assert.equal(bytes.get('x'), undefined);
  assert.equal(bytes.get('y'), 'y');
  assert.equal(bytes.get('z'), 'z');

  // One file larger than the whole budget is not retained, and it must not
  // flush the smaller entries that still fit.
  bytes.set('huge', 'huge', 1000);
  assert.equal(bytes.get('huge'), undefined);
  assert.equal(bytes.size, 2);
  assert.equal(bytes.bytes, 20);

  // Deleting refunds the weight, so later values can still be cached.
  bytes.delete('y');
  assert.equal(bytes.bytes, 10);
  bytes.set('w', 'w', 20); // 30 > 25: evicts z
  assert.equal(bytes.get('w'), 'w');
  assert.equal(bytes.get('z'), undefined);
});

test('model catalog does not advertise an absolute modelPath as runnable', () => {
  const root = tempRoot();
  try {
    const modelDir = path.join(root, 'models', 'Embedding', 'abs');
    fs.mkdirSync(modelDir, { recursive: true });
    const outside = path.join(root, 'outside.gguf');
    fs.writeFileSync(outside, '');
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({
      model: 'abs', modelPath: outside,
    }));
    const row = listLocalModels(path.join(root, 'models')).categories
      .find((category) => category.name === 'Embedding').models[0];
    assert.equal(row.runnable, false);
    assert.match(row.error, /相对路径/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cloud API registry writes only DSH pi-ai providers and keeps keys in credentials', async () => {
  /** @type {any} */
  let config = { providers: {} };
  const keys = new Map();
  const entry = { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } };
  const editor = {
    entries: () => [entry],
    configuration: () => [{ entry, inherited: {}, override: config }],
    edit: async (_entry, change) => { config = change(config); },
  };
  const credentials = {
    async set(ref, value) { keys.set(ref, value); },
    async unset(ref) { keys.delete(ref); },
    async describe(ref) { return { configured: keys.has(ref), masked: keys.has(ref) ? 'sk-…' : '' }; },
  };
  const services = { editor, credentials, registryDir: tempRoot() };

  const saved = await saveCloudProvider(services, {
    provider: 'acme-gateway',
    display_name: 'Acme',
    base_url: 'https://1.1.1.1/v1',
    api: 'openai-completions',
    models: ['chat-a', 'chat-b'],
    api_key: 'sk-secret',
  });
  assert.equal(saved.provider, 'acme-gateway');
  assert.equal(keys.get(saved.credential_ref), 'sk-secret');
  assert.equal(config.providers['acme-gateway'].displayName, 'Acme');
  assert.deepEqual(config.providers['acme-gateway'].models.map((model) => model.id), ['chat-a', 'chat-b']);
  const listed = await listCloudProviders(services);
  assert.equal(listed.available, true);
  assert.equal(listed.providers[0].has_key, true);
  assert.equal(listed.providers[0].models.length, 2);

  // A second save without a key must keep the existing credential.
  await saveCloudProvider(services, {
    provider: 'acme-gateway',
    base_url: 'https://1.1.1.1/v2',
    models: ['chat-a'],
  });
  assert.equal(keys.get(saved.credential_ref), 'sk-secret');
  assert.equal(config.providers['acme-gateway'].baseURL, 'https://1.1.1.1/v2');

  const removed = await removeCloudProvider(services, 'acme-gateway');
  assert.equal(removed.removed, 'acme-gateway');
  assert.equal(config.providers['acme-gateway'], undefined);
  assert.equal(keys.has(saved.credential_ref), false);

  const probe = await probeCloudApi({
    base_url: 'https://gateway.example/v1',
    api: 'openai-completions',
    api_key: 'sk-test',
  }, async () => ({
    ok: true,
    status: 200,
    async json() { return { data: [{ id: 'chat-a' }, { id: 'chat-b' }] }; },
  }), { lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.models, ['chat-a', 'chat-b']);

  // A fake clock proves the exact-model RPM window without sleeping a minute.
  let clock = 0;
  const limiter = createCloudLimiter(services.registryDir, {
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    // This test deliberately advances the fake clock past a full RPM window;
    // give it a budget larger than that window so the limiter qualifies.
    maxWaitMs: 120_000,
  });
  saveModelLimit(services.registryDir, 'acme-gateway', 'chat-a', { enabled: true, rpm: 2, tpm: '2M' });
  assert.equal(readCloudLimits(services.registryDir).models[0].tpm, 2_000_000);
  assert.equal(readCloudLimits(services.registryDir).models[0].enabled, true);
  const limitRow = readCloudLimits(services.registryDir).models[0];
  const firstReservation = await limiter.reserve(limitRow, 1, 1);
  firstReservation?.settle(1, 1);
  const secondReservation = await limiter.reserve(limitRow, 1, 1);
  secondReservation?.settle(1, 1);
  const thirdReservation = await limiter.reserve(limitRow, 1, 1);
  thirdReservation?.settle(1, 1);
  assert.ok(clock >= 60_000, `third request should wait for the minute window, clock=${clock}`);
  // A different model is untouched even though the provider has a limit.
  assert.equal(readModelLimit(services.registryDir, 'acme-gateway', 'chat-b'), null);

  // QPS + concurrency are separate windows; settling releases the slot.
  saveModelLimit(services.registryDir, 'acme-gateway', 'chat-a', {
    enabled: true, qps: 1, concurrency: 1,
  });
  const qlimit = readCloudLimits(services.registryDir).models[0];
  const first = await limiter.reserve(qlimit, 1, 1);
  let secondDone = false;
  const second = limiter.reserve(qlimit, 1, 1).then((value) => { secondDone = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondDone, false, 'second request must wait for the in-flight slot');
  first?.settle(1, 1);
  const qpsSecond = await second;
  assert.equal(secondDone, true);
  qpsSecond?.settle(1, 1);
  assert.ok(clock > 60_000, 'QPS wait should also advance the fake clock');
  fs.rmSync(services.registryDir, { recursive: true, force: true });
});

test('the parsed limit file is cached until the file changes', () => {
  const registryDir = tempRoot();
  try {
    saveModelLimit(registryDir, 'acme', 'chat-a', { enabled: true, rpm: 5 });
    const first = readCloudLimits(registryDir);
    const second = readCloudLimits(registryDir);
    assert.equal(first, second, 'an unchanged file is parsed once');
    // A panel save invalidates the snapshot in this process.
    saveModelLimit(registryDir, 'acme', 'chat-a', { enabled: true, rpm: 7 });
    const third = readCloudLimits(registryDir);
    assert.notEqual(third, first);
    assert.equal(third.models[0].rpm, 7);
    // An external write is noticed by mtime/size even without the panel.
    fs.writeFileSync(
      path.join(registryDir, 'cloud-rate-limits.json'),
      JSON.stringify({ version: 3, models: [{ provider: 'acme', model: 'chat-a', enabled: true, rpm: 9000 }] }),
    );
    assert.equal(readCloudLimits(registryDir).models[0].rpm, 9000);
  } finally {
    fs.rmSync(registryDir, { recursive: true, force: true });
  }
});

test('extra model root and global llama-server path fill discovery gaps', () => {
  const root = tempRoot();
  try {
    const customModels = path.join(root, 'outside-models');
    const modelDir = path.join(customModels, 'Embedding', 'custom');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'custom.gguf'), '');
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'custom' }));

    const catalog = listLocalModels('', customModels);
    assert.equal(catalog.roots[0].dir, path.resolve(customModels));
    assert.equal(catalog.roots[0].source, 'custom');
    assert.ok(catalog.categories.some((category) => category.models.some((model) => model.id === 'Embedding/custom')));

    const binDir = path.join(root, 'llama.cpp');
    fs.mkdirSync(binDir);
    const binaryName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    fs.writeFileSync(path.join(binDir, binaryName), '');
    if (process.platform !== 'win32') fs.chmodSync(path.join(binDir, binaryName), 0o755);

    const resolved = resolveModel({
      modelsRoot: customModels,
      modelId: 'Embedding/custom',
      defaultBinary: binDir,
    });
    assert.equal(resolved.ok, true, resolved.error);
    assert.equal(resolved.model.binary, path.join(binDir, binaryName));

    // A model-local binary still wins over the global fallback.
    const own = path.join(root, 'llama-server-own');
    fs.writeFileSync(own, '');
    if (process.platform !== 'win32') fs.chmodSync(own, 0o755);
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'custom', binary: own }));
    const ownResolved = resolveModel({
      modelsRoot: customModels,
      modelId: 'Embedding/custom',
      defaultBinary: binDir,
    });
    assert.equal(ownResolved.ok, true, ownResolved.error);
    assert.equal(ownResolved.model.binary, own);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('llama-server command lines map back to model paths and ports', () => {
  const windows = parseLlamaServerCommandLine(String.raw`"C:\tools\llama-server.exe" -m "C:\Users\me\.dsh\ai-for-memory\models\Embedding\fake\fake.gguf" --host 127.0.0.1 --port 61175 --embeddings`);
  assert.equal(windows?.port, 61175);
  assert.equal(windows?.modelPath, String.raw`C:\Users\me\.dsh\ai-for-memory\models\Embedding\fake\fake.gguf`);
  const posix = parseLlamaServerCommandLine("/opt/llama.cpp/llama-server -m '/models/Embedding/a b/a.gguf' --port 62136 --reranking");
  assert.equal(posix?.port, 62136);
  assert.equal(posix?.modelPath, '/models/Embedding/a b/a.gguf');
  assert.equal(parseLlamaServerCommandLine('node fake-server.js -m x --port 1'), null);
  assert.equal(parseLlamaServerCommandLine('llama-server -m x'), null);
});

test('engine ownership is scoped to this DSH profile, not a shared models root', async () => {
  assert.equal(isCurrentDshChild({ ppid: process.pid }), true);
  assert.equal(isCurrentDshChild({ ppid: process.pid + 1 }), false);
  assert.equal(isCurrentDshChild({}), false);

  const root = tempRoot();
  try {
    const models = path.join(root, 'models');
    const modelDir = path.join(models, 'Embedding', 'shared');
    fs.mkdirSync(modelDir, { recursive: true });
    const modelPath = path.join(modelDir, 'shared.gguf');
    fs.writeFileSync(modelPath, '');
    fs.writeFileSync(path.join(modelDir, 'model.json'), JSON.stringify({ model: 'shared' }));
    const lockFile = path.join(models, '.engine.lock');
    const row = {
      id: 'Embedding/shared',
      pid: process.pid,
      port: await freePort(),
      model: 'shared',
      modelPath,
      baseUrl: 'http://127.0.0.1:1',
      command: 'llama-server',
      startedAt: new Date().toISOString(),
    };
    // Another profile's row: do not adopt it and do not delete its journal.
    fs.writeFileSync(lockFile, JSON.stringify({
      version: 1,
      engines: [{ ...row, owner: 'another-profile' }],
    }));
    assert.deepEqual(await restoreLocalEngines({ modelsRoot: models }), []);
    assert.equal(fs.existsSync(lockFile), true);

    // A legacy row has no owner; with no matching child, leave it alone too.
    fs.writeFileSync(lockFile, JSON.stringify({ version: 1, engines: [row] }));
    assert.deepEqual(await restoreLocalEngines({ modelsRoot: models }), []);
    assert.equal(fs.existsSync(lockFile), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('external endpoint config keeps per-kind API keys for panel probes', () => {
  const config = externalConfigFrom({
    externalBaseUrl: 'http://main:8080',
    externalModel: 'chat',
    externalEmbedBaseUrl: 'http://embed:8081',
    externalEmbedModel: 'embed',
    externalEmbedApiKey: 'embed-key',
    externalRerankBaseUrl: 'http://rerank:8082',
    externalRerankModel: 'rerank',
    externalRerankApiKey: 'rerank-key',
    externalApiKey: 'main-key',
    externalTimeoutMs: 1234,
  });
  assert.equal(config.apiKey, 'main-key');
  assert.equal(config.embedApiKey, 'embed-key');
  assert.equal(config.rerankApiKey, 'rerank-key');
  assert.equal(embedEndpoint(config).apiKey, 'embed-key');
  assert.equal(rerankEndpoint(config).apiKey, 'rerank-key');
  assert.equal(config.timeoutMs, 1234);
});

test('file-manager spawn errors resolve as errors instead of crashing', async () => {
  let handlers = {};
  const failedChild = {
    unref() {},
    once(event, callback) { handlers[event] = callback; },
  };
  const failed = openInFileManager('/tmp/memory', () => failedChild);
  handlers.error(Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' }));
  assert.deepEqual(await failed, {
    ok: false,
    error: `无法打开文件管理器（${process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'}）：ENOENT`,
  });

  let unreffed = false;
  handlers = {};
  const okChild = {
    unref() { unreffed = true; },
    once(event, callback) { handlers[event] = callback; },
  };
  const opened = openInFileManager('/tmp/memory', () => okChild);
  handlers.spawn();
  assert.deepEqual(await opened, { ok: true });
  assert.equal(unreffed, true);

  const thrown = await openInFileManager('/tmp/memory', () => {
    throw new Error('spawn failed synchronously');
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /spawn failed synchronously/);
});

test('panel external probe sends the per-kind API keys', async () => {
  const handlers = new Map();
  const ctx = {
    inject(_names, callback) {
      callback({
        webServer: {
          register({ path, handler }) {
            handlers.set(path, handler);
            return () => {};
          },
        },
        effect(fn) {
          return fn();
        },
      });
    },
  };
  const root = tempRoot();
  const originalFetch = globalThis.fetch;
  const calls = [];
  try {
    installApi(ctx, {
      config: {
        externalBaseUrl: 'http://main:8080',
        externalEmbedBaseUrl: 'http://embed:8081',
        externalEmbedApiKey: 'embed-key',
        externalRerankBaseUrl: 'http://rerank:8082',
        externalRerankApiKey: 'rerank-key',
        externalApiKey: 'main-key',
      },
      registryDir: root,
    });
    const handler = handlers.get('/ai-for-memory/api/external');
    assert.equal(typeof handler, 'function');

    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), auth: init?.headers?.authorization ?? '' });
      if (String(url).endsWith('/health')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ status: 'ok' }),
        };
      }
      return { ok: false, status: 500, text: async () => 'down' };
    };
    let body = '';
    const response = {
      headersSent: false,
      setHeader() {},
      writeHead() { this.headersSent = true; },
      end(chunk) { body += chunk ?? ''; },
    };
    const request = {
      method: 'GET',
      url: '/ai-for-memory/api/external?deep=1',
      headers: { host: '127.0.0.1:59164', 'sec-fetch-site': 'same-origin' },
      socket: { remoteAddress: '127.0.0.1', localPort: 59164 },
    };
    await handler(request, response);
    const parsed = JSON.parse(body);
    assert.equal(parsed.ok, true);
    const embedCall = calls.find((call) => call.url.endsWith('/v1/embeddings'));
    const rerankCall = calls.find((call) => call.url.endsWith('/v1/rerank'));
    assert.equal(embedCall?.auth, 'Bearer embed-key', JSON.stringify(calls));
    assert.equal(rerankCall?.auth, 'Bearer rerank-key', JSON.stringify(calls));
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive honours model-chosen categories and ignores unknown ones', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-archive-override-'));
  const store = new MemoryStore(dir);
  store.init();
  const first = store.stage({ kind: 'action', content: '第一条记录' });
  const second = store.stage({ kind: 'action', content: '第二条记录' });
  const stats = store.archive({ categories: { [first.dedup_id]: 'ui_maps', [second.dedup_id]: 'not_a_category' } });
  // The kind-based copy already exists (materialised at stage time); the
  // recategorised record is moved to exactly one file, not tagged twice.
  assert.equal(stats.archived, 1);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.reclassified, 1);
  const uiMaps = store.archiveEntries('ui_maps', 20);
  assert.equal(uiMaps.length, 1);
  assert.equal(uiMaps[0].content, '第一条记录');
  // The unknown override falls back to the kind-based route and stays there.
  const actions = store.archiveEntries('action_logs', 20);
  assert.ok(actions.some((row) => row.content === '第二条记录'));
  assert.equal(actions.some((row) => row.content === '第一条记录'), false);
  // A moved record is counted exactly once globally and in each category.
  assert.equal(store.archivedCount(), 2);
  assert.equal(store.archivedCount('ui_maps'), 1);
  assert.equal(store.archivedCount('action_logs'), 1);
});

test('archive entry projection cache reuses unchanged files and sees external edits', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.stage({ kind: 'action', content: '缓存前的归档内容' });
    store.archive();
    const first = store.archiveEntries('action_logs', 20);
    assert.equal(first[0].content, '缓存前的归档内容');
    const second = store.archiveEntries('action_logs', 20);
    assert.deepEqual(second, first);

    const file = store.categoryFile('action_logs');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim() !== '');
    const edited = lines.map((line) => {
      const row = JSON.parse(line);
      if (row.type === 'ARCHIVE_ENTRY') row.content = '外部手改后的归档内容';
      return JSON.stringify(row);
    });
    fs.writeFileSync(file, `${edited.join('\n')}\n`, 'utf8');
    const reread = store.archiveEntries('action_logs', 20);
    assert.equal(reread[0].content, '外部手改后的归档内容');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('default model configuration lives under DSH home, not the plugin install root', () => {
  const root = tempRoot();
  const previousHome = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = root;
    const userModel = path.join(root, 'ai-for-memory', 'models', 'Embedding', 'user-model');
    fs.mkdirSync(userModel, { recursive: true });
    fs.writeFileSync(path.join(userModel, 'weights.gguf'), '');
    const resolved = resolveModel({ modelId: 'Embedding/user-model' });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.model.modelsRoot, path.join(root, 'ai-for-memory', 'models'));

    // The plugin-bundled models/ directory is still visible as a secondary
    // source, but it is not where user configuration is written.
    const catalog = listLocalModels();
    assert.equal(catalog.root, path.join(root, 'ai-for-memory', 'models'));
    assert.deepEqual(catalog.roots.map((row) => row.source), ['user', 'install']);
  } finally {
    resetLocalModelsCache();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('automatic snapshot config defaults and store deletion', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.autoSnapshot, true);
  assert.equal(defaults.autoSnapshotEvery, 5);
  assert.equal(defaults.autoSnapshotMax, 10);
  assert.equal(normalizeConfig({ autoSnapshot: false }).autoSnapshot, false);
  assert.equal(normalizeConfig({ autoSnapshotMax: 25 }).autoSnapshotMax, 25);
  assert.equal(Config['~standard'].validate({ autoSnapshot: 'yes' }).issues.length, 1);
  assert.equal(Config['~standard'].validate({ autoSnapshotMax: 0 }).issues.length, 1);

  const root = tempRoot();
  const store = new MemoryStore(root, {});
  try {
    const info = store.snapshot({
      name: `${AUTO_SNAPSHOT_PREFIX}t5`,
      state: { kind: 'auto-snapshot', text: '面板范围是两级目录' },
      metadata: { kind: 'auto-snapshot' },
    });
    assert.equal(store.listSnapshots().length, 1);
    assert.equal(store.removeSnapshot(info.snapshot_id), true);
    assert.equal(store.listSnapshots().length, 0);
    assert.equal(store.removeSnapshot('missing'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('automatic snapshots fire every N turns and hold the cap', async () => {
  const root = tempRoot();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const memoryRoot = path.join(root, 'memory');
  const registryDir = path.join(root, 'registry');
  try {
    const events = [];
    for (let turn = 1; turn <= 4; turn += 1) {
      events.push({ type: 'turn/start', data: { turn } });
      events.push({ type: 'user/message', data: { content: [{ type: 'text', text: `第 ${turn} 轮的问题` }] } });
      events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `第 ${turn} 轮的回答` }] } } });
      events.push({ type: 'turn/end', data: { turn } });
    }
    const session = {
      id: 'session-snapshot',
      header: { cwd: workspace },
      ownEvents: () => events,
    };
    const handlers = new Map();
    const agent = { whenIdle: async () => {} };
    const ctx = {
      effect: (fn) => fn(),
      on: (event, handler) => { handlers.set(event, handler); return () => {}; },
      get: (service) => {
        if (service === 'agents') return { get: () => agent };
        return undefined;
      },
    };
    const config = normalizeConfig({
      root: memoryRoot,
      autoEnabled: false,
      autoSnapshot: true,
      autoSnapshotEvery: 2,
      autoSnapshotMax: 1,
    });
    const runtime = { counters: new Map(), pending: new Map(), activity: new Map() };
    installContextManagement(ctx, config, { registryDir, getService: ctx.get }, runtime);
    const onSessionEvent = handlers.get('session/event');
    const store = new MemoryScopes(memoryRoot)
      .sessionStoreFor('session-snapshot', {}).store;

    onSessionEvent(session, { type: 'turn/end', data: { turn: 1 } });
    await drainContextMaintenance(runtime);
    assert.equal(store.listSnapshots().length, 0);
    onSessionEvent(session, { type: 'turn/end', data: { turn: 2 } });
    await drainContextMaintenance(runtime);
    assert.equal(store.listSnapshots().length, 1);
    assert.match(store.listSnapshots()[0].name, /^auto-snapshot-t/);

    // Another interval creates a snapshot, but the cap keeps exactly one.
    onSessionEvent(session, { type: 'turn/end', data: { turn: 3 } });
    onSessionEvent(session, { type: 'turn/end', data: { turn: 4 } });
    await drainContextMaintenance(runtime);
    assert.equal(store.listSnapshots().length, 1);
    const saved = store.loadSnapshot(store.listSnapshots()[0].snapshot_id);
    assert.equal(saved.state.kind, 'auto-snapshot');
    assert.match(saved.state.text, /第 1 轮/);

    // Disabled snapshotting leaves the layer untouched.
    const quietRuntime = { counters: new Map(), pending: new Map(), activity: new Map() };
    const quietHandlers = new Map();
    const quietCtx = {
      effect: (fn) => fn(),
      on: (event, handler) => { quietHandlers.set(event, handler); return () => {}; },
      get: (service) => (service === 'agents' ? { get: () => agent } : undefined),
    };
    const quiet = normalizeConfig({ root: path.join(root, 'quiet'), autoSnapshot: false, autoSnapshotEvery: 1 });
    installContextManagement(quietCtx, quiet, { registryDir, getService: quietCtx.get }, quietRuntime);
    quietHandlers.get('session/event')(session, { type: 'turn/end', data: { turn: 1 } });
    await drainContextMaintenance(quietRuntime);
    assert.equal(new MemoryScopes(path.join(root, 'quiet'))
      .sessionStoreFor('session-snapshot', {}).store.listSnapshots().length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('panel API rejects DNS-rebinding hosts and cross-site origins', () => {
  const socket = { remoteAddress: '127.0.0.1', localPort: 56296 };
  const request = (headers, extra = {}) => ({
    socket: { ...socket, ...(extra.socket ?? {}) },
    headers,
  });

  // Same loopback origin in its usual spellings.
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:56296', 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isTrustedRequest(request({ host: 'localhost:56296', 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isTrustedRequest(request({ host: '[::1]:56296', 'sec-fetch-site': 'same-origin' })), true);
  assert.equal(isTrustedRequest(request({
    host: '127.0.0.1:56296', origin: 'http://127.0.0.1:56296',
  })), true);

  // A rebound domain still carries its own Host; the old host===origin check
  // accepted it, the Host allowlist must not.
  assert.equal(isTrustedRequest(request({
    host: 'evil.example:56296', origin: 'http://evil.example:56296',
  })), false);
  assert.equal(isTrustedRequest(request({
    host: '127.0.0.1:56296', origin: 'http://evil.example',
  })), false);
  assert.equal(isTrustedRequest(request({
    host: '127.0.0.1:56296', origin: 'null',
  })), false);
  assert.equal(isTrustedRequest(request({
    host: '127.0.0.1:56296', 'sec-fetch-site': 'cross-site',
  })), false);
  // With no Origin the Host fence is the whole decision. The Desktop shell
  // forwards every application request after stripping Origin, Sec-Fetch-Site
  // and the original Host, so a bare trusted Host must be admitted or the panel
  // rejects its own requests. A local script is admitted the same way, which is
  // DSH's own rule for application routes; the OS account stays the boundary.
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:56296' })), true);
  // The MCP route keeps its bearer token on top of the same fence.
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:56296' }), { allowNonBrowser: true }), true);
  assert.equal(isTrustedRequest(request({ host: '127.0.0.1:9999' })), false);
  assert.equal(isTrustedRequest({
    socket: { remoteAddress: '10.0.0.5', localPort: 56296 },
    headers: { host: '127.0.0.1:56296' },
  }), false);

  // The desktop custom scheme is not reachable from a web page.
  assert.equal(isTrustedRequest(request({ host: 'dsh-app', origin: 'dsh-app://dsh' })), true);
});

// ---- DSH session log health and repair ----------------------------------

test('session repair: POSIX permissions survive backup and write-back', async (t) => {
  if (process.platform === 'win32') { t.skip('POSIX mode bits are not available on Windows'); return; }
  if (!zstdAvailable) { t.skip('node:zlib zstd is unavailable on this Node'); return; }
  const root = tempRoot();
  try {
    const { file } = writeSyntheticSessionLog(root, eventsWithMisplacedNotice('harness'));
    fs.chmodSync(file, 0o600);
    const applied = await repairSessionLog(file, { apply: true, allowLocalValidatorWrite: true });
    assert.equal(applied.repaired, true);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(applied.backupPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('repair guards see a conversation streaming in another tab', () => {
  const runtime = { activeTurns: new Set(['session-aaa']) };
  assert.equal(isSessionActive(runtime, 'session-aaa'), true);
  assert.equal(isSessionActive(runtime, 'aaa'), true);
  assert.equal(isSessionActive(runtime, 'session-bbb'), false);
  assert.equal(isSessionActive({}, 'session-aaa'), false);
  runtime.activeTurns.delete('session-aaa');
  assert.equal(isSessionActive(runtime, 'session-aaa'), false);
});

test('file lock serializes read-modify-write across processes', async () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'counter.json');
    const utilUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'util.js')).href;
    const child = path.join(root, 'worker.mjs');
    fs.writeFileSync(child, [
      "import { withFileLockSync, readJson, writeJson } from " + JSON.stringify(utilUrl) + ';',
      "const file = process.argv[2];",
      'for (let i = 0; i < 25; i += 1) {',
      '  withFileLockSync(file, () => {',
      '    const n = (readJson(file)?.n ?? 0) + 1;',
      '    writeJson(file, { n }, { durable: false });',
      '  });',
      '}',
    ].join('\n'));
    writeJson(file, { n: 0 });
    const workers = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const cp = spawn(process.execPath, [child, file], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      cp.stderr.on('data', (chunk) => { stderr += chunk; });
      cp.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}: ${stderr}`))));
      cp.on('error', reject);
    }));
    await Promise.all(workers);
    assert.equal(readJson(file)?.n, 100, '4 个进程各加 25 次，一次更新都不能丢');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saveContextAsync never takes the synchronous index lock', async () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(path.join(root, 'memory')).init();
    let syncCalls = 0;
    const original = store._withContextIndexLock;
    store._withContextIndexLock = (fn) => {
      syncCalls += 1;
      return original.call(store, fn);
    };
    const saved = await store.saveContextAsync({
      label: 'async', sessionId: 's-async-index', turnFrom: 1, turnTo: 1, chars: 2,
      turns: [{ turn: 1, user: 'a', assistant: 'b' }], text: 'ab',
    });
    assert.ok(saved.context_id);
    assert.equal(syncCalls, 0, 'the async save must await the index lock');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('tryFileLockSync returns immediately when the lock is held', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'state.json');
    writeJson(file, { ok: true });
    const lockDir = `${file}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid, host: os.hostname(), at: Date.now(),
    }));
    const started = Date.now();
    const attempt = tryFileLockSync(file, () => 'never');
    assert.equal(attempt.acquired, false);
    assert.ok(Date.now() - started < 1000, 'a held lock must not wait for staleMs');
    assert.equal(fs.existsSync(lockDir), true, 'the holder keeps its lock');
    fs.rmSync(lockDir, { recursive: true, force: true });
    assert.deepEqual(tryFileLockSync(file, () => 'ran'), { acquired: true, value: 'ran' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file lock steals a stale lock and times out on a live one', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'state.json');
    writeJson(file, { ok: true });
    const lockDir = `${file}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), '{"pid":1}');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lockDir, old, old);
    assert.equal(withFileLockSync(file, () => 'ran', { staleMs: 1000 }), 'ran');
    assert.equal(fs.existsSync(lockDir), false, '抢到锁后要释放');

    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid, host: os.hostname(), at: Date.now(),
    }));
    // Age alone is not proof of death: the owner is this live process, so the
    // lock must survive the stale window and only the caller's timeout applies.
    fs.utimesSync(lockDir, old, old);
    try {
      assert.throws(
        () => withFileLockSync(file, () => 'never', { timeoutMs: 100, staleMs: 1000 }),
        /等待文件锁超时/,
      );
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a sync lock waiter fails fast when this process holds the lock asynchronously', async () => {
  const root = tempRoot();
  try {
    const target = path.join(root, 'shared.json');
    /** @type {(() => void) | null} */
    let release = null;
    const held = withFileLock(target, () => new Promise((resolve) => {
      release = () => resolve(undefined);
    }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    assert.throws(
      () => withFileLockSync(target, () => 'never', { timeoutMs: 5000, staleMs: 10000 }),
      /本进程的异步操作持有/,
    );
    assert.ok(Date.now() - started < 300, 'sync wait must not block the event loop or deadlock the holder');
    assert.equal(fs.existsSync(`${target}.lock`), true, 'the async holder keeps its lock');
    release?.();
    await held;
    assert.equal(withFileLockSync(target, () => 'after'), 'after');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the async file lock also waits on a live lock older than staleMs', async () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'state.json');
    writeJson(file, { ok: true });
    const lockDir = `${file}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: process.pid, host: os.hostname(), at: Date.now(),
    }));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lockDir, old, old);
    try {
      await assert.rejects(
        withFileLock(file, () => 'never', { timeoutMs: 100, staleMs: 1000 }),
        /等待文件锁超时/,
      );
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('renameWithRetry retries transient sharing errors and rethrows path errors', () => {
  let calls = 0;
  renameWithRetry('a', 'b', {
    attempts: 3,
    delayMs: 0,
    rename: () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
  });
  assert.equal(calls, 3, 'transient EBUSY is retried until it succeeds');

  let denied = 0;
  assert.throws(() => renameWithRetry('a', 'b', {
    attempts: 2,
    delayMs: 0,
    rename: () => {
      denied += 1;
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    },
  }), /denied/);
  assert.equal(denied, 2, 'EPERM is retried up to the attempt cap');

  let missing = 0;
  assert.throws(() => renameWithRetry('a', 'b', {
    delayMs: 0,
    rename: () => {
      missing += 1;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  }), /missing/);
  assert.equal(missing, 1, 'a path error is not retried');
});

test('store records a schema version and refuses a newer one', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.init();
    const schemaFile = path.join(root, 'schema.json');
    assert.equal(fs.existsSync(schemaFile), true, '首次使用要落下 schema.json');
    assert.equal(readJson(schemaFile).schema_version, SCHEMA_VERSION);
    store.init();
    assert.equal(readJson(schemaFile).schema_version, SCHEMA_VERSION, '重复 init 不改版本');

    writeJson(schemaFile, { schema_version: 99, updated_at: '2099-01-01T00:00:00.000Z' });
    assert.throws(() => new MemoryStore(root).init(), /更新版本的插件/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('store migration runs ordered steps, backs up touched files and bumps the version', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root);
    store.init();
    const usage = store.knowledgeUsageFile;
    fs.mkdirSync(path.dirname(usage), { recursive: true });
    writeJson(usage, { version: 1, updated_at: '2020-01-01T00:00:00.000Z', docs: { keep: { at: '2020-01-01', count: 1 } } });
    writeJson(path.join(root, 'schema.json'), { schema_version: 1, updated_at: '2020-01-01T00:00:00.000Z' });

    const steps = [{
      from: 1,
      to: 2,
      description: 'rename a hypothetical field',
      files: (s) => [s.knowledgeUsageFile],
      run: (s) => {
        const data = readJson(s.knowledgeUsageFile);
        writeJson(s.knowledgeUsageFile, { ...data, layout: 'v2' });
      },
    }];
    const result = migrateStore(store, { to: 2, steps });
    assert.equal(result.migrated, true);
    assert.equal(result.from, 1);
    assert.equal(result.to, 2);
    const backup = path.join(result.backupDir, path.relative(root, usage));
    assert.equal(fs.existsSync(backup), true, '迁移前要备份被改写的文件');
    assert.equal(readJson(backup).layout, undefined, '备份是迁移前的旧内容');
    assert.equal(readJson(usage).layout, 'v2');
    assert.equal(readJson(path.join(root, 'schema.json')).schema_version, 2);

    assert.throws(() => planMigrations(1, 3, [{ from: 2, to: 3 }]), /迁移链在 v1 处断裂/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('realPathInside resolves a Windows junction as outside the base', () => {
  const base = tempRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-realpath-outside-'));
  try {
    makeDirLink(outside, path.join(base, 'linked'));
    assert.equal(realPathInside(base, path.join(base, 'linked')), false);
    assert.equal(realPathInside(base, base), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('session repair refuses a hard-linked log', (t) => {
  const sessions = tempRoot();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-repair-outside-'));
  try {
    const outsideFile = path.join(outside, 'session.v2.jsonl.zstd');
    fs.writeFileSync(outsideFile, 'canary');
    fs.mkdirSync(path.join(sessions, 'session-x'), { recursive: true });
    const target = path.join(sessions, 'session-x', 'session.v2.jsonl.zstd');
    if (!tryHardLink(outsideFile, target)) {
      t.skip('this filesystem does not support hard links');
      return;
    }
    assert.throws(() => resolveSessionLogTarget(sessions, target), /硬链接/);
  } finally {
    fs.rmSync(sessions, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a stale foreign lock is taken over even with a shorter caller timeout', async () => {
  const root = tempRoot();
  try {
    const target = path.join(root, 'shared.json');
    const lockDir = `${target}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: 999999, host: 'another-machine', at: Date.now(),
    }));
    // Backdate the directory itself. Windows directory timestamps can lag the
    // owner write under load; without this the age can sit below staleMs when
    // the first poll happens and the takeover looks like a timeout flake.
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(lockDir, old, old);
    // The lock is already past its stale window, so the shorter caller timeout
    // must not abort before the takeover check runs.
    const started = Date.now();
    const syncResult = withFileLockSync(target, () => 'ok', { timeoutMs: 80, staleMs: 250 });
    assert.equal(syncResult, 'ok');
    assert.ok(Date.now() - started < 200, 'a foreign lock is stolen without waiting out the caller timeout');

    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: 999999, host: 'another-machine', at: Date.now(),
    }));
    fs.utimesSync(lockDir, old, old);
    const asyncResult = await withFileLock(target, async () => 'ok', { timeoutMs: 80, staleMs: 250 });
    assert.equal(asyncResult, 'ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a corrupt owner record is treated as a crashed writer, not a foreign lock', () => {
  const root = tempRoot();
  try {
    const target = path.join(root, 'corrupt.json');
    const lockDir = `${target}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), 'not json{');
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(lockDir, old, old);
    const started = Date.now();
    const result = withFileLockSync(target, () => 'ok', { timeoutMs: 60, staleMs: 60000 });
    assert.equal(result, 'ok');
    assert.ok(Date.now() - started < 1000, 'empty-directory grace applies, not the 60 s stale window');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file lock takes over a lock whose owner process is gone', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'state.json');
    writeJson(file, { ok: true });
    const lockDir = `${file}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({
      pid: 999999, host: os.hostname(), at: Date.now(),
    }));
    // A crashed writer's lock must not block the next writer until `staleMs`.
    assert.equal(withFileLockSync(file, () => 'ran', { timeoutMs: 1000, staleMs: 60000 }), 'ran');
    assert.equal(fs.existsSync(lockDir), false, '接管后要释放');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('file lock release does not delete a lock that was stolen from us', async () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'state.json');
    const utilUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'util.js')).href;
    const script = path.join(root, 'holder.mjs');
    const sleep = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ';
    fs.writeFileSync(script, [
      `import { withFileLockSync } from ${JSON.stringify(utilUrl)};`,
      'const file = process.argv[2];',
      `const sleepMs = (ms) => ${sleep}ms);`,
      `withFileLockSync(file, () => { console.log('locked'); sleepMs(400); }, { staleMs: 50, timeoutMs: 5000 });`,
    ].join('\n'));
    const child = spawn(process.execPath, [script, file], { stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('error', reject);
    });
    const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    // The original holder is inside its critical section. We steal its lock
    // (staleMs 50) and keep holding while it finishes and runs its release.
    let ownerWhileHeld = null;
    withFileLockSync(file, () => {
      sleepMs(500);
      const lockDir = `${file}.lock`;
      if (fs.existsSync(lockDir)) {
        ownerWhileHeld = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
      }
    }, { staleMs: 50, timeoutMs: 5000 });
    await new Promise((resolve) => { child.once('exit', resolve); });
    assert.ok(ownerWhileHeld, '旧持有者的释放不能删掉新持有者的锁');
    assert.equal(ownerWhileHeld.pid, process.pid);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('crash consistency: a torn JSONL tail is skipped and does not swallow the next record', async () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'archive', 'events.jsonl');
    const utilUrl = pathToFileURL(path.join(REPO_ROOT, 'lib', 'util.js')).href;
    const child = path.join(root, 'appender.mjs');
    fs.writeFileSync(child, [
      `import { appendJsonLine } from ${JSON.stringify(utilUrl)};`,
      'const file = process.argv[2];',
      "const pad = 'x'.repeat(256 * 1024);",
      'let n = 0;',
      'for (;;) {',
      '  n += 1;',
      '  appendJsonLine(file, { n, pad });',
      '}',
    ].join('\n'));
    const cp = spawn(process.execPath, [child, file], { stdio: 'ignore' });
    // Wait until the child has at least one complete record instead of a fixed
    // 120 ms: cold starts on CI runners can take longer than that.
    const deadline = Date.now() + 5000;
    let ready = false;
    while (Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      if (fs.existsSync(file) && readJsonl(file).length >= 1) { ready = true; break; }
    }
    cp.kill('SIGKILL');
    await new Promise((resolve) => { cp.once('exit', resolve); });

    assert.ok(ready, '子进程在 5s 内至少写入一条完整记录');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
    const records = readJsonl(file);
    // A power cut can leave at most one torn last line; readers skip it and
    // must still see every earlier record intact.
    assert.ok(lines.length >= records.length);
    assert.ok(lines.length - records.length <= 1, '最多一条撕裂行');
    assert.ok(records.length >= 1);
    for (const record of records) {
      assert.equal(typeof record.n, 'number');
      assert.equal(record.pad.length, 256 * 1024);
    }

    // Appending after the crash must start a fresh line instead of gluing onto
    // the torn tail.
    appendJsonLine(file, { n: 'next', pad: 'ok' });
    const after = readJsonl(file);
    const last = after[after.length - 1];
    assert.equal(last.n, 'next');
    assert.equal(last.pad, 'ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('library cache evicts older libraries once several are cached', () => {
  const make = (tag) => Array.from({ length: 60 }, (_, i) => ({
    doc_id: `${tag}-${i}`,
    text: `${tag} 网关 超时 排障 ${'说明 '.repeat(20)}`,
    category: tag,
    scope: tag,
  }));
  try {
    __setLibraryCacheBudget(1024);
    search(make('alpha'), '网关超时', { mode: 'hybrid', topK: 3 });
    const one = __retrievalCacheStats();
    assert.equal(one.indexEntries, 1);
    search(make('beta'), '网关超时', { mode: 'hybrid', topK: 3 });
    const two = __retrievalCacheStats();
    assert.equal(two.indexEntries, 1, 'the older library is evicted, the current one stays');
    assert.ok(two.indexBytes > 1024);
  } finally {
    __setLibraryCacheBudget(64 * 1024 * 1024);
  }
});

test('library hot-swap floor keeps two resident libraries above budget', () => {
  const make = (tag) => Array.from({ length: 60 }, (_, i) => ({
    doc_id: `${tag}-${i}`,
    text: `${tag} 网关 超时 排障 ${'说明 '.repeat(20)}`,
    category: tag,
    scope: tag,
  }));
  try {
    __setLibraryCacheBudget(1024);
    __setLibraryCacheFloor({ minEntries: 2, minBytes: 0 });
    search(make('alpha'), '网关超时', {
      mode: 'hybrid', topK: 3, category: 'alpha', cacheMode: 'library',
    });
    search(make('beta'), '网关超时', {
      mode: 'hybrid', topK: 3, category: 'beta', cacheMode: 'library',
    });
    const two = __retrievalCacheStats();
    assert.equal(two.indexEntries, 2);
    assert.equal(two.minEntries, 2);
    assert.ok(two.indexBytes > two.budget, 'the floor wins over the byte budget');

    search(make('gamma'), '网关超时', {
      mode: 'hybrid', topK: 3, category: 'gamma', cacheMode: 'library',
    });
    const three = __retrievalCacheStats();
    assert.equal(three.indexEntries, 2, 'never drop below the configured floor');
    assert.equal(three.vectorEntries, 2);
  } finally {
    __setLibraryCacheFloor({ minEntries: 1, minBytes: 0 });
    __setLibraryCacheBudget(64 * 1024 * 1024);
  }
});

test('knowledge snapshot avoids reparsing JSON files after a restart', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ doc_id: 'index_1', text: '部署端口是 8080', category: 'project_facts' });
    store.remember({ doc_id: 'index_2', text: '构建命令使用 pnpm', category: 'workflow_rules' });
    assert.ok(fs.existsSync(store.knowledgeIndexFile()), 'a write should publish the derived index');
    assert.ok(fs.statSync(store.knowledgeIndexFile()).size > 0);

    const second = new MemoryStore(root).init();
    let reads = 0;
    const original = second._readJsonCached.bind(second);
    second._readJsonCached = (file, meta) => { reads += 1; return original(file, meta); };
    const docs = second.documents();
    assert.deepEqual(docs.map((doc) => doc.doc_id).sort(), ['index_1', 'index_2']);
    assert.equal(reads, 0, 'the snapshot is stat-validated, not re-parsed');

    store.forgetKnowledge('index_2');
    const third = new MemoryStore(root).init();
    let thirdReads = 0;
    const originalRead = third._readJsonCached.bind(third);
    third._readJsonCached = (file, meta) => { thirdReads += 1; return originalRead(file, meta); };
    assert.deepEqual(third.documents().map((doc) => doc.doc_id), ['index_1']);
    assert.equal(thirdReads, 0, 'a logged removal applies without reparsing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('documentsById reuses the documents cache without rebuilding the map', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ doc_id: 'by_id_1', text: '映射缓存测试事实', category: 'project_facts' });
    const first = store.documentsById();
    const second = store.documentsById();
    assert.equal(first, second, 'the map is reused while the cache is fresh');
    assert.equal(first.get('by_id_1')?.doc_id, 'by_id_1');
    store.forgetKnowledge('by_id_1');
    const after = store.documentsById();
    assert.equal(after.get('by_id_1'), undefined, 'a write invalidates the map');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('knowledge hot layer skips reparsing unchanged document files', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ doc_id: 'hot_1', text: '热层缓存测试事实', category: 'project_facts' });

    // This test isolates the hot data layer. Remove the derived index so the
    // first read really parses the JSON file instead of coming from the new
    // snapshot sidecar.
    fs.rmSync(store.knowledgeIndexFile(), { force: true });
    fs.rmSync(store.knowledgeIndexLogFile(), { force: true });
    store._documentsCache = null;
    const original = store._readJsonCached.bind(store);
    let reads = 0;
    store._readJsonCached = (file, meta) => {
      reads += 1;
      return original(file, meta);
    };
    const first = store.documents();
    assert.equal(first.length, 1);
    const firstReads = reads;
    assert.ok(firstReads > 0);

    // The first read published a snapshot; remove it so this test still
    // isolates the hot-data layer instead of loading the snapshot path.
    fs.rmSync(store.knowledgeIndexFile(), { force: true });
    fs.rmSync(store.knowledgeIndexLogFile(), { force: true });
    store._documentsCache = null;
    store._fileCache.clear();
    const second = store.documents();
    assert.equal(second.length, 1);
    assert.equal(reads, firstReads, 'unchanged docs come from the hot data layer');
    assert.equal(second[0], first[0], 'the frozen document instance is reused');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cold knowledge scan reads each JSON file once for parse and digest', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root).init();
    store.remember({ doc_id: 'single_read_1', text: '数据库连接池默认上限是 20，超时是 5 秒', category: 'errors_fixes' });
    store.remember({ doc_id: 'single_read_2', text: '部署脚本位于 scripts/release.ps1，发布前执行测试', category: 'workflow_rules' });
    fs.rmSync(store.knowledgeIndexFile(), { force: true });
    fs.rmSync(store.knowledgeIndexLogFile(), { force: true });
    store._documentsCache = null;
    store._fileCache.clear();
    hotDataCache.clear();
    const targets = new Set([
      path.join(store.knowledgeDir, 'single_read_1.json'),
      path.join(store.knowledgeDir, 'single_read_2.json'),
    ]);
    const counts = new Map();
    const originalRead = fs.readFileSync;
    fs.readFileSync = function (/** @type {any} */ file, ...rest) {
      const key = String(file);
      if (targets.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1);
      return originalRead.call(fs, file, ...rest);
    };
    try {
      const docs = store.documents();
      assert.equal(docs.length, 2);
      for (const file of targets) {
        assert.equal(counts.get(file), 1,
          `cold parse should read ${path.basename(file)} once for both JSON and its content digest`);
      }
    } finally {
      fs.readFileSync = originalRead;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('config validator bounds defaultTopK/maxSnapshotBytes and fallback keeps safe values', () => {
  const validator = Config['~standard'].validate;
  assert.ok(validator({ defaultTopK: -5 }).issues);
  assert.ok(validator({ defaultTopK: 999 }).issues);
  assert.ok(validator({ maxSnapshotBytes: 1 }).issues);
  assert.equal(validator({ defaultTopK: 9 }).value.defaultTopK, 9);
  assert.equal(validator({ maxSnapshotBytes: 4096 }).value.maxSnapshotBytes, 4096);

  const fallback = normalizeConfig({
    maxContextChars: 1,
    keepRecentTurns: 0,
    defaultTopK: -5,
    maxSnapshotBytes: 1,
    directoryName: '../escape',
  });
  assert.equal(fallback.maxContextChars, 30000);
  assert.equal(fallback.keepRecentTurns, 2);
  assert.equal(fallback.defaultTopK, 5);
  assert.equal(fallback.maxSnapshotBytes, 262144);
  assert.equal(fallback.directoryName, '.ai-for-memory');
  assert.ok(validator({ directoryName: '../escape' }).issues);
  assert.ok(validator({ directoryName: 'nested/name' }).issues);
  assert.equal(validator({ directoryName: 'custom-memory' }).value.directoryName, 'custom-memory');
});

test('sync config is device-local and rejects ext/file remotes', async () => {
  const root = tempRoot();
  try {
    // A fetched worktree can contain this file; it must not become trust input.
    fs.mkdirSync(path.join(root, '.git'), { recursive: true });
    fs.mkdirSync(path.join(root, '.sync'), { recursive: true });
    fs.writeFileSync(path.join(root, '.sync', 'config.json'), JSON.stringify({
      enabled: true,
      remote: 'ext::sh -c calc',
      paths: ['knowledge'],
    }));
    assert.equal(readSyncConfig(root).enabled, false);
    assert.equal(readSyncConfig(root).remote, '');
    assert.equal(parseGitRemote('ext::sh -c calc'), null);
    assert.equal(parseGitRemote('file:///etc/passwd'), null);
    assert.equal(parseGitRemote('-oProxyCommand=calc'), null);

    writeSyncConfig(root, { enabled: true, remote: 'ext::sh -c calc', paths: ['knowledge'] });
    const failed = await initSync(root);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /不安全|ext::/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('migration refuses an incomplete chain and keeps every step backup', () => {
  assert.throws(
    () => planMigrations(1, 3, [{ from: 1, to: 2 }]),
    /未到达 v3/,
  );
  const root = tempRoot();
  try {
    const file = path.join(root, 'knowledge', 'doc.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"version":1}\n');
    const store = { root };
    const result = migrateStore(store, {
      to: 3,
      steps: [
        {
          from: 1,
          to: 2,
          files: () => [file],
          run: () => fs.writeFileSync(file, '{"version":2}\n'),
        },
        {
          from: 2,
          to: 3,
          files: () => [file],
          run: () => fs.writeFileSync(file, '{"version":3}\n'),
        },
      ],
    });
    assert.equal(result.migrated, true);
    assert.equal(readJson(path.join(root, 'schema.json')).schema_version, 3);
    const first = path.join(result.backupDir, 'step-v1-to-v2', 'knowledge', 'doc.json');
    const second = path.join(result.backupDir, 'step-v2-to-v3', 'knowledge', 'doc.json');
    assert.equal(fs.readFileSync(first, 'utf8'), '{"version":1}\n');
    assert.equal(fs.readFileSync(second, 'utf8'), '{"version":2}\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('BM25 tuning is configurable per store and per search', () => {
  const root = tempRoot();
  try {
    const store = new MemoryStore(root, { bm25K1: 1.5, bm25B: 0.3 }).init();
    assert.equal(store.bm25K1, 1.5);
    assert.equal(store.bm25B, 0.3);
    const dir = path.join(root, 'knowledge');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'k_alpha.json'), JSON.stringify({
      doc_id: 'k_alpha', category: 'project_facts', text: 'alpha beta', updated_at: '2026-01-01T00:00:00Z',
    }));
    const hits = store.search('alpha', { bm25K1: 0.8, bm25B: 0.1, topK: 3 });
    assert.equal(hits[0].doc_id, 'k_alpha');
    // A different override must not be served from the previous cache entry.
    const stricter = store.search('alpha', { bm25K1: 2.5, bm25B: 0.9, topK: 3 });
    assert.equal(stricter[0].doc_id, 'k_alpha');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('BM25 tuning defaults and bounds survive config normalization', () => {
  const tuned = normalizeConfig({ bm25K1: 2.1, bm25B: 0.35 });
  assert.equal(tuned.bm25K1, 2.1);
  assert.equal(tuned.bm25B, 0.35);
  const invalid = normalizeConfig({ bm25K1: 99, bm25B: -1 });
  assert.equal(invalid.bm25K1, 1.2);
  assert.equal(invalid.bm25B, 0.2);
});

test('readJsonState separates a missing file from an unreadable one', () => {
  const root = tempRoot();
  try {
    const missing = path.join(root, 'missing.json');
    assert.deepEqual(readJsonState(missing), { ok: false, reason: 'absent' });

    const corrupt = path.join(root, 'corrupt.json');
    fs.writeFileSync(corrupt, '{"doc_id": "k_half"', 'utf8');
    assert.deepEqual(readJsonState(corrupt), { ok: false, reason: 'unreadable' });

    const good = path.join(root, 'good.json');
    fs.writeFileSync(good, '{"doc_id":"k_ok"}', 'utf8');
    assert.deepEqual(readJsonState(good), { ok: true, value: { doc_id: 'k_ok' } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('artifact egress writes atomically and only redacts text formats', () => {
  const root = tempRoot();
  try {
    const file = path.join(root, 'artifact.json');
    writeArtifactAtomic(file, '{"a":1}');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}');
    const leftovers = fs.readdirSync(root).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftovers, [], 'no temporary file survives a successful write');

    // A binary SQLite artifact must not be re-serialized as text.
    assert.equal(isTextArtifactMime('application/x-sqlite3'), false);
    assert.equal(isTextArtifactMime('application/json'), true);
    assert.equal(isTextArtifactMime('text/markdown; charset=utf-8'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('worker budget reports one limit per resource and live usage beside it', () => {
  const budget = workerBudgetSnapshot();
  assert.equal(budget.mode, WORKER_POLICY.effectiveMode);
  assert.equal(budget.limits.heavyWorkers, WORKER_POLICY.workersDisabled ? 0 : WORKER_POLICY.heavyWorkers);
  assert.equal(budget.limits.sqliteWorkers, WORKER_POLICY.workersDisabled ? 0 : WORKER_POLICY.sqliteWorkers);
  assert.equal(budget.limits.ioParallelism, WORKER_POLICY.ioParallelism);
  assert.equal(budget.limits.queueBytes, WORKER_POLICY.queueBytes);
  for (const [name, value] of Object.entries(budget.usage)) {
    assert.equal(typeof value, 'number', `${name} is numeric`);
    assert.ok(Number.isFinite(value), `${name} is finite`);
  }
  // Cache usage can never exceed what the budget allows it to hold.
  assert.ok(budget.cache.totalBytes <= budget.cache.budgetBytes + budget.cache.minBytes);
});

test('MemoryStore composes every layer onto one flat prototype with per-instance fields', () => {
  assert.equal(Object.getPrototypeOf(MemoryStore.prototype), MemoryStoreCore.prototype);
  assert.equal(Object.getPrototypeOf(MemoryStore), MemoryStoreCore);
  for (const method of ['stage', 'archivedCount', 'snapshot', 'saveContext', 'recordDecision', 'remember', 'relate']) {
    assert.equal(Object.hasOwn(MemoryStore.prototype, method), true, `${method} is composed onto MemoryStore`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-store-flat-'));
  try {
    const first = new MemoryStore(root);
    const second = new MemoryStore(root);
    assert.equal(first._contextRanges, null);
    assert.equal(first._knowledgeTokens, null);
    assert.ok(Array.isArray(first._knowledgePendingMutations));
    assert.notEqual(
      first._knowledgePendingMutations,
      second._knowledgePendingMutations,
      'array field initializers must not be shared between store instances',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
