/**
 * Worker-thread entry for turn-end maintenance. Each message runs one complete
 * batch against a fresh MemoryStore and posts a plain result back.
 */
import { parentPort } from 'node:worker_threads';
import { runTurnMaintenanceTask } from './turn-task.js';
import { errorMessage } from './errors.js';

parentPort?.on('message', (/** @type {any} */ message) => {
  if (!message || message.type !== 'turn-maintenance' || typeof message.id !== 'number') return;
  try {
    const result = runTurnMaintenanceTask(message.task ?? {});
    parentPort?.postMessage({ id: message.id, ok: true, result });
  } catch (error) {
    parentPort?.postMessage({
      id: message.id,
      ok: false,
      error: errorMessage(error),
    });
  }
});
