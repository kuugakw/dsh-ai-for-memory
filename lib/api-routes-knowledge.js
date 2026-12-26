/**
 * Knowledge/relation API routes for the panel.
 *
 * Registered by registerMemoryRoutes(); handlers receive the shared api context.
 */
import { PREFIX, rootOrReply } from './api-core.js';
import { scheduleLocalRagRefresh } from './rag-auto.js';
import { appendAudit } from './audit.js';
import { errorMessage } from './errors.js';
import { requireMethod } from './http-utils.js';
import { discoverRelationsForStore } from './relation-discovery.js';
import { writeScopeOf, runOnStore, scopedWriteOrReplyFor } from './api-routes-shared.js';

/**
 * @param {(routePath: string, handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => any, options?: any) => any} register
 * @param {any} api
 */
export function registerKnowledgeRoutes(register, api) {
  const { deps, sendJson, readJson, readPost, storeForScope } = api;
  /** @type {typeof register} */
  const registerRelated = (routePath, handler) => register(routePath, handler, { feature: 'aim_related' });
  /** @type {typeof register} */
  const registerKnowledge = (routePath, handler) => register(routePath, handler, { feature: 'aim_memory' });
  /**
   * @param {any} response
   * @param {string} rootPath
   * @param {any} scope
   * @param {any} session
   */
  const scopedWriteOrReply = (response, rootPath, scope, session) =>
    scopedWriteOrReplyFor(storeForScope, sendJson, response, rootPath, scope, session);

  registerKnowledge(`${PREFIX}/knowledge/verify`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      // 与 register() 的统一门重复（已关闭，保留作为语义标记）：
      // if (!isTrustedRequest(request)) {
      //   sendJson(response, 403, { ok: false, error: '请求来源不受信任' });
      //   return;
      // }
      const body = await readJson(request);
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const scope = writeScopeOf(body?.scope);
      const resolved = scopedWriteOrReply(response, rootPath, scope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'verifyKnowledge', body?.doc_id);
      if (result.verified !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.verify', root: rootPath, detail: result.doc_id ?? body?.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Correct a model-written document and confirm the corrected sentence. */
  registerKnowledge(`${PREFIX}/knowledge/edit`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const desiredScope = writeScopeOf(body?.scope);
      // A correction may target a document in a closed conversation, so the
      // write permission is checked for the supplied session, not the current one.
      const resolved = scopedWriteOrReply(response, rootPath, desiredScope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'editKnowledge', body?.doc_id, {
        text: body?.text,
        category: body?.category,
      });
      if (result.verified !== true) {
        sendJson(response, 404, { ok: false, error: result.reason ?? '知识不存在' });
        return;
      }
      appendAudit(deps.registryDir, {
        action: 'knowledge.edit',
        root: rootPath,
        detail: `${result.doc_id}: ${String(body?.text ?? '').slice(0, 80)}`,
      });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

  registerKnowledge(`${PREFIX}/knowledge/verify/batch`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const resolved = scopedWriteOrReply(response, rootPath, body?.scope, body?.session);
      if (resolved === null) return;
      const ids = /** @type {any[]} */ (Array.isArray(body?.doc_ids) ? body.doc_ids : [])
        .map((id) => String(id ?? '')).filter((id) => id !== '').slice(0, 500);
      if (ids.length === 0) {
        sendJson(response, 400, { ok: false, error: '没有选择知识' });
        return;
      }
      /** @type {any[]} */
      const results = [];
      for (const id of ids) {
        results.push(await runOnStore(resolved.store, 'verifyKnowledge', id));
      }
      const verified = results.filter((row) => row.verified === true).length;
      appendAudit(deps.registryDir, {
        action: 'knowledge.verify.batch',
        root: rootPath,
        detail: `${verified}/${ids.length}`,
      });
      if (verified > 0) scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, verified, total: ids.length, results });
    });

  registerKnowledge(`${PREFIX}/knowledge/unverify`, async (request, response) => {
      const body = await readPost(request, response);
      if (body === null) return;
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return;
      const resolved = scopedWriteOrReply(response, rootPath, body?.scope, body?.session);
      if (resolved === null) return;
      const result = await runOnStore(resolved.store, 'unverifyKnowledge', body?.doc_id);
      if (result.undone !== true) {
        sendJson(response, 400, { ok: false, error: result.reason ?? '不能撤销' });
        return;
      }
      appendAudit(deps.registryDir, { action: 'knowledge.unverify', root: rootPath, detail: result.doc_id });
      scheduleLocalRagRefresh(deps.config, resolved.store);
      sendJson(response, 200, { ok: true, ...result });
    });

    /** Read/write knowledge association graph. The graph lives in the same
     * store as its documents, so all routes use the same scope/session checks
     * and write target as knowledge verify/edit. */
    const relationScopeOf = (/** @type {any} */ value) => (value === 'shared' ? 'shared' : 'session');
    /** @param {any} body @param {import('node:http').ServerResponse} response */
    const relationWriteStoreOrReply = (body, response) => {
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return null;
      const resolved = scopedWriteOrReply(response, rootPath, relationScopeOf(body?.scope), body?.session);
      return resolved === null ? null : { rootPath, resolved };
    };
    /** @param {any} body @param {import('node:http').ServerResponse} response */
    const relationReadStoreOrReply = (body, response) => {
      const rootPath = rootOrReply(api, response, body?.root);
      if (rootPath === '') return null;
      const resolved = storeForScope(rootPath, relationScopeOf(body?.scope), body?.session);
      if (resolved === null) {
        sendJson(response, 404, { ok: false, error: '当前没有可读取的记忆范围' });
        return null;
      }
      return { rootPath, resolved };
    };

  registerRelated(`${PREFIX}/knowledge/relations`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'relate', {
          from: body?.from,
          to: body?.to,
          type: body?.relation ?? body?.type,
          weight: body?.weight,
          evidence: body?.evidence,
          source: typeof body?.source === 'string' && body.source !== '' ? body.source : 'manual',
          verified: body?.verified === true,
        });
        appendAudit(deps.registryDir, {
          action: 'knowledge.relation.add',
          root: target.rootPath,
          detail: `${result.relation?.relation_id ?? ''}: ${body?.from ?? ''} -> ${body?.to ?? ''}`,
        });
        sendJson(response, 200, { ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

  registerRelated(`${PREFIX}/knowledge/relations/verify`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'verifyRelation', body?.relation_id, body?.verified !== false);
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '关系不存在' });
          return;
        }
        appendAudit(deps.registryDir, {
          action: 'knowledge.relation.verify',
          root: target.rootPath,
          detail: String(body?.relation_id ?? ''),
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

  registerRelated(`${PREFIX}/knowledge/relations/forget`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'removeRelation', body?.relation_id);
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '关系不存在' });
          return;
        }
        appendAudit(deps.registryDir, {
          action: 'knowledge.relation.forget',
          root: target.rootPath,
          detail: String(body?.relation_id ?? ''),
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

  registerRelated(`${PREFIX}/knowledge/relations/discover`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationReadStoreOrReply(body, response);
      if (target === null) return;
      try {
        const method = ['lexical', 'embedding', 'llm'].includes(body?.method) ? body.method : 'lexical';
        const result = await discoverRelationsForStore(target.resolved.store, deps.config, {
          method,
          ...(Number.isInteger(body?.limit) ? { limit: body.limit } : {}),
          ...(typeof body?.minScore === 'number' ? { minScore: body.minScore } : {}),
          ...(typeof body?.min_score === 'number' ? { minScore: body.min_score } : {}),
          ...(typeof body?.category === 'string' && body.category.trim() !== '' ? { category: body.category.trim() } : {}),
        });
        if (result.ok !== true) {
          sendJson(response, 400, { ok: false, error: result.error ?? '关系发现失败' });
          return;
        }
        sendJson(response, 200, { ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

  registerRelated(`${PREFIX}/knowledge/related`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationReadStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'relatedDocs', {
          ...(typeof body?.doc_id === 'string' ? { doc_id: body.doc_id } : {}),
          ...(typeof body?.concept === 'string' ? { concept: body.concept } : {}),
          ...(typeof body?.category === 'string' && body.category.trim() !== '' ? { category: body.category.trim() } : {}),
          ...(Number.isInteger(body?.depth) ? { depth: body.depth } : {}),
          ...(Number.isInteger(body?.limit) ? { limit: body.limit } : {}),
          ...(body?.include_auto !== undefined ? { include_auto: body.include_auto === true } : {}),
        });
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '没有找到关联' });
          return;
        }
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

  registerRelated(`${PREFIX}/knowledge/concepts`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'upsertConcept', {
          name: body?.name,
          aliases: body?.aliases,
          description: body?.description,
          concept_id: body?.concept_id,
        });
        appendAudit(deps.registryDir, {
          action: 'knowledge.concept.upsert',
          root: target.rootPath,
          detail: String(result.concept?.id ?? body?.name ?? ''),
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });

  registerRelated(`${PREFIX}/knowledge/concepts/delete`, async (request, response) => {
      if (!requireMethod(request, response, 'POST')) return;
      const body = await readJson(request);
      const target = relationWriteStoreOrReply(body, response);
      if (target === null) return;
      try {
        const result = await runOnStore(target.resolved.store, 'removeConcept', body?.concept_id ?? body?.name);
        if (result.ok !== true) {
          sendJson(response, 404, { ok: false, error: result.error ?? '概念不存在' });
          return;
        }
        appendAudit(deps.registryDir, {
          action: 'knowledge.concept.delete',
          root: target.rootPath,
          detail: `${result.concept?.id ?? ''} (${result.removed_relations} edges)`,
        });
        sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        sendJson(response, 400, { ok: false, error: errorMessage(error) });
      }
    });
}
