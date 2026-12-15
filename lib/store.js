/**
 * Filesystem-backed memory store.
 *
 * The implementation is split by layer: store-core.js owns the constructor and
 * shared caches, then archive, retention, snapshot, context, decision and
 * knowledge layers extend it in that order. This file is the final class the
 * rest of the plugin imports.
 */

import { MemoryStoreRelations } from './store-relations.js';

export class MemoryStore extends MemoryStoreRelations {}
