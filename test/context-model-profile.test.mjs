import './test-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeConfig, validateConfig } from '../lib/config.js';
import { apply } from '../index.js';
import { createContextClearFlow } from '../lib/context-clear-flow.js';
import { createTurnEndMaintenance } from '../lib/context-turn-end.js';
import {
  contextProfileSummary,
  isLocalModelEndpoint,
  localContextConfig,
  resolveContextProfile,
  sessionModelOf,
} from '../lib/context-model-profile.js';
import { tempRoot } from './helpers.mjs';

const PI_AI = '@deepseek-ai/dsh-llm-pi-ai';

function editorWith(providers) {
  return {
    configuration: () => [{ entry: { options: { name: PI_AI } }, inherited: { providers }, override: {} }],
  };
}

function modelOptions(provider, model) {
  return {
    runtime: { modelSelections: new Map([['s1', `${provider}\u0000${model}`]]) },
    getService: (name) => (name === 'configEditor'
      ? editorWith({
        local: { baseURL: 'http://127.0.0.1:11434/v1' },
        lan: { baseURL: 'http://192.168.1.20:8080/v1' },
        cloud: { baseURL: 'https://api.example.com/v1' },
      })
      : undefined),
  };
}

test('context model profile defaults and validation keep cloud defaults unchanged', () => {
  const defaults = normalizeConfig({});
  assert.equal(defaults.contextModelMode, 'auto');
  assert.equal(defaults.contextUsagePercent, 50);
  assert.equal(defaults.contextMaxTokens, 60000);
  assert.equal(defaults.autoEveryRounds, 5);
  assert.equal(defaults.localContextUsagePercent, 85);
  assert.equal(defaults.localContextMaxTokens, 0);
  assert.equal(defaults.localContextAutoEveryRounds, 0);
  assert.equal(defaults.localContextKeepRecentTurns, 4);
  assert.equal(defaults.localContextKeepRecentSteps, 6);
  assert.equal(defaults.localContextRestoreMaxChars, 24000);
  assert.equal(defaults.localContextRestoreReasoningChars, 4000);
  assert.equal(validateConfig({ contextModelMode: 'local' }).ok, true);
  assert.equal(validateConfig({ contextModelMode: 'hybrid' }).ok, false);
  assert.equal(normalizeConfig({ contextModelMode: 'hybrid' }).contextModelMode, 'auto');
  assert.equal(validateConfig({ localContextAutoEveryRounds: 0 }).ok, true);
  assert.equal(validateConfig({ localContextAutoEveryRounds: 101 }).ok, false);
  assert.equal(validateConfig({ localContextMaxTokens: 0 }).ok, true);
  assert.equal(validateConfig({ localContextUsagePercent: 101 }).ok, false);
  assert.equal(validateConfig({ localContextKeepRecentTurns: 0 }).ok, false);
});

test('local endpoint classification covers loopback, private and public hosts', () => {
  for (const url of [
    'http://localhost:11434/v1',
    'http://127.0.0.1:9931',
    'http://[::1]:8080',
    'http://192.168.1.5:8080/v1',
    'http://10.0.0.8:8080/v1',
    'http://172.16.0.2:8080/v1',
    'http://host.docker.internal:1234/v1',
    'http://model.local/v1',
  ]) assert.equal(isLocalModelEndpoint(url), true, url);
  for (const url of [
    'https://api.example.com/v1',
    'https://api.deepseek.com/v1',
    'not a url',
    '',
  ]) assert.equal(isLocalModelEndpoint(url), false, url);
});

test('auto mode selects the local profile only for local providers and keeps cloud defaults', () => {
  const config = normalizeConfig({});
  const local = resolveContextProfile(config, { id: 's1' }, modelOptions('local', 'qwen'));
  assert.equal(local.kind, 'local');
  assert.equal(local.mode, 'auto');
  assert.equal(local.source, 'provider-base-url');
  assert.equal(local.model.provider, 'local');
  assert.equal(local.config.contextUsagePercent, 85);
  assert.equal(local.config.contextMaxTokens, 0);
  assert.equal(local.config.autoEveryRounds, 0);
  assert.equal(local.config.keepRecentTurns, 4);
  assert.equal(local.config.keepRecentSteps, 6);
  assert.equal(local.config.restoreMaxChars, 24000);
  assert.equal(local.config.restoreReasoningChars, 4000);
  assert.equal(local.config.contextRetentionDays, config.contextRetentionDays);

  const lan = resolveContextProfile(config, { id: 's1' }, modelOptions('lan', 'qwen'));
  assert.equal(lan.kind, 'local');
  const cloud = resolveContextProfile(config, { id: 's1' }, modelOptions('cloud', 'deepseek-chat'));
  assert.equal(cloud.kind, 'cloud');
  assert.equal(cloud.config, config);
  assert.equal(cloud.config.contextUsagePercent, 50);

  const unknown = resolveContextProfile(config, { id: 'unknown' }, {});
  assert.equal(unknown.kind, 'cloud');
  assert.equal(unknown.source, 'unknown');
});

