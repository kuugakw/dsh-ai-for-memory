/**
 * Local llama.cpp engine management: model discovery, lock files, process
 * adoption, start/health/stop and the panel status projections.
 *
 * The implementation is split into base/config/lock/runtime layers; this file
 * keeps the public import path stable.
 */

export { DEFAULT_CTX_SIZE, ENGINE_OWNER, isCurrentDshChild, findModelFile, localEngineKind, resolveModel, updateModelConfig, canonicalizeExtraArgs, validateExtraArgs, buildServerArgs } from './local-engine-config.js';
export { parseLlamaServerCommandLine, localEngineStatus, turnMayClaimEngine, idleReleaseStillValid, noteAutoStartSkip, clearAutoStartSkip, autoStartSkips, missingLocalEngineKinds } from './local-engine-base.js';
export { modelIdFromPath, restoreLocalEngines, waitForLocalAdoption } from './local-engine-lock.js';
export { startLocalEngine, stopLocalEngine, stopAllLocalEngines } from './local-engine-runtime.js';
