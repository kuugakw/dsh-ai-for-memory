// Isolated DSH_HOME for every test file (node --test runs each file in its own process).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aim-test-home-'));