test('context model mode can force local or cloud and provider names are a fallback', () => {
  const forcedLocal = resolveContextProfile(normalizeConfig({ contextModelMode: 'local' }), { id: 's1' }, {});
  assert.equal(forcedLocal.kind, 'local');
  assert.equal(forcedLocal.source, 'forced-local');
  assert.equal(forcedLocal.config.contextUsagePercent, 85);
  const forcedCloud = resolveContextProfile(normalizeConfig({ contextModelMode: 'cloud' }), { id: 's1' }, {});
  assert.equal(forcedCloud.kind, 'cloud');
  assert.equal(forcedCloud.source, 'forced-cloud');
  assert.equal(forcedCloud.config.contextUsagePercent, 50);

  const hinted = resolveContextProfile(
    normalizeConfig({}),
    { id: 's1' },
    { runtime: { modelSelections: new Map([['s1', 'lmstudio\u0000qwen']]) } },
  );
  assert.equal(hinted.kind, 'local');
  assert.equal(hinted.source, 'local-provider-name');
  assert.equal(sessionModelOf({ id: 's1' }, {
    runtime: { modelSelections: new Map([['s1', 'p\u0000m']]) },
  }).model, 'm');
  assert.equal(localContextConfig(null), null);
});

test('UI profile summary carries the effective policy without the full config', () => {
  const config = normalizeConfig({});
  const local = contextProfileSummary(resolveContextProfile(config, { id: 's1' }, modelOptions('local', 'qwen')));
  assert.equal(local.kind, 'local');
  assert.deepEqual(local.policy, {
    contextUsagePercent: 85,
    contextMaxTokens: 0,
    autoEveryRounds: 0,
    keepRecentTurns: 4,
    keepRecentSteps: 6,
    restoreMaxChars: 24000,
    restoreReasoningChars: 4000,
  });
  const cloud = contextProfileSummary(resolveContextProfile(config, { id: 's1' }, modelOptions('cloud', 'deepseek-chat')));
  assert.equal(cloud.kind, 'cloud');
  assert.equal(cloud.policy.contextUsagePercent, 50);
  assert.equal(cloud.policy.contextMaxTokens, 60000);
  assert.equal(cloud.policy.autoEveryRounds, 5);
});

test('context clear uses the local threshold and retention for a local conversation', async () => {
  const root = tempRoot();
  try {
    const base = normalizeConfig({
      root: path.join(root, 'memory'),
      contextUsagePercent: 50,
      contextMaxTokens: 60000,
      localContextUsagePercent: 85,
      localContextMaxTokens: 0,
    });
    const pressure = { pressureTokens: 60000, contextWindow: 100000 };
    const session = { id: 'profile-session', header: {}, ownEvents: () => [], surface: { nodes: [] } };
    let cloudClears = 0;
    let localClears = 0;
    const makeFlow = (local, onClear) => createContextClearFlow({
      config: base,
      contextConfigOf: () => local,
      pending: new Map(),
      turnEndChains: new Map(),
      pressureResets: new Map(),
      contextPressureOf: () => pressure,
      storeOfSession: () => null,
      recorderOf: () => () => {},
      runTopicalClear: async () => { onClear(); return true; },
      getService: () => undefined,
      isDisposed: () => false,
    });
    const cloudFlow = makeFlow(base, () => { cloudClears += 1; });
    assert.equal(await cloudFlow.maybePressureReset(session, {}), true);
    assert.equal(cloudClears, 1);
    const localFlow = makeFlow(localContextConfig(base), () => { localClears += 1; });
    assert.equal(await localFlow.maybePressureReset(session, {}), false);
    assert.equal(localClears, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('context status reports the resolved local profile and its effective budgets', async () => {
  const root = tempRoot();
  try {
    const registered = [];
    const pressure = { pressureTokens: 50000, contextWindow: 100000 };
    const session = { id: 's-profile-status', header: {} };
    const ctx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      effect: (fn) => fn(),
      on: () => () => {},
      get: (service) => {
        if (service === 'tokenMeter') return { contextPressure: () => pressure };
        if (service === 'agents') {
          return { get: () => ({ model: { current: () => ({ provider: 'local', model: 'qwen' }) } }) };
        }
        return undefined;
      },
    };
    apply(ctx, { root: path.join(root, 'memory'), contextModelMode: 'local' });
    const tool = registered.find((row) => row.name === 'aim_context');
    const status = await tool.execute({ action: 'status' }, { agent: { session } });
    assert.match(status, /上下文配置：本地模型/);
    assert.match(status, /强制本地/);
    assert.match(status, /阈值 85% \/ 绝对上限关闭/);
    assert.match(status, /关闭定期整理，仅按占用阈值/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local profile with periodic rounds set to 0 does not tidy on every turn', () => {
  const config = normalizeConfig({
    autoEnabled: true,
    autoEveryRounds: 1,
    contextUsagePercent: 50,
    contextMaxTokens: 0,
    autoSnapshot: false,
    autoDecisionLog: false,
    autoKnowledge: false,
    stagingRetentionDays: 0,
    contextRetentionDays: 0,
    decisionRetentionDays: 0,
    autoDecisionRetentionDays: 0,
    backupRetentionDays: 0,
    contextModelMode: 'local',
  });
  const counters = new Map();
  const turnEndChains = new Map();
  const maintenance = createTurnEndMaintenance({
    config,
    contextConfigOf: () => localContextConfig(config),
    deps: {},
    counters,
    pending: new Map(),
    snapshotCounters: new Map(),
    retentionChecked: new Map(),
    turnEndChains,
    storeOfSession: () => null,
    contextPressureOf: () => ({ pressureTokens: 50000, contextWindow: 100000 }),
    runClear: () => {},
    scheduleRagRefresh: () => {},
    shouldRunHotPrefetch: () => false,
    finishTurnInjection: () => {},
    isDisposed: () => false,
  });
  maintenance.scheduleTurnEndMaintenance({
    session: { id: 's-local-periodic', ownEvents: () => [] },
    event: {},
    isSubagent: false,
  });
  assert.equal(counters.get('s-local-periodic'), 1,
    '0 periodic rounds must not count as a trigger even when the counter reaches 1');
  assert.equal(turnEndChains.size, 0);
});
