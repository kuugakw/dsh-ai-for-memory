/**
 * Small bounded-concurrency helpers.
 *
 * Node's `Promise.all` starts every task at once. Disk shard reads and archive
 * parses need a ceiling so a large memory root cannot open hundreds of files
 * and fault the event loop; this runs at most `limit` callbacks at a time while
 * preserving input order in the result.
 *
 * @template T, R
 * @param {Iterable<T>} items
 * @param {number} limit
 * @param {(item: T, index: number) => R | Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  const list = Array.from(items);
  if (typeof fn !== 'function') throw new TypeError('mapLimit requires a function');
  if (list.length === 0) return [];
  const requested = Number.isFinite(limit) ? Math.floor(limit) : 1;
  const width = Math.max(1, Math.min(requested > 0 ? requested : 1, list.length));
  const results = new Array(list.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await fn(list[index], index);
    }
  };
  await Promise.all(Array.from({ length: width }, () => worker()));
  return results;
}
