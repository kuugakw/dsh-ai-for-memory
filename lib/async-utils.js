/**
 * Small asynchronous helpers.
 */


/** Yield the event loop for the given milliseconds. @param {any} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
