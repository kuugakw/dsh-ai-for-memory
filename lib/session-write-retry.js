// @ts-check
/**
 * Windows can briefly return EBUSY when opening a session log while its bytes
 * are being scanned by antivirus/indexing software. DSH's JSONL persistence
 * opens the log again for each append batch and does not retry that sharing
 * violation, so a background scan can turn into a failed model turn.
 *
 * This compatibility shim adds a bounded retry around the persistence
 * backend's private `appendLines` method. The original method remains the only
 * writer; retries happen only before an append succeeds, so no event can be
 * written twice.
 */
import { errorCode } from './errors.js';

/** Bounded retry window (~9.5 s) for a transient sharing violation. */
export const SESSION_WRITE_RETRY_DELAYS_MS = Object.freeze([25, 50, 100, 200, 300, 500, 800, 1000, 1500, 2000, 3000]);

const PATCH = Symbol.for('dsh-ai-for-memory.session-write-retry');

/** @param {unknown} error */
export function isSessionBusyError(error) {
  return errorCode(error) === 'EBUSY';
}

/**
 * Run one idempotent operation, waiting out Windows sharing violations.
 * The operation is never called concurrently: a retry starts only after the
 * previous call rejected.
 *
 * @template T
 * @param {() => Promise<T>} operation
 * @param {{delays?: readonly number[], sleep?: (milliseconds: number) => Promise<void>}} [options]
 * @returns {Promise<T>}
 */
export async function retrySessionIo(operation, options = {}) {
  const delays = options.delays ?? SESSION_WRITE_RETRY_DELAYS_MS;
  const wait = options.sleep ?? ((/** @type {number} */ milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isSessionBusyError(error) || attempt >= delays.length) throw error;
      await wait(delays[attempt]);
    }
  }
}

/**
 * Wrap DSH's JSONL persistence append method on its service prototype.
 * The wrapper is ref-counted so an in-process plugin reload cannot stack
 * retries or remove the shim while another activation still owns it.
 *
 * @param {unknown} service `ctx.get('sessionPersistence')`
 * @param {{delays?: readonly number[], sleep?: (milliseconds: number) => Promise<void>}} [options]
 * @returns {{installed: boolean, reason?: string, undo: () => void}}
 */
export function installSessionWriteRetry(service, options = {}) {
  const noop = () => {};
  if ((typeof service !== 'object' && typeof service !== 'function') || service === null) {
    return { installed: false, reason: 'sessionPersistence 服务不可用', undo: noop };
  }
  const prototype = /** @type {any} */ (Object.getPrototypeOf(service));
  if (!prototype || typeof prototype.appendLines !== 'function') {
    return { installed: false, reason: '当前 DSH 的 sessionPersistence 没有 appendLines，未安装重试', undo: noop };
  }
  const existing = prototype[PATCH];
  if (existing && existing.wrapped === prototype.appendLines) {
    existing.refs += 1;
    let active = true;
    return {
      installed: true,
      undo: () => {
        if (!active) return;
        active = false;
        existing.refs -= 1;
        if (existing.refs > 0) return;
        if (prototype.appendLines === existing.wrapped) {
          Object.defineProperty(prototype, 'appendLines', existing.descriptor);
          delete prototype[PATCH];
        }
      },
    };
  }
  const original = prototype.appendLines;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'appendLines');
  if (!descriptor) return { installed: false, reason: 'appendLines 描述符不可用，未安装重试', undo: noop };
  const previousPatch = existing;
  /** @this {any} @param {...any} args @returns {Promise<any>} */
  const wrapped = async function (...args) {
    return retrySessionIo(() => original.apply(/** @type {any} */ (this), args), options);
  };
  Object.defineProperty(prototype, 'appendLines', { ...descriptor, value: wrapped });
  const state = { refs: 1, wrapped, descriptor, previousPatch };
  Object.defineProperty(prototype, PATCH, { value: state, configurable: true, writable: true });
  let active = true;
  return {
    installed: true,
    undo: () => {
      if (!active) return;
      active = false;
      state.refs -= 1;
      if (state.refs > 0) return;
      if (prototype.appendLines !== wrapped) return;
      Object.defineProperty(prototype, 'appendLines', descriptor);
      if (previousPatch) Object.defineProperty(prototype, PATCH, { value: previousPatch, configurable: true, writable: true });
      else delete prototype[PATCH];
    },
  };
}
