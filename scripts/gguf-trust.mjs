#!/usr/bin/env node
/**
 * Review or update the local GGUF SHA-256 trust manifest.
 *
 * Usage:
 *   npm run gguf:trust -- list
 *   npm run gguf:trust -- approve <model.gguf>
 *   npm run gguf:trust -- forget <model.gguf>
 */

import { verifyGgufFile } from '../lib/gguf-guard.js';
import {
  approveGgufTrust, forgetGgufTrust, listGgufTrust,
} from '../lib/gguf-trust.js';

const args = process.argv.slice(2);
const command = args[0] ?? 'list';
const target = args[1] ?? '';

if (command === 'list') {
  const listed = listGgufTrust();
  if (!listed.ok) {
    console.error(listed.error);
    process.exit(1);
  }
  console.log(`信任清单：${listed.file}`);
  if (listed.models.length === 0) console.log('（还没有已信任的 GGUF）');
  for (const row of listed.models) {
    console.log(`- ${row.path}\n  SHA-256 ${row.sha256}\n  批准 ${row.approvedAt || '-'} / 校验 ${row.verifiedAt || '-'}`);
  }
} else if (command === 'approve') {
  if (target.trim() === '') {
    console.error('用法：npm run gguf:trust -- approve <model.gguf>');
    process.exit(1);
  }
  const structural = verifyGgufFile(target);
  if (!structural.ok) {
    console.error(`结构预检失败：${structural.error}`);
    process.exit(1);
  }
  const result = await approveGgufTrust(target);
  if (!result.ok) {
    console.error(`批准失败：${result.error}`);
    process.exit(1);
  }
  console.log(`已信任：${target}\nSHA-256 ${result.sha256}\n清单：${result.file}`);
} else if (command === 'forget') {
  if (target.trim() === '') {
    console.error('用法：npm run gguf:trust -- forget <model.gguf>');
    process.exit(1);
  }
  const result = await forgetGgufTrust(target);
  if (!result.ok) {
    console.error(`移除失败：${result.error}`);
    process.exit(1);
  }
  console.log(result.removed ? `已移除信任记录：${target}` : `没有找到信任记录：${target}`);
} else {
  console.error('用法：npm run gguf:trust -- list | approve <model.gguf> | forget <model.gguf>');
  process.exit(1);
}
