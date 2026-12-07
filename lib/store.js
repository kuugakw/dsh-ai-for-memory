/**
 * Filesystem-backed memory store.
 *
 * The implementation is split by layer: store-core.js owns the constructor and
 * shared caches, then archive, retention, snapshot, context, decision and
 * knowledge layers extend it in that order. This file is the final class the
 * rest of the plugin imports.
 */

import { MemoryStoreKnowledge } from './store-knowledge.js';

export class MemoryStore extends MemoryStoreKnowledge {}
