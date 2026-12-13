# dsh-delete-guard

Host-only DSH bundle: a `tools/pre-execute` policy that denies shell commands deleting the user profile root, a drive root, or agent state directories.

## What it blocks

For `pwsh`, `bash`, `terminal`, and `shell` calls, the policy inspects `arguments.command` before dispatch. A delete verb (`Remove-Item`, `ri`, `rm`, `del`, `erase`, `rd`, `rmdir`) combined with a protected target token is denied with a `PROTECTED_DELETE` reason:

- the profile root through any alias: `~`, `$home`, `$HOME`, `$env:USERPROFILE`, `%USERPROFILE%`, or the literal `C:\Users\<user>`;
- a drive root such as `C:\` or `D:\`;
- `~/.dsh`, `~/.ssh`, `~/.workbuddy`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config`;
- `.` or `..` resolving to one of the above through the call's `workdir`;
- a `robocopy`/`rsync` mirror whose destination is one of the above.

Deleting an explicit subdirectory (`~/.dsh/cache`, `$env:TEMP\x`, `.\dist`) stays allowed, as does anything the policy cannot classify.

## Why

`$home` is a case-insensitive alias of PowerShell's read-only automatic variable `$HOME`. A script that assigned `$home = Join-Path $env:TEMP 'dsh-old-home'` got `VariableNotWritable`, kept the real profile root in `$home`, and its next `Remove-Item -LiteralPath $home -Recurse -Force` deleted `~/.dsh` and part of `~/.workbuddy`. The tool description already warns against assigning `$home`; this policy makes the accident unreachable.

## Limits

The inspection is lexical, not a PowerShell parser: a target assembled at runtime from pieces (`$root + '\sessions'`) is not recognized, and a protected path mentioned in a non-delete context passes. Denials are advisory to the model and appear as ordinary tool errors in the session log.

## Test

```powershell
node --test test/guard.test.mjs
```
