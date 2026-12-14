import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';

import { evaluate, inspectCall } from '../contrib/delete-guard/index.js';

const home = homedir().replace(/[\\/]+$/, '');
const parent = path.dirname(home);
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

test('delete guard rejects ancestors of the home directory', () => {
  for (const command of [
    `Remove-Item '${parent}' -Recurse -Force`,
    'rm -rf ~/..',
    'rm -rf ~/../..',
    'rm -rf ./..',
    'rm -rf ../..',
    'Remove-Item $HOME/.. -Recurse -Force',
    'rd /s /q %USERPROFILE%\\..',
    'rm -rf ~/.ssh/..',
    `Remove-Item '${home}/..' -Recurse -Force`,
    `Remove-Item '${home}/../..' -Recurse -Force`,
    'rm -rf /',
  ]) {
    assert.equal(pwsh(command)?.kind, 'deny', command);
  }
  assert.equal(pwsh(`Remove-Item '${path.join(parent, 'other')}' -Recurse`), undefined);
});

test('delete guard resolves general relative traversals against workdir', () => {
  assert.equal(pwsh('Remove-Item .. -Recurse', home)?.kind, 'deny');
  assert.equal(pwsh('rm -rf ../..', `${home}/a`)?.kind, 'deny');
  assert.equal(pwsh('rm -rf ./..', `${home}/a`)?.kind, 'deny');
  assert.equal(pwsh('Remove-Item .ssh -Recurse', home)?.kind, 'deny');
  assert.equal(pwsh('robocopy D:\\src .. /MIR', home)?.kind, 'deny');
});
