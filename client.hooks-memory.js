/**
 * AI for Memory — panel memory-action hook.
 *
 * A package-local chunk of client.js. State and callbacks are injected
 * through create(deps); this chunk returns only its own hooks.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks-memory.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelHookDeps} */ deps) {
        const { React, callApi, currentPanelSessionId, t } = deps;

function useMemoryActions(/** @type {any} */ {
    selectedRoot,
    panelSession,
    panelScope,
    readOnlyConversation = false,
    showTool,
    load,
    setNotice,
    setToolBusy,
  }) {
    const [, setAskAction] = React.useState('models');
    const [query, setQuery] = React.useState('');
    const [searchHitKeys, setSearchHitKeys] = React.useState(null);
    const [searchHitQuery, setSearchHitQuery] = React.useState('');
    const [sqlQuery, setSqlQuery] = React.useState('');
    const [deleteArmed, setDeleteArmed] = React.useState('');
    const [contextClearArmed, setContextClearArmed] = React.useState(false);
    const [contextPruneArmed, setContextPruneArmed] = React.useState(false);
    const [pendingBusy, setPendingBusy] = React.useState('');
    const [memoryAction, setMemoryAction] = React.useState('remember');
    const [memoryText, setMemoryText] = React.useState('');
    const [memoryName, setMemoryName] = React.useState('');
    const [askText, setAskText] = React.useState('ping');
    const [askDocs, setAskDocs] = React.useState('');
    const [askBusy, setAskBusy] = React.useState(false);
    const [askResult, setAskResult] = React.useState('');
    const writeBlocked = (/** @type {any} */ row) => readOnlyConversation
      || Boolean(row && row.session_scope !== 'shared' && row.session_owned === false);
    const runSearch = async (/** @type {any} */ text, /** @type {any} */ route = 'auto') => {
      const next = String(text ?? query).trim();
      if (next === '' || selectedRoot === '') return;
      setQuery(next);
      setToolBusy('search');
      showTool(t.searchResult, t.searching);
      try {
        const payload = await callApi('/search', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: panelSession,
            query: next,
            scope: panelScope,
            route,
            top_k: 10,
          },
        });
        showTool(route === 'sql' ? t.sqlResult : t.searchResult, payload.text ?? '');
        if (route === 'sql') {
          setSearchHitKeys(null);
          setSearchHitQuery('');
        } else {
          try {
            const structured = await callApi('/search/hits', {
              method: 'POST',
              body: {
                root: selectedRoot,
                session: panelSession,
                query: next,
                scope: panelScope,
                top_k: 10,
              },
            });
            setSearchHitKeys(Array.isArray(structured?.hits)
              ? structured.hits.map((/** @type {any} */ hit) => `${String(hit.session_key ?? '')}:${String(hit.doc_id ?? '')}`)
              : []);
            setSearchHitQuery(next);
          } catch {
            // The text result is still useful; fall back to the local filter.
            setSearchHitKeys(null);
            setSearchHitQuery('');
          }
        }
      } catch (searchError) {
        setSearchHitKeys(null);
        setSearchHitQuery('');
        showTool(t.searchResult, `${t.searchFailed}: ${String(/** @type {any} */ (searchError)?.message ?? searchError)}`);
      } finally {
        setToolBusy('');
      }
    };
    const runContextAction = async (/** @type {any} */ action) => {
      if (readOnlyConversation) {
        setNotice({ kind: 'err', text: t.readOnlyConversation });
        return;
      }
      if (action === 'clear' && !contextClearArmed) {
        setContextClearArmed(true);
        return;
      }
      if (action === 'prune' && !contextPruneArmed) {
        setContextPruneArmed(true);
        setNotice({ kind: 'warn', text: t.contextPruneConfirm });
        return;
      }
      setContextClearArmed(false);
      setContextPruneArmed(false);
      setToolBusy(`context:${action}`);
      try {
        const payload = await callApi('/context/action', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: panelSession,
            action,
            ...(action === 'prune' ? { confirm: true } : {}),
          },
        });
        showTool(action === 'save' ? t.contextSaveTitle : action === 'prune' ? t.contextPruneTitle : t.contextClearTitle, payload.text ?? '');
        setNotice({
          kind: 'ok',
          text: action === 'save' ? t.contextSaved : action === 'prune' ? t.contextPruned : t.contextClearQueued,
        });
        await load(selectedRoot);
      } catch (actionError) {
        setNotice({ kind: 'err', text: `${t.contextActionFailed}: ${String(/** @type {any} */ (actionError)?.message ?? actionError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const restoreContextRow = async (/** @type {any} */ row) => {
      if (readOnlyConversation) {
        setNotice({ kind: 'err', text: t.readOnlyConversation });
        return;
      }
      setToolBusy(`context:${row.context_id}`);
      try {
        const payload = await callApi('/context/restore', {
          method: 'POST',
          body: {
            root: selectedRoot,
            // Injection happens into the live conversation, not into the
            // archive's source. The context id may live in any visible
            // conversation; the write target is still the current chat.
            session: currentPanelSessionId() || panelSession,
            context_id: row.context_id,
            scope: 'all',
          },
        });
        showTool(t.contextRestoreTitle, payload.text ?? '');
        setNotice({ kind: 'ok', text: t.contextRestored });
        await load(selectedRoot);
      } catch (restoreError) {
        setNotice({ kind: 'err', text: `${t.contextRestoreFailed}: ${String(/** @type {any} */ (restoreError)?.message ?? restoreError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const restoreSnapshotRow = async (/** @type {any} */ row) => {
      if (readOnlyConversation) {
        setNotice({ kind: 'err', text: t.readOnlyConversation });
        return;
      }
      setToolBusy(`snapshot:${row.snapshot_id}`);
      try {
        const payload = await callApi('/snapshot/restore', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: row.session_id || row.session_key || panelSession,
            snapshot_id: row.snapshot_id,
          },
        });
        showTool(t.snapshotRestoreTitle, payload.text ?? '');
      } catch (restoreError) {
        setNotice({ kind: 'err', text: `${t.snapshotRestoreFailed}: ${String(/** @type {any} */ (restoreError)?.message ?? restoreError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const resolvePendingUpdate = async (/** @type {any} */ row, /** @type {any} */ action, /** @type {any} */ text) => {
      if (writeBlocked(row)) {
        setNotice({ kind: 'err', text: t.readOnlyConversation });
        return;
      }
      setPendingBusy(row.pending_id);
      setNotice(null);
      try {
        const targetScope = row.session_scope === 'shared' || row.origin_scope === 'shared'
          ? 'shared' : 'session';
        await callApi('/knowledge/pending/resolve', {
          method: 'POST',
          body: {
            root: selectedRoot,
            scope: targetScope,
            session: targetScope === 'shared'
              ? ''
              : (row.session_key || row.origin_key || panelSession),
            pending_id: row.pending_id,
            action,
            ...(typeof text === 'string' && text.trim() !== '' ? { text } : {}),
          },
        });
        setNotice({
          kind: 'ok',
          text: row.kind === 'candidate'
            ? (action === 'accept' ? t.pendingCandidateAccepted : t.pendingCandidateRejected)
            : (action === 'accept' ? t.pendingAccepted : t.pendingRejected),
        });
        await load(selectedRoot);
      } catch (resolveError) {
        setNotice({ kind: 'err', text: `${t.pendingResolveFailed}: ${String(/** @type {any} */ (resolveError)?.message ?? resolveError)}` });
      } finally {
        setPendingBusy('');
      }
    };
    const forgetKnowledgeDoc = async (/** @type {any} */ doc) => {
      if (writeBlocked(doc)) {
        setNotice({ kind: 'err', text: t.readOnlyConversation });
        return;
      }
      if (deleteArmed !== doc.doc_id) {
        setDeleteArmed(doc.doc_id);
        return;
      }
      setDeleteArmed('');
      try {
        await callApi('/knowledge/forget', {
          method: 'POST',
          body: {
            root: selectedRoot,
            scope: doc.session_scope === 'shared' ? 'shared' : 'session',
            session: doc.session_key || doc.session_id || panelSession,
            doc_id: doc.doc_id,
          },
        });
        setNotice({ kind: 'ok', text: t.forgotten });
        await load(selectedRoot);
      } catch (forgetError) {
        setNotice({ kind: 'err', text: `${t.forgetFailed}: ${String(/** @type {any} */ (forgetError)?.message ?? forgetError)}` });
      }
    };
    const runMemoryAction = async () => {
      if (readOnlyConversation) {
        setNotice({ kind: 'err', text: t.readOnlyConversation });
        return;
      }
      const action = memoryAction;
      /** @type {any} */
      const body = {
        root: selectedRoot,
        session: panelSession,
        action,
        scope: panelScope,
      };
      if (action === 'stage') {
        if (memoryText.trim() === '') {
          setNotice({ kind: 'err', text: t.memoryTextRequired });
          return;
        }
        body.content = memoryText.trim();
        body.kind = 'action';
        body.source = 'gui';
        body.verify = 'pass';
      } else if (action === 'remember') {
        if (memoryText.trim() === '') {
          setNotice({ kind: 'err', text: t.memoryTextRequired });
          return;
        }
        body.text = memoryText.trim();
        body.category = 'project_facts';
      } else if (action === 'snapshot') {
        body.name = memoryName.trim() || `panel_${Date.now()}`;
        body.state = {};
      } else if (action === 'incident') {
        body.title = memoryName.trim() || memoryText.trim().split('\n')[0] || '面板记录的事故';
        body.what_happened = memoryText.trim();
        body.severity = 'medium';
      }
      setToolBusy(`memory:${action}`);
      try {
        const payload = await callApi('/memory/action', { method: 'POST', body });
        showTool(t.memoryActionResult, payload.text ?? '');
        setNotice({ kind: 'ok', text: t.memoryActionDone });
        setMemoryText('');
        await load(selectedRoot);
      } catch (memoryError) {
        setNotice({ kind: 'err', text: `${t.memoryActionFailed}: ${String(/** @type {any} */ (memoryError)?.message ?? memoryError)}` });
      } finally {
        setToolBusy('');
      }
    };
    const runAskAction = async (/** @type {any} */ action) => {
      setAskAction(action);
      setAskBusy(true);
      setAskResult('');
      /** @type {any} */
      const body = { root: selectedRoot, action };
      if (action === 'chat') body.prompt = askText.trim() || 'ping';
      else if (action === 'embed') body.text = askText.trim() || 'ping';
      else if (action === 'rerank') {
        body.query = askText.trim() || 'ping';
        body.documents = askDocs.split('\n').map((/** @type {any} */ row) => row.trim()).filter(Boolean);
        if (body.documents.length === 0) body.documents = [askText.trim() || 'ping'];
      } else if (action === 'probe') body.deep = true;
      try {
        const payload = await callApi('/ask', { method: 'POST', body });
        setAskResult(payload.text ?? '');
      } catch (askError) {
        setAskResult(`${t.askFailed}: ${String(/** @type {any} */ (askError)?.message ?? askError)}`);
      } finally {
        setAskBusy(false);
      }
    };
    return {
      query,
      searchHitKeys,
      searchHitQuery,
      sqlQuery,
      deleteArmed,
      contextClearArmed,
      contextPruneArmed,
      pendingBusy,
      memoryAction,
      memoryText,
      memoryName,
      askText,
      askDocs,
      askBusy,
      askResult,
      runSearch,
      runContextAction,
      restoreContextRow,
      restoreSnapshotRow,
      resolvePendingUpdate,
      forgetKnowledgeDoc,
      runMemoryAction,
      runAskAction,
      setQuery,
      setSearchHitKeys,
      setSearchHitQuery,
      setSqlQuery,
      setDeleteArmed,
      setContextClearArmed,
      setContextPruneArmed,
      setPendingBusy,
      setMemoryAction,
      setMemoryText,
      setMemoryName,
      setAskText,
      setAskDocs,
      setAskBusy,
      setAskResult,
    };
  }

        return { useMemoryActions };
      },
    };
  },
});
