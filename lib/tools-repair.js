/**
 * `aim_repair`: DSH session-log diagnosis and repair.
 *
 * Self-contained: it uses the repair/doctor modules and the shared session
 * helpers. The write paths stay behind the same `repair` capability check and
 * the same "never touch the active conversation" guard.
 */

import { capabilityDenied, auditCapability } from './config.js';
import { dshSessionsDir } from './dsh-workspace.js';
import {
  formatRepairReport,
  formatScanReport,
  repairSessionLog,
  resolveSessionLogTarget,
  scanSessionLogs,
} from './session-repair.js';
import { doctorSessions, formatDoctorReport } from './session-doctor.js';
import { isSessionActive } from './activity.js';
import { sessionOf } from './memory-context.js';

/**
 * @param {any} config
 * @param {any} deps
 * @param {any} runtime
 * @returns {any} the model-facing tool definition
 */
export function createRepairTool(config, deps, runtime) {
  return {
    name: 'aim_repair',
    description:
      'DSH 会话日志（session.vN.jsonl.zstd，打不开/日志损坏时常为 stored log is corrupt 或 SessionFormatError）体检与修复。'
      + 'scan 默认读头，deep 解压校验；repair 备份后依次补身份、改写旧便条、截断坏尾；compact 只重排 zstd 帧；'
      + 'doctor 跨日志/索引/投影体检。默认预演，apply=true 才写回。不要修复当前对话；需 Node 22.15+ zstd。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['scan', 'repair', 'compact', 'doctor'],
        description: 'scan/repair/compact/doctor。',
      },
      session: {
        type: 'string',
        description: 'repair/compact：会话 id/前缀或 sessions 内绝对路径。',
      },
      deep: {
        type: 'boolean',
        description: 'scan：解压并逐事件校验。',
      },
      strategy: {
        type: 'string',
        enum: ['auto', 'identity', 'salvage', 'truncate'],
        description: 'auto（默认）/identity/salvage/truncate。',
      },
      apply: {
        type: 'boolean',
        description: 'true 才写回；默认预演。',
      },
      ghosts: {
        type: 'string',
        enum: ['auto', 'placeholder', 'prune', 'keep'],
        description: 'doctor：auto（默认）/placeholder/prune/keep。',
      },
      cache: {
        type: 'string',
        enum: ['clear', 'keep'],
        description: 'doctor：clear（默认）/keep。',
      },
      repairLogs: {
        type: 'boolean',
        description: 'doctor：true 才截断/补身份。',
      },
    },
    /** @param {any} args @param {any} exec */
    async execute(args, exec) {
      const sessionsDir = dshSessionsDir();
      const action = typeof args?.action === 'string' ? args.action : 'scan';
      // Reading (scan/deep) is free; every path that writes a session log
      // requires the repair capability.
      const writes = args?.apply === true;
      if (writes) {
        const denied = capabilityDenied(config, 'repair');
        if (denied !== '') {
          auditCapability('repair', false, `${action} apply=true`, deps?.registryDir);
          return denied;
        }
        auditCapability('repair', true, `${action} apply=true`, deps?.registryDir);
      }
      if (action === 'scan') {
        const scan = await scanSessionLogs(sessionsDir, { deep: args?.deep === true });
        return formatScanReport(scan, { limit: 40 });
      }
      if (action === 'doctor') {
        // doctor can repair several logs in one call; the per-file repair
        // path already refuses the current/active conversation, so pass the
        // same protection down to the batch job.
        const live = sessionOf(exec);
        const skipRepairIds = live === '' ? [] : [live];
        if (runtime?.activeTurns instanceof Set) {
          for (const id of runtime.activeTurns) skipRepairIds.push(String(id));
        }
        const report = await doctorSessions({
          apply: args?.apply === true,
          ghosts: typeof args?.ghosts === 'string' ? args.ghosts : 'auto',
          cache: typeof args?.cache === 'string' ? args.cache : 'clear',
          repairLogs: args?.repairLogs === true,
          allowLocalValidatorWrite: config.allowLocalValidatorWrite === true,
          skipRepairIds,
          workspaceRegistry: deps?.getService?.('workspaceRegistry'),
        });
        return formatDoctorReport(report);
      }
      if (action !== 'repair' && action !== 'compact') throw new Error(`未知 action：${String(action)}`);
      const target = resolveSessionLogTarget(sessionsDir, args?.session);
      const live = sessionOf(exec);
      // The current conversation is always refused; a conversation streaming
      // in another tab is refused too, because repairing it would overwrite
      // events DSH appends after our read.
      const sameAsCurrent = live !== ''
        && target.id.replace(/^session-/, '') === live.replace(/^session-/, '');
      if (args?.apply === true && (isSessionActive(runtime, target.id) || sameAsCurrent)) {
        return '拒绝对仍在进行中的对话执行写回：DSH 正在向它的日志追加事件（可能就在另一个标签页）。'
          + '请等该对话结束后重试；只做预演（apply=false）不受影响。';
      }
      const report = await repairSessionLog(target.file, {
        strategy: typeof args?.strategy === 'string' ? args.strategy : 'auto',
        compact: action === 'compact',
        apply: args?.apply === true,
        allowLocalValidatorWrite: config.allowLocalValidatorWrite === true,
      });
      return formatRepairReport(report);
    },
  };
}
