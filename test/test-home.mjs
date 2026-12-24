// Isolated DSH_HOME for every test file (node --test runs each file in its own process).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Track every temp tree created during this test process so the exit hook can
// remove them all, not only the DSH_HOME. Repeated local runs otherwise leak
// one `aim-*` / `agm-test-*` tree per test setup forever.
const tempDirs = [];
const realMkdtempSync = fs.mkdtempSync;
fs.mkdtempSync = function (...args) {
  const dir = realMkdtempSync.apply(this, args);
  if (typeof dir === 'string' && dir !== '') tempDirs.push(path.resolve(dir));
  return dir;
};

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-test-home-'));

process.once('exit', () => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup must never change a test result.
    }
  }
});
