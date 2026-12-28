/**
 * AI for Memory — panel diagnostics hook.
 *
 * A package-local chunk of client.js. State and callbacks are injected
 * through create(deps); this chunk returns only its own hooks.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks-diagnostics.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelHookDeps} */ deps) {
        const { React, callApi, colors, formatBytes, h, styles, t } = deps;

function useDiagnosticsState(/** @type {any} */ {
    view,
    selectedRoot,
    setNotice,
    setError,
  }) {
    const isDiagnostics = view === 'diagnostics';
    const isOverview = view === 'overview';
    const [diagnostics, setDiagnostics] = React.useState(null);
    const [diagnosticsBusy, setDiagnosticsBusy] = React.useState(false);
    const [securityCheck, setSecurityCheck] = React.useState(null);
    const [selectedConversations, setSelectedConversations] = React.useState(() => new Set());
    const [bulkBusy, setBulkBusy] = React.useState('');
    const [sessionLogScan, setSessionLogScan] = React.useState(null);
    const [sessionLogBusy, setSessionLogBusy] = React.useState('');
    const [sessionLogArmed, setSessionLogArmed] = React.useState('');
    const [sessionLogPreview, setSessionLogPreview] = React.useState(null);
    const [sessionLogResult, setSessionLogResult] = React.useState('');
    const [snapshotCompare, setSnapshotCompare] = React.useState({ left: '', right: '', result: null, error: '' });
    React.useEffect(() => {
      if (!isDiagnostics || selectedRoot === '') return undefined;
      let cancelled = false;
      setDiagnosticsBusy(true);
      void callApi(`/diagnostics?root=${encodeURIComponent(selectedRoot)}`)
        .then((/** @type {any} */ payload) => {
          if (!cancelled) {
            setDiagnostics(payload ?? null);
            setSelectedConversations(new Set());
          }
        })
        .catch((/** @type {any} */ diagError) => {
          if (!cancelled) setError(String(/** @type {any} */ (diagError)?.message ?? diagError));
        })
        .finally(() => {
          if (!cancelled) setDiagnosticsBusy(false);
        });
      // Session logs live outside the memory root, so they are scanned on the
      // same visit but independently: a shallow scan only decodes headers.
      void callApi('/session-logs?deep=0')
        .then((/** @type {any} */ payload) => { if (!cancelled) setSessionLogScan(payload ?? null); })
        .catch(() => {});
      return () => { cancelled = true; };
    }, [isDiagnostics, selectedRoot]);
    // The security report belongs to one memory root. Drop the previous
    // root's status immediately and refresh when the diagnostic target changes.
    React.useEffect(() => {
      if (!isDiagnostics || selectedRoot === '') {
        setSecurityCheck(null);
        return undefined;
      }
      let cancelled = false;
      setSecurityCheck(null);
      void callApi(`/security/check?root=${encodeURIComponent(selectedRoot)}`)
        .then((/** @type {any} */ payload) => { if (!cancelled) setSecurityCheck(payload?.report ?? null); })
        .catch(() => { if (!cancelled) setSecurityCheck(null); });
      return () => { cancelled = true; };
    }, [isDiagnostics, selectedRoot]);
    // Overview only needs the cheap header scan; the deep validator is an
    // explicit diagnostics action because it can inflate large logs.
    React.useEffect(() => {
      if (!isOverview) return undefined;
      let cancelled = false;
      void callApi('/session-logs?deep=0&limit=20')
        .then((/** @type {any} */ payload) => { if (!cancelled) setSessionLogScan(payload ?? null); })
        .catch(() => {});
      return () => { cancelled = true; };
    }, [isOverview, selectedRoot]);
    const loadSessionLogs = async (/** @type {any} */ deep) => {
      setSessionLogBusy(deep ? 'deep' : 'scan');
      setSessionLogPreview(null);
      setSessionLogArmed('');
      setSessionLogResult('');
      try {
        const payload = await callApi(`/session-logs?deep=${deep ? '1' : '0'}${deep ? '&limit=20' : ''}`);
        setSessionLogScan(payload ?? null);
      } catch (scanError) {
        setNotice({ kind: 'err', text: String(/** @type {any} */ (scanError)?.message ?? scanError) });
      } finally {
        setSessionLogBusy('');
      }
    };
    const runSessionLogRepair = async (/** @type {any} */ file, /** @type {any} */ compact = false, /** @type {any} */ apply = false) => {
      setSessionLogBusy(apply ? 'repair' : 'preview');
      setSessionLogResult('');
      try {
        const payload = await callApi('/session-logs/repair', {
          method: 'POST',
          body: { session: file, compact, apply },
        });
        const report = payload?.report ?? {};
        if (!apply) {
          setSessionLogPreview({
            file,
            text: String(payload?.text ?? ''),
            dropped: Number.isInteger(report.dropped) ? report.dropped : null,
            strategy: report.strategy ?? (compact ? 'compact' : 'auto'),
          });
          setSessionLogArmed(file);
          return;
        }
        setSessionLogArmed('');
        setSessionLogPreview(null);
        setSessionLogResult(String(payload?.text ?? t.diagSessionLogOk));
        await loadSessionLogs(true);
      } catch (repairError) {
        setSessionLogResult(String(/** @type {any} */ (repairError)?.message ?? repairError));
        setSessionLogArmed('');
        setSessionLogPreview(null);
      } finally {
        setSessionLogBusy('');
      }
    };
    const sessionLogRow = (/** @type {any} */ row) => {
      const torn = Array.isArray(row.anomalies) && row.anomalies.includes('torn-tail');
      const statusText = torn ? t.diagSessionLogTorn
        : row.status === 'ok' ? t.diagSessionLogOk
          : row.status === 'corrupt' ? t.diagSessionLogCorrupt
            : row.status === 'unreadable' ? t.diagSessionLogUnreadable
              : row.status === 'unsupported' ? t.diagSessionLogUnsupported
                : t.diagSessionLogUnknown;
      const broken = row.status === 'corrupt' || row.status === 'unreadable' || torn;
      const oversized = row.status === 'ok' && Array.isArray(row.anomalies) && row.anomalies.includes('oversized');
      const actionable = broken || oversized;
      const armed = sessionLogArmed === row.file;
      const preview = sessionLogPreview && sessionLogPreview.file === row.file ? sessionLogPreview : null;
      const sizeText = row.logicalBytes === null || row.logicalBytes === undefined
        ? formatBytes(row.physicalBytes)
        : `${formatBytes(row.logicalBytes)} / ${formatBytes(row.physicalBytes)}`;
      const confirmText = preview
        ? (preview.strategy === 'compact'
          ? t.diagSessionLogCompactConfirm
          : (preview.strategy === 'salvage'
            ? t.diagSessionLogRepairConfirm
            : t.diagSessionLogRepairConfirmDropped.replace('{n}', String(preview.dropped ?? 0))))
        : null;
      return h('div', {
        key: row.file,
        style: {
          display: 'flex', alignItems: 'center', gap: '7px', padding: '3px 0',
          borderTop: `1px solid ${colors.border}`, fontSize: '12px',
        },
      },
      h('span', {
        style: { ...styles.mono, flex: '1 1 180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: row.file,
      }, row.id),
      h('span', { style: { flex: '0 0 62px', color: broken ? colors.error : colors.secondary } }, statusText),
      h('span', { style: { ...styles.mono, flex: '0 0 132px', color: colors.secondary } }, sizeText),
      h('span', { style: { ...styles.mono, flex: '0 0 58px', color: colors.secondary } },
        row.events === null || row.events === undefined ? '—' : String(row.events)),
      h('button', {
        type: 'button',
        className: 'aim-btn',
        style: { ...styles.button, padding: '1px 7px', fontSize: '11px', marginLeft: 'auto' },
        disabled: sessionLogBusy !== '' || !actionable,
        onClick: () => {
          if (armed && preview) void runSessionLogRepair(row.file, oversized && !broken, true);
          else void runSessionLogRepair(row.file, oversized && !broken, false);
        },
      }, preview
        ? confirmText
        : (oversized && !broken ? t.diagSessionLogCompact : t.diagSessionLogRepair)));
    };
    /**
     * One card shared by the overview (compact: only problems) and the
     * diagnostics page (full list). Repair is a two-step button because it
     * rewrites a file on disk.
     */
    const refreshDiagnostics = async () => {
      if (selectedRoot === '') return;
      setDiagnosticsBusy(true);
      try {
        const payload = await callApi(`/diagnostics?root=${encodeURIComponent(selectedRoot)}`);
        setDiagnostics(payload ?? null);
        try {
          const checkPayload = await callApi(`/security/check?root=${encodeURIComponent(selectedRoot)}`);
          setSecurityCheck(checkPayload?.report ?? null);
        } catch {
          setSecurityCheck(null);
        }
      } catch (diagError) {
        setNotice({ kind: 'err', text: String(/** @type {any} */ (diagError)?.message ?? diagError) });
      } finally {
        setDiagnosticsBusy(false);
      }
    };
    const openRecord = async (/** @type {any} */ kind, /** @type {any} */ id, /** @type {any} */ scope, /** @type {any} */ session) => {
      try {
        await callApi('/reveal', {
          method: 'POST',
          body: { root: selectedRoot, kind, id, scope, session },
        });
      } catch (revealError) {
        setNotice({ kind: 'err', text: String(/** @type {any} */ (revealError)?.message ?? revealError) });
      }
    };
    
    const bulkConversations = async (/** @type {any} */ action) => {
      if (selectedConversations.size === 0) return;
      setBulkBusy(action);
      try {
        const payload = await callApi('/conversations/bulk', {
          method: 'POST',
          body: { root: selectedRoot, action, keys: [...selectedConversations] },
        });
        setDiagnostics((/** @type {any} */ prev) => (prev ? { ...prev, conversations: payload.conversations ?? [] } : prev));
        setSelectedConversations(new Set());
      } catch (bulkError) {
        setNotice({ kind: 'err', text: String(/** @type {any} */ (bulkError)?.message ?? bulkError) });
      } finally {
        setBulkBusy('');
      }
    };
    return {
      diagnostics,
      diagnosticsBusy,
      securityCheck,
      selectedConversations,
      bulkBusy,
      sessionLogScan,
      sessionLogBusy,
      sessionLogArmed,
      sessionLogPreview,
      sessionLogResult,
      snapshotCompare,
      refreshDiagnostics,
      openRecord,
      bulkConversations,
      loadSessionLogs,
      runSessionLogRepair,
      sessionLogRow,
      setSnapshotCompare,
      setSelectedConversations,
    };
  }

        return { useDiagnosticsState };
      },
    };
  },
});
