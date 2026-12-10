/**
 * Skill library API routes for the panel.
 *
 * Read-only listing/reading plus explicit import/remove; the external skill
 * roots are edited in the plugin config (same editor the settings page uses).
 * Registered by installApi(); handlers receive the shared api context.
 */

import { PREFIX } from './api-core.js';
import { resolveRegisteredRoot } from './registry.js';
import { capabilityDenied, validateConfig } from './config.js';
import { appendAudit } from './audit.js';
import { importSkill, readSkill, removeSkill, scanSkills, setSkillEnabled, skillRoots } from './skill.js';
import { errorMessage } from './util.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerSkillRoutes(register, api) {
  const { deps, sendJson, readJson, fixedRoots } = api;
  const config = () => deps.config ?? {};

  /** @param {any} raw @returns {string|null} */
  const rootOf = (raw) => {
    try {
      const root = resolveRegisteredRoot(raw, deps.registryDir, fixedRoots());
      return typeof root === 'string' && root !== '' ? root : null;
    } catch {
      return null;
    }
  };

  /** Catalog rows only: no skill body crosses this route. */
  register(`${PREFIX}/skills`, async (request, response) => {
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' });
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const root = rootOf(url.searchParams.get('root') ?? '');
    if (root === null) {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const cfg = config();
    const { managed, dirs } = skillRoots(root, cfg, '');
    const skills = scanSkills(root, cfg, '', { includeDisabled: true }).map((entry) => ({
      name: entry.name,
      description: entry.description,
      source: entry.source,
      dir: entry.dir,
      chars: entry.chars,
      tags: entry.tags,
      headings: entry.headings.slice(0, 8),
      enabled: entry.enabled !== false,
    }));
    sendJson(response, 200, {
      ok: true,
      root,
      managed,
      dirs,
      skillDirs: Array.isArray(cfg.skillDirs) ? cfg.skillDirs : [],
      skills,
      maxChars: Number.isInteger(cfg.skillMaxChars) ? cfg.skillMaxChars : 12000,
    });
  });

  /** Hide/show one skill without deleting it. */
  register(`${PREFIX}/skills/toggle`, async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' });
      response.end();
      return;
    }
    const body = await readJson(request);
    const root = rootOf(body?.root ?? '');
    if (root === null) {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const name = String(body?.name ?? '').trim();
    if (name === '') {
      sendJson(response, 400, { ok: false, error: '缺少技能名' });
      return;
    }
    const result = setSkillEnabled(root, name, body?.enabled !== false);
    if (!result.ok) {
      sendJson(response, 400, { ok: false, error: result.error });
      return;
    }
    appendAudit(deps.registryDir, {
      action: result.enabled ? 'skill.enable' : 'skill.disable',
      root,
      detail: result.name ?? name,
    });
    sendJson(response, 200, { ok: true, name: result.name, enabled: result.enabled });
  });

  /** Read one body on demand; the catalog route never carries it. */
  register(`${PREFIX}/skills/read`, async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' });
      response.end();
      return;
    }
    const body = await readJson(request);
    const root = rootOf(body?.root ?? '');
    if (root === null) {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const name = String(body?.name ?? '').trim();
    if (name === '') {
      sendJson(response, 400, { ok: false, error: '缺少技能名' });
      return;
    }
    const cfg = config();
    const skill = readSkill(root, cfg, '', name, {
      maxChars: Number.isInteger(cfg.skillMaxChars) ? cfg.skillMaxChars : 12000,
    });
    if (!skill) {
      sendJson(response, 404, { ok: false, error: `没有名为 ${name} 的技能` });
      return;
    }
    sendJson(response, 200, { ok: true, skill });
  });

  register(`${PREFIX}/skills/import`, async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' });
      response.end();
      return;
    }
    const body = await readJson(request);
    const root = rootOf(body?.root ?? '');
    if (root === null) {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const result = importSkill(root, config(), '', String(body?.source ?? ''), {
      name: typeof body?.name === 'string' ? body.name : undefined,
    });
    if (!result.ok) {
      sendJson(response, 400, { ok: false, error: result.error });
      return;
    }
    appendAudit(deps.registryDir, { action: 'skill.import', root, detail: result.name });
    sendJson(response, 200, {
      ok: true,
      name: result.name,
      dir: result.dir,
      files: result.files,
      bytes: result.bytes,
    });
  });

  register(`${PREFIX}/skills/remove`, async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' });
      response.end();
      return;
    }
    const body = await readJson(request);
    const root = rootOf(body?.root ?? '');
    if (root === null) {
      sendJson(response, 400, { ok: false, error: '记忆根目录不可用' });
      return;
    }
    const denied = capabilityDenied(config(), 'forget');
    if (denied !== '') {
      sendJson(response, 403, { ok: false, error: denied });
      return;
    }
    if (body?.force !== true) {
      sendJson(response, 400, { ok: false, error: '删除技能需要 force=true' });
      return;
    }
    const result = removeSkill(root, config(), '', String(body?.name ?? ''));
    if (!result.ok) {
      sendJson(response, 400, { ok: false, error: result.error });
      return;
    }
    appendAudit(deps.registryDir, { action: 'skill.remove', root, detail: result.name });
    sendJson(response, 200, { ok: true, name: result.name });
  });

  /** Add/remove one read-only skill root in the plugin config. */
  register(`${PREFIX}/skills/roots`, async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'POST' });
      response.end();
      return;
    }
    const body = await readJson(request);
    const action = body?.action === 'remove' ? 'remove' : body?.action === 'add' ? 'add' : '';
    const dir = String(body?.dir ?? '').trim();
    if (action === '' || dir === '') {
      sendJson(response, 400, { ok: false, error: 'action 必须是 add/remove，且需要 dir' });
      return;
    }
    const current = config();
    const existing = Array.isArray(current.skillDirs) ? current.skillDirs : [];
    const next = action === 'add'
      ? [...existing.filter((/** @type {any} */ item) => item !== dir), dir].slice(0, 20)
      : existing.filter((/** @type {any} */ item) => item !== dir);
    const validated = validateConfig({ ...current, skillDirs: next });
    if (validated.ok !== true) {
      sendJson(response, 400, { ok: false, error: validated.issues?.[0]?.message ?? 'skillDirs 不合法' });
      return;
    }
    if (!deps.editor || typeof deps.editor.edit !== 'function' || !deps.entry) {
      sendJson(response, 503, { ok: false, error: '当前运行环境不允许从面板修改配置' });
      return;
    }
    try {
      await deps.editor.edit(deps.entry, (/** @type {any} */ previous) => ({
        ...(previous ?? {}),
        skillDirs: validated.value.skillDirs,
      }));
    } catch (error) {
      sendJson(response, 500, { ok: false, error: `保存 skillDirs 失败：${errorMessage(error)}` });
      return;
    }
    appendAudit(deps.registryDir, { action: 'skill.roots', root: String(body?.root ?? ''), detail: `${action} ${dir}` });
    sendJson(response, 200, { ok: true, skillDirs: validated.value.skillDirs });
  });
}
