/**
 * Long-text chunking shared by local retrieval and RAG.
 *
 * Knowledge entries are usually one-sentence facts. Imported reports, incident
 * logs and wiki pages are not: indexing a 2,000-character document as one BM25
 * bag or one embedding averages every section together, so a query that matches
 * one paragraph is diluted by the other ninety percent. Both channels therefore
 * split long text into overlapping, sentence-aligned chunks and score the best
 * chunk instead of the whole body.
 *
 * The splitter is deliberately character-based and deterministic: tokenization
 * differs between Chinese and Latin text, while both use the same paragraph and
 * sentence boundaries. Offsets are preserved so a summary can start at the
 * matched chunk instead of at character zero.
 */

/** Documents at or below this length are indexed as one unit. */
export const CHUNK_MIN_CHARS = 600;

/** Target width of one chunk. Larger chunks blur, smaller chunks lose context. */
export const CHUNK_TARGET_CHARS = 360;

/** Repeated context between neighbours so a sentence cut in half stays findable. */
export const CHUNK_OVERLAP_CHARS = 80;

const SENTENCE_BOUNDARY = /[。！？!?；;\n]/;

/**
 * @param {string} text
 * @param {number} from
 * @param {number} to
 * @returns {number} index of the last boundary character, or -1
 */
function lastBoundary(text, from, to) {
  for (let index = to - 1; index >= from; index -= 1) {
    if (SENTENCE_BOUNDARY.test(text[index])) return index;
  }
  return -1;
}

/**
 * Split text into ordered chunks. Short text yields a single chunk covering the
 * whole value, so callers can use one code path.
 *
 * @param {any} value
 * @param {{targetChars?: number, overlapChars?: number, minChars?: number}} [options]
 * @returns {Array<{text: string, start: number, end: number}>}
 */
export function splitText(value, options = /** @type {any} */ ({})) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length === 0) return [{ text: '', start: 0, end: 0 }];
  /** @param {any} candidate @param {number} fallback */
  const numberOption = (candidate, fallback) => (
    Number.isFinite(Number(candidate)) ? Number(candidate) : fallback
  );
  const target = Math.max(80, numberOption(options.targetChars, CHUNK_TARGET_CHARS));
  // Explicit 0 is valid (no overlap). Cap overlap at half a chunk: a value
  // close to target made each window advance by one character and emitted
  // thousands of near-identical chunks (5000 chars -> 4900+ chunks).
  const overlap = Math.max(0, Math.min(
    Math.floor(target * 0.5),
    numberOption(options.overlapChars, CHUNK_OVERLAP_CHARS),
  ));
  const minChars = Math.max(0, numberOption(options.minChars, CHUNK_MIN_CHARS));
  if (text.length <= Math.max(minChars, target)) {
    return [{ text, start: 0, end: text.length }];
  }

  /** @type {Array<{text: string, start: number, end: number}>} */
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + target);
    if (end < text.length) {
      // Prefer a paragraph break, then a sentence break, in the last 45% of the
      // window. Never cut before 55% of the target: a tiny tail chunk would make
      // BM25 length normalization meaningless.
      const floor = start + Math.floor(target * 0.55);
      const paragraph = text.lastIndexOf('\n\n', end);
      const boundary = paragraph >= floor ? paragraph + 2 : lastBoundary(text, floor, end) + 1;
      if (boundary > start) end = boundary;
    }
    chunks.push({ text: text.slice(start, end), start, end });
    if (end >= text.length) break;
    const next = Math.max(start + 1, end - overlap);
    // Guard against a boundary that never advances (e.g. a long run with no
    // punctuation): the next window must still move forward.
    start = next >= end ? end : next;
  }
  return chunks;
}

/**
 * True when a document is worth chunking. Kept separate from `splitText` so
 * callers can avoid allocating chunks for the common short-fact case.
 *
 * @param {any} value
 * @returns {boolean}
 */
export function isLongText(value) {
  return typeof value === 'string' && value.length > CHUNK_MIN_CHARS;
}
