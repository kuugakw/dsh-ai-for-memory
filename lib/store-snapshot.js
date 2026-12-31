/**
 * MemoryStore snapshot layer.
 *
 * Methods for the snapshot layer, composed into the flat store prototype by
 * store.js (no inheritance between layers).
 */

import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { listJsonFiles, readJson, writeJson } from './file-io.js';
import { nowIso, pad, safeStem } from './ids.js';
import { withFileLockSync } from './file-locks.js';
import { isPlainFileId, nextCreationTick, snapshotCreatedAt, compareSnapshots } from './store-core.js';

const SNAPSHOT_LOCK = Object.freeze({ timeoutMs: 30000, staleMs: 30000 });
/** @type {WeakMap<object, {dir: string, signature: string, rows: any[]}>} */
const snapshotListCache = new WeakMap();

/**
 * @template {ReturnType<typeof import('./store-retention.js').withRetention>} T
 * @param {T} Base
 */
export function withSnapshot(Base) {
  return class MemoryStoreSnapshot extends Base {
  /**
   * Store an exact state snapshot.
   *
   * @param {{name: string, state?: object, metadata?: any, [key: string]: any}} input
   */
  snapshot(input) {
    if (typeof input?.name !== 'string' || input.name.trim() === '') {
      throw new Error('name 必须为非空字符串');
    }
    const state = input.state ?? {};
    if (state === null || typeof state !== 'object' || Array.isArray(state)) {
      throw new Error('state 必须为对象');
    }
    const serialized = JSON.stringify(state);
    if (Buffer.byteLength(serialized, 'utf8') > this.maxSnapshotBytes) {
      throw new Error(`state 过大（上限 ${this.maxSnapshotBytes} 字节）`);
    }

    this.init();
    return withFileLockSync(path.join(this.snapshotDir, '.write.lock'), () => {
      // One monotonically increasing tick per snapshot: the id must sort by
      // creation time on its own, because mtime is unusable on coarse filesystems
      // and the random suffix is not an ordering signal.
      const now = new Date(nextCreationTick(Date.now()));
      const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
        + `_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const snapshotName = this.redactText(input.name);
      const baseId = `${safeStem(snapshotName, 'snapshot')}_${timestamp}`;
      // A random suffix keeps same-millisecond snapshots from different devices
      // distinct; the directory lock serializes local writers with Git commits
      // and pulls. It sits after the millisecond segment, so it never decides
      // which snapshot is the newest.
      const millisecond = String(now.getMilliseconds()).padStart(3, '0');
      const snapshotId = `${baseId}_${millisecond}_${randomUUID().slice(0, 8)}`;

      /** @type {any} */
      const data = {
        snapshot_id: snapshotId,
        name: snapshotName,
        timestamp: nowIso(now),
        state,
      };
      if (input.metadata && typeof input.metadata === 'object') data.metadata = input.metadata;
      // A snapshot is an exact restore point, but `state` is free-form and often
      // holds environment/config values. Redact it like every other layer; keep
      // the generated identity fields stable.
      if (this.redactSecrets) {
        Object.assign(data, this.redactValue(data));
        data.snapshot_id = snapshotId;
        data.name = snapshotName;
      }
      writeJson(path.join(this.snapshotDir, `${snapshotId}.json`), data);

      return {
        snapshot_id: snapshotId,
        name: snapshotName,
        timestamp: data.timestamp,
        state_size: serialized.length,
        file: this.relative(path.join(this.snapshotDir, `${snapshotId}.json`)),
      };
    }, SNAPSHOT_LOCK);
  }

  /** Look up a snapshot by exact id, then name, then id prefix. @param {any} idOrName */
  loadSnapshot(idOrName) {
    if (typeof idOrName !== 'string' || idOrName.trim() === '') return null;
    // Only an id shaped like a file stem may hit the exact-path fast path.
    // Lateral names (`../knowledge/x`) are still usable as a by-name lookup
    // below, but never as a path.
    const exact = isPlainFileId(idOrName)
      ? readJson(path.join(this.snapshotDir, `${idOrName}.json`))
      : null;
    if (exact) return exact;

    let byName = null;
    let byPrefix = null;
    for (const file of listJsonFiles(this.snapshotDir)) {
      const data = readJson(file);
      if (!data) continue;
      let mtime;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      const row = { data, file, createdAt: snapshotCreatedAt(data, mtime) };
      if (data.name === idOrName && (!byName || compareSnapshots(row, byName) > 0)) {
        byName = row;
      }
      if (typeof data.snapshot_id === 'string' && data.snapshot_id.startsWith(idOrName)
        && (!byPrefix || compareSnapshots(row, byPrefix) > 0)) {
        byPrefix = row;
      }
    }
    const chosen = byName ?? byPrefix;
    return chosen ? chosen.data : null;
  }

  /** Restore the `state` object from a snapshot, or null. @param {any} idOrName */
  restoreSnapshot(idOrName) {
    const data = this.loadSnapshot(idOrName);
    return data ? data.state : null;
  }

  /** Snapshot metadata, oldest first. */
  listSnapshots() {
    const files = [];
    for (const file of listJsonFiles(this.snapshotDir)) {
      try {
        const stat = fs.statSync(file);
        files.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        continue;
      }
    }
    // Snapshot state can be large; rebuilding the metadata list on every
    // /state request parsed every snapshot JSON again. Validate the cheap
    // path+stat signature instead, so an added, removed or edited snapshot
    // invalidates the cache while unchanged requests only copy small rows.
    const signature = files.map((entry) => `${entry.file}\0${entry.mtimeMs}\0${entry.size}`).join('\n');
    const cached = snapshotListCache.get(this);
    if (cached && cached.dir === this.snapshotDir && cached.signature === signature) {
      return cached.rows.map((row) => ({ ...row }));
    }
    const rows = [];
    for (const { file, mtimeMs } of files) {
      const data = readJson(file);
      if (!data) continue;
      const mtime = mtimeMs;
      rows.push({
        data,
        file,
        createdAt: snapshotCreatedAt(data, mtime),
      });
    }
    rows.sort(compareSnapshots);
    const mapped = rows.map(({ data, file, createdAt: _createdAt }) => ({
      snapshot_id: data.snapshot_id ?? path.basename(file, '.json'),
      name: data.name ?? '',
      timestamp: data.timestamp ?? '',
      state_size: JSON.stringify(data.state ?? {}).length,
    }));
    snapshotListCache.set(this, { dir: this.snapshotDir, signature, rows: mapped });
    return mapped.map((row) => ({ ...row }));
  }

  /**
   * Delete one snapshot file by exact id, name or id prefix.
   *
   * Automatic retention uses this for near-duplicate pruning. It never touches
   * context archives (`contexts/`) or other layers.
   * @param {any} idOrName
   */
  removeSnapshot(idOrName) {
    return withFileLockSync(path.join(this.snapshotDir, '.write.lock'), () => {
      const data = this.loadSnapshot(idOrName);
      if (!data || typeof data.snapshot_id !== 'string') return false;
      // The record's own id is untrusted too: a crafted file must not turn a
      // delete into a path outside `snapshots/`.
      if (!isPlainFileId(data.snapshot_id)) return false;
      const file = path.join(this.snapshotDir, `${data.snapshot_id}.json`);
      if (!fs.existsSync(file)) return false;
      fs.rmSync(file);
      return true;
    }, SNAPSHOT_LOCK);
  }

  // ---- knowledge ---------------------------------------------------------
  };
}
