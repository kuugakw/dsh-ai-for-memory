import { test } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { evaluate, inspectCall } from '../index.js'

const home = homedir().replace(/[\\/]+$/, '')
const parent = dirname(home)
const pwsh = (command, workdir) => inspectCall({ name: 'pwsh', arguments: workdir ? { command, workdir } : { command } })

test('denies the 2026-12-13 incident command ($home alias of read-only $HOME)', () => {
  const command = [
    "npm --prefix (Join-Path $env:TEMP 'dsh-old-check') install @deepseek-ai/dsh@^0.2.2-rc.5",
    "$home = Join-Path $env:TEMP 'dsh-old-home'",
    'if (Test-Path $home) { Remove-Item -LiteralPath $home -Recurse -Force }',
    'New-Item -ItemType Directory -Path $home | Out-Null',
  ].join('; ')
  const denial = pwsh(command)
  assert.equal(denial?.kind, 'deny')
  assert.match(denial.reason, /受保护路径/)
  assert.equal(denial.info.code, 'PROTECTED_DELETE')
})

test('denies deleting the profile root through its aliases', () => {
  for (const command of [
    'Remove-Item -LiteralPath $HOME -Recurse -Force',
    'Remove-Item -Path $env:USERPROFILE -Recurse -Force',
    'Remove-Item "${env:USERPROFILE}" -Recurse',
    `Remove-Item -LiteralPath '${home}' -Recurse -Force`,
    'rd /s /q %USERPROFILE%',
    'del /s /q %USERPROFILE%',
    'rm -rf ~',
    'rm -rf $HOME',
  ]) {
    assert.equal(pwsh(command)?.kind, 'deny', command)
  }
})

test('denies drive roots and the agent state directories', () => {
  for (const command of [
    'Remove-Item C:\\ -Recurse -Force',
    'Remove-Item D:\\ -Recurse -Force',
    `Remove-Item '${home}\\.dsh' -Recurse -Force`,
    `Remove-Item '${home}\\.ssh' -Recurse -Force`,
    `Remove-Item -LiteralPath '${home}\\.workbuddy' -Recurse -Force`,
  ]) {
    assert.equal(pwsh(command)?.kind, 'deny', command)
  }
})

test('expands home aliases before matching state directories', () => {
  for (const command of [
    'rm -rf ~/.ssh',
    'rm -rf ~/.dsh',
    'Remove-Item $HOME/.workbuddy -Recurse -Force',
    'Remove-Item $HOME/.aws -Recurse -Force',
    'Remove-Item ~/.kube -Recurse -Force',
    'Remove-Item $env:USERPROFILE/.config -Recurse -Force',
  ]) {
    assert.equal(pwsh(command)?.kind, 'deny', command)
  }
})

test('allows deleting an explicit subdirectory', () => {
  for (const command of [
    `Remove-Item '${home}\\Downloads\\old-build' -Recurse -Force`,
    'Remove-Item $env:TEMP\\dsh-old-home -Recurse -Force',
    'Remove-Item .\\dist -Recurse -Force',
    'Get-ChildItem $home',
    'Remove-Item "$home\\AppData\\Local\\Temp\\x" -Recurse',
  ]) {
    assert.equal(pwsh(command), undefined, command)
  }
})

test('resolves . and .. against the call workdir', () => {
  assert.equal(pwsh('Remove-Item . -Recurse -Force', home)?.kind, 'deny')
  assert.equal(pwsh('Remove-Item .. -Recurse -Force', `${home}\\a`)?.kind, 'deny')
  assert.equal(pwsh('Remove-Item . -Recurse -Force', 'D:\\ai\\工作区'), undefined)
})

test('denies a mirror copy whose destination is protected', () => {
  assert.equal(pwsh(`robocopy D:\\src '${home}' /MIR`)?.kind, 'deny')
  assert.equal(pwsh('robocopy D:\\src .. /MIR', `${home}\\a`)?.kind, 'deny')
  assert.equal(pwsh('robocopy D:\\src ~/.ssh /MIR')?.kind, 'deny')
  assert.equal(pwsh('robocopy D:\\src D:\\dst /MIR'), undefined)
})

test('denies ancestors of the home directory and general relative traversals', () => {
  assert.equal(pwsh(`Remove-Item '${parent}' -Recurse -Force`)?.kind, 'deny')
  assert.equal(pwsh('rm -rf ~/..')?.kind, 'deny')
  assert.equal(pwsh('rm -rf ~/../..')?.kind, 'deny')
  assert.equal(pwsh('Remove-Item .. -Recurse', home)?.kind, 'deny')
  assert.equal(pwsh('rm -rf ../..', `${home}\\a`)?.kind, 'deny')
  assert.equal(pwsh('rm -rf ./..', `${home}\\a`)?.kind, 'deny')
  assert.equal(pwsh('Remove-Item .ssh -Recurse', home)?.kind, 'deny')
})

test('ignores non-shell tools and commands without a delete verb', () => {
  assert.equal(inspectCall({ name: 'read', arguments: { command: 'Remove-Item C:\\ -Recurse' } }), undefined)
  assert.equal(inspectCall({ name: 'pwsh', arguments: { command: 'Get-ChildItem C:\\Users' } }), undefined)
  assert.equal(inspectCall({ name: 'pwsh', arguments: {} }), undefined)
  assert.equal(inspectCall({ name: 'pwsh' }), undefined)
  assert.equal(evaluate(''), undefined)
})

test('does not throw on malformed input', () => {
  assert.equal(inspectCall(null), undefined)
  assert.equal(inspectCall({ name: 'pwsh', arguments: 'nope' }), undefined)
  assert.equal(evaluate(undefined, undefined), undefined)
})
