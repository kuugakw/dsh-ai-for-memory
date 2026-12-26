/**
 * Shared HTTP handler guards.
 */

/**
 * Reply 405 unless the request uses `method`, and report whether to continue.
 *
 * Every JSON route used to open with the same three-statement guard; keeping it
 * in one place makes the `allow` header always match the method the route
 * accepts instead of drifting per copy.
 *
 * @param {import('node:http').IncomingMessage} request
 * @param {import('node:http').ServerResponse} response
 * @param {string} method
 * @returns {boolean} true when the handler may continue
 */
export function requireMethod(request, response, method) {
  if (request?.method === method) return true;
  response.writeHead(405, { allow: method });
  response.end();
  return false;
}
