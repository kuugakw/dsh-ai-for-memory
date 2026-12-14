import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';

import { evaluate, inspectCall } from '../contrib/delete-guard/index.js';

const home = homedir().replace(/[\\/]+$/, '');
const pwsh = (command, workdir) => inspectCall({
  name: 'pwsh',
  arguments: workdir ? { command, workdir } : { command },
});

test('delete guard expands aliases before checking credential directories', () => {
  for (const command of [
    'rm -rf ~/.ssh',
    'Remove-Item $HOME/.workbuddy -Recurse -Force',
    'Remove-Item $env:USERPROFILE/.aws -Recurse -Force',
    'Remove-Item ~/.kube -Recurse -Force',
  ]) {
    assert.equal(pwsh(command)?.kind, 'deny', command);
  }
  assert.equal(pwsh(`Remove-Item '${home}/Downloads/old-build' -Recurse`) === undefined, true);
});

test('delete guard resolves mirror destinations against workdir and home aliases', () => {
  assert.equal(pwsh('robocopy D:\\src .. /MIR', `${home}\\a`)?.kind, 'deny');
  assert.equal(pwsh('robocopy D:\\src ~/.ssh /MIR')?.kind, 'deny');
  assert.equal(evaluate('robocopy D:\\src D:\\dst /MIR'), undefined);
});
