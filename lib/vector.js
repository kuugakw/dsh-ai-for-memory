/**
 * Small numeric helpers shared by the RAG index and the external-model
 * pipelines. The fixed-width retrieval vectors keep their own fast loop in
 * retrieval.js because they never handle arbitrary arrays.
 */

/**
 * Cosine similarity over two arbitrary numeric arrays. Returns 0 for a shape
 * mismatch, an empty vector, a non-finite component or a zero norm.
 *
 * @param {any} left
 * @param {any} right
 */
export function cosine(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) {
    return 0;
  }
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = Number(left[index]);
    const b = Number(right[index]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}
