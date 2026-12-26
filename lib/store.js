/**
 * Filesystem-backed memory store.
 *
 * The implementation is split by domain into mixin functions. Each layer
 * returns a class that adds its methods, and this file composes them into a
 * single flat prototype (rather than eight classes inheriting from one
 * another). The constructor still initializes the standalone layer fields.
 */

import { MemoryStoreCore } from './store-core.js';
import { withArchive } from './store-archive.js';
import { withRetention } from './store-retention.js';
import { withSnapshot } from './store-snapshot.js';
import { withContextState } from './store-context-state.js';
import { withContextRanges } from './store-context-ranges.js';
import { withContextIndex } from './store-context-index.js';
import { withContext } from './store-context.js';
import { withContextRead } from './store-context-read.js';
import { withContextEpisodes } from './store-context-episodes.js';
import { withDecisions } from './store-decisions.js';
import { withKnowledgeUsage } from './store-knowledge-usage.js';
import { withKnowledgeIndex } from './store-knowledge-index.js';
import { withKnowledgeReview } from './store-knowledge-review.js';
import { withKnowledgeCatalog } from './store-knowledge-catalog.js';
import { withKnowledgeLifecycle } from './store-knowledge-lifecycle.js';
import { withKnowledgeTtl } from './store-knowledge-ttl.js';
import { withKnowledgeSearch } from './store-knowledge-search.js';
import { withKnowledge } from './store-knowledge.js';
import { withRelations } from './store-relations.js';

/** Layer order is the historical store construction order. */
/** @type {Array<(base: any) => any>} */
const STORE_LAYERS = [
  withArchive,
  withRetention,
  withSnapshot,
  withContextState,
  withContextRanges,
  withContextIndex,
  withContext,
  withContextRead,
  withContextEpisodes,
  withDecisions,
  withKnowledgeUsage,
  withKnowledgeIndex,
  withKnowledgeReview,
  withKnowledgeCatalog,
  withKnowledgeLifecycle,
  withKnowledgeTtl,
  withKnowledgeSearch,
  withKnowledge,
  withRelations,
];

/** @param {any} base */
const composeStore = (base) => STORE_LAYERS.reduce((layer, wrap) => wrap(layer), base);

const ComposedStore = composeStore(MemoryStoreCore);

// Field initializers live on the mixin classes. Build a throwaway instance of
// the same chain over an empty base so those defaults can be copied onto each
// store without retaining the eight-layer constructor chain.
const SeedBase = /** @type {any} */ (class {});
const SeedStore = composeStore(SeedBase);

export class MemoryStore extends ComposedStore {
  /**
   * @param {string} root
   * @param {any} [options]
   */
  constructor(root, options = /** @type {any} */ ({})) {
    super(root, options);
    Object.assign(this, new SeedStore());
  }
}

// Copy every layer prototype member onto MemoryStore itself, then collapse the
// prototype and constructor links to the core. Later layers overwrite earlier
// ones in the same order the old `extends` chain resolved methods.
const layerPrototypes = [];
for (let proto = Object.getPrototypeOf(MemoryStore.prototype);
  proto && proto !== MemoryStoreCore.prototype;
  proto = Object.getPrototypeOf(proto)) {
  layerPrototypes.push(proto);
}
for (const proto of layerPrototypes.reverse()) {
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor') continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (descriptor) Object.defineProperty(MemoryStore.prototype, key, descriptor);
  }
}
Object.setPrototypeOf(MemoryStore.prototype, MemoryStoreCore.prototype);
Object.setPrototypeOf(MemoryStore, MemoryStoreCore);
