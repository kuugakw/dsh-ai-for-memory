/**
 * Small, dependency-free helpers for reading thrown values (catch parameters
 * are unknown under strict mode).
 */

/**
 * Best-effort message from a thrown value (catch parameters are unknown).
 * @param {any} error
 * @returns {string}
 */
export function errorMessage(error) {
  const value = /** @type {any} */ (error);
  if (value && typeof value.message === 'string' && value.message !== '') return value.message;
  return String(error ?? '');
}

/**
 * Best-effort error code from a thrown value; undefined when absent.
 * @param {any} error
 * @returns {string|undefined}
 */
export function errorCode(error) {
  const value = /** @type {any} */ (error);
  return value && typeof value.code === 'string' ? value.code : undefined;
}
