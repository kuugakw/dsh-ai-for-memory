/**
 * AI for Memory — panel views.
 *
 * A package-local chunk of client.js. UI state and callbacks are injected
 * through create(deps) so this file never reads the entry factory scope
 * directly; the entry builds it only after every sibling chunk has arrived.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.views.js',
  factory() {
    return {
      create(deps) {
        const { Empty, EntryRow, LogRow, React, badgeStyle, callApi, clipPreview, colors, currentPanelSessionId, engineSkipFor, formatBytes, formatTime, h, provenanceLabel, requestPanelConfirm, styles, t } = deps;

const EXTERNAL_PRESETS = [
    { id: 'custom', label: '自定义 / 本地', baseUrl: '', embedModel: '', rerankModel: '' },
    { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', embedModel: 'text-embedding-3-small', rerankModel: '' },
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', embedModel: '', rerankModel: '' },
    { id: 'siliconflow', label: 'SiliconFlow 硅基流动', baseUrl: 'https://api.siliconflow.cn/v1', embedModel: 'BAAI/bge-m3', rerankModel: 'BAAI/bge-reranker-v2-m3' },
    { id: 'dashscope', label: '阿里云百炼（兼容模式）', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', embedModel: 'text-embedding-v3', rerankModel: '' },
    { id: 'zhipu', label: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', embedModel: 'embedding-3', rerankModel: 'rerank' },
    { id: 'moonshot', label: '月之暗面 Kimi', baseUrl: 'https://api.moonshot.cn/v1', embedModel: '', rerankModel: '' },
    { id: 'ark', label: '火山方舟', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', embedModel: 'doubao-embedding', rerankModel: '' },
    { id: 'cohere', label: 'Cohere', baseUrl: 'https://api.cohere.com/v1', embedModel: 'embed-multilingual-v3.0', rerankModel: 'rerank-multilingual-v3.0' },
    { id: 'jina', label: 'Jina AI', baseUrl: 'https://api.jina.ai/v1', embedModel: 'jina-embeddings-v3', rerankModel: 'jina-reranker-v2-base-multilingual' },
    { id: 'ollama', label: 'Ollama 本地', baseUrl: 'http://127.0.0.1:11434/v1', embedModel: 'nomic-embed-text', rerankModel: '' },
    { id: 'lmstudio', label: 'LM Studio 本地', baseUrl: 'http://127.0.0.1:1234/v1', embedModel: '', rerankModel: '' },
    { id: 'llamacpp', label: 'llama.cpp 本地', baseUrl: 'http://127.0.0.1:9931', embedModel: '', rerankModel: '' },
  ];

function LayersView(props) {
    const {
      actOnUserLayer,
      cappedNote,
      conversationName,
      conversationRows,
      contextClearArmed,
      contextPruneArmed,
      counts,
      data,
      deleteArmed,
      editKnowledgeDoc,
      exportFormat,
      exportOpen,
      exportSelected,
      exportTypes,
      forgetKnowledgeDoc,
      keyOf,
      knowledge,
      knowledgeBusy,
      knowledgeCategories,
      knowledgeCategory,
      knowledgeConflictOpen,
      knowledgeConflicts,
      knowledgeDraft,
      knowledgeEditingId,
      knowledgeRows,
      knowledgeSelectionKey,
      knowledgeSort,
      knowledgeSource,
      knowledgeSources,
      knowledgeStatus,
      listLimit,
      memoryAction,
      memoryName,
      memoryText,
      moreRow,
      panelSession,
      pendingBusy,
      query,
      resolvePendingUpdate,
      relationUi,
      restoreContextRow,
      restoreSnapshotRow,
      rowOpen,
      runContextAction,
      runMemoryAction,
      runSearch,
      scope,
      selectedKnowledge,
      selectedRoot,
      setExportFormat,
      setExportOpen,
      setKnowledgeCategory,
      setKnowledgeDraft,
      setKnowledgeEditingId,
      setKnowledgeSort,
      setKnowledgeSource,
      setKnowledgeStatus,
      setMemoryAction,
      setMemoryName,
      setMemoryText,
      setNotice,
      setQuery,
      setSelectedKnowledge,
      setSnapshotCompare,
      setSqlQuery,
      showSession,
      snapshotCompare,
      snapshotHref,
      sqlQuery,
      tab,
      toggleExportType,
      toggleRow,
      toolBusy,
      unverifyKnowledgeDoc,
      userLayer,
      userLayerBusy,
      userLayerView,
      setUserLayerView,
      verifyKnowledgeDoc,
      verifySelectedKnowledge,
      verifyingId,
    } = props;
    const [userShareDraft, setUserShareDraft] = React.useState(null);
    const [pendingEdit, setPendingEdit] = React.useState({ id: '', text: '' });
    const [snapshotImportPath, setSnapshotImportPath] = React.useState('');
    const [snapshotImportBusy, setSnapshotImportBusy] = React.useState('');
    const [snapshotImportStrategy, setSnapshotImportStrategy] = React.useState('skip');
    const importSnapshotFile = async (apply) => {
      const file = snapshotImportPath.trim();
      if (file === '') {
        setNotice({ kind: 'err', text: t.importNeedPath });
        return;
      }
      setSnapshotImportBusy(apply ? 'apply' : 'preview');
      setNotice(null);
      try {
        const payload = await callApi('/memory/import', {
          method: 'POST',
          body: {
            root: selectedRoot,
            scope: scope?.kind === 'all' ? 'all' : scope?.kind === 'shared' ? 'shared' : 'session',
            session: panelSession,
            path: file,
            strategy: snapshotImportStrategy,
            apply,
          },
        });
        const summary = payload?.result ?? payload;
        setNotice({
          kind: 'ok',
          text: apply
            ? t.importDone
            : `${t.importPreviewDone}${summary?.would_import ? `：${JSON.stringify(summary.would_import)}` : ''}`,
        });
      } catch (importError) {
        setNotice({ kind: 'err', text: `${t.importFailed}: ${String(importError?.message ?? importError)}` });
      } finally {
        setSnapshotImportBusy('');
      }
    };
    let content = null;
    if (tab === 'staging') {
      const rows = data?.staging ?? [];
      content = rows.length === 0
        ? h(Empty, { text: t.emptyStaging })
        : h('div', null,
          cappedNote(rows.length, counts.staging),
          h('div', { style: styles.list },
          ...rows.slice(0, listLimit).map((row) => {
            const key = keyOf(row.session_key, row.dedup_id);
            return h(EntryRow, {
              key,
              rowKey: key,
              open: rowOpen(key),
              onToggle: toggleRow,
              row,
              showSession,
            });
          }),
          rows.length > listLimit ? moreRow('more-staging', rows.length) : null));
    } else if (tab === 'archive') {
      const groups = data?.archive ?? [];
      content = groups.length === 0
        ? h(Empty, { text: t.emptyArchive })
        : h('div', { style: styles.list }, groups.map((group) => {
          const groupKey = `cat:${group.category}`;
          const groupOpen = rowOpen(groupKey);
          const entries = group.entries ?? [];
          return h('section', { key: group.category, style: styles.card },
            h('button', {
              type: 'button',
              style: styles.groupHead,
              'aria-expanded': groupOpen,
              onClick: () => toggleRow(groupKey),
            },
              h('span', { style: styles.logChevron, 'aria-hidden': true }, groupOpen ? '▾' : '▸'),
              h('h3', { style: { ...styles.cardTitle, margin: 0 } }, group.category),
              h('span', { style: styles.tabCount }, String(group.count ?? entries.length))),
            groupOpen
              ? h('div', { style: { ...styles.list, marginTop: '8px' } },
                ...(entries.length === 0
                  ? [h(Empty, { key: 'empty', text: t.emptyArchive })]
                  : entries.slice(0, listLimit).map((row) => {
                    const key = keyOf(row.session_key, row.dedup_id);
                    return h(EntryRow, {
                      key,
                      rowKey: key,
                      open: rowOpen(key),
                      onToggle: toggleRow,
                      row: { ...row, category: group.category },
                      showSession,
                    });
                  })),
                entries.length > listLimit ? moreRow(`more-${group.category}`, entries.length) : null)
              : null);
        }));
    } else if (tab === 'snapshots') {
      const rows = data?.snapshots ?? [];
      const comparePanel = h('div', { style: { ...styles.card, marginBottom: '8px' } },
        h('div', { style: styles.actions },
          h('select', {
            style: styles.input,
            value: snapshotCompare.left,
            onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, left: event.target.value, result: null })),
          },
          h('option', { value: '' }, t.diagCompareLeft),
          rows.map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('select', {
            style: styles.input,
            value: snapshotCompare.right,
            onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, right: event.target.value, result: null })),
          },
          h('option', { value: '' }, t.diagCompareRight),
          rows.map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: snapshotCompare.left === '' || snapshotCompare.right === '',
            onClick: async () => {
              try {
                const leftRow = rows.find((item) => item.snapshot_id === snapshotCompare.left);
                const compareScope = scope?.kind === 'all'
                  ? 'all'
                  : leftRow?.session_scope === 'shared' ? 'shared' : 'session';
                const result = await callApi('/snapshot/compare', {
                  method: 'POST',
                  body: {
                    root: selectedRoot,
                    scope: compareScope,
                    session: compareScope === 'session'
                      ? (leftRow?.session_id || leftRow?.session_key || panelSession)
                      : undefined,
                    left: snapshotCompare.left,
                    right: snapshotCompare.right,
                  },
                });
                setSnapshotCompare((prev) => ({ ...prev, result, error: '' }));
              } catch (compareError) {
                setSnapshotCompare((prev) => ({
                  ...prev,
                  result: null,
                  error: String(compareError?.message ?? compareError),
                }));
              }
            },
          }, t.diagCompareRun)),
        snapshotCompare.error ? h('p', { style: { color: colors.error } }, snapshotCompare.error) : null,
        snapshotCompare.result
          ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' } },
            h('pre', { style: { ...styles.pre, maxHeight: '220px' } }, JSON.stringify(snapshotCompare.result.left?.state ?? {}, null, 2)),
            h('pre', { style: { ...styles.pre, maxHeight: '220px' } }, JSON.stringify(snapshotCompare.result.right?.state ?? {}, null, 2)))
          : null);
      content = h('div', null,
        rows.length > 1 ? comparePanel : null,
        cappedNote(rows.length, counts.snapshots),
        rows.length === 0
          ? h(Empty, { text: t.emptySnapshots })
          : h('div', { style: styles.list },
            ...rows.slice(0, listLimit).map((row) => {
              const key = keyOf(row.session_key, row.snapshot_id);
              return h(LogRow, {
                key,
                rowKey: key,
                open: rowOpen(key),
                onToggle: toggleRow,
                actions: h('span', { style: { display: 'flex', gap: '4px' } },
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: { ...styles.primary, padding: '2px 8px', fontSize: '11.5px' },
                    disabled: toolBusy === `snapshot:${row.snapshot_id}`,
                    onClick: (event) => {
                      event.stopPropagation();
                      void restoreSnapshotRow(row);
                    },
                  }, toolBusy === `snapshot:${row.snapshot_id}` ? '…' : t.snapshotRestore),
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
                    onClick: (event) => {
                      event.stopPropagation();
                      setSnapshotCompare((prev) => ({ ...prev, left: prev.left || row.snapshot_id, right: prev.right || '', result: null }));
                    },
                  }, t.diagCompare)),
                head: [
                  h('span', { key: 'id', style: { fontWeight: 600 } }, row.snapshot_id),
                  row.label ? h('span', { key: 'label', style: badgeStyle('pending') }, row.label) : null,
                  showSession && row.session_label
                    ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
                    : null,
                  h('span', { key: 'size', style: styles.meta }, `${t.size}: ${formatBytes(row.state_size)}`),
                  h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.timestamp)),
                ],
                preview: row.state_text,
                children: [
                  h('pre', { key: 'state', style: styles.pre }, row.state_text),
                  h('div', { key: 'files', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (event) => {
                        event.stopPropagation();
                        void callApi('/reveal', {
                          method: 'POST',
                          body: { root: selectedRoot, scope: 'session', session: row.session_key || panelSession, kind: 'snapshot', id: row.snapshot_id },
                        }).catch((openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
                      },
                    }, t.diagOpenFile),
                    h('a', {
                      href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                        root: selectedRoot, scope: 'session', session: row.session_key || panelSession,
                        identity: currentPanelSessionId(),
                        kind: 'snapshot', id: row.snapshot_id,
                      }).toString()}`,
                      target: '_blank',
                      rel: 'noreferrer',
                      className: 'aim-btn',
                      style: { ...styles.button, textDecoration: 'none' },
                      onClick: (event) => event.stopPropagation(),
                    }, t.diagDownload)),
                  h('div', { key: 'actions', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h('button', {
                      key: 'restore',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: toolBusy === `snapshot:${row.snapshot_id}`,
                      onClick: (event) => {
                        event.stopPropagation();
                        void restoreSnapshotRow(row);
                      },
                    }, toolBusy === `snapshot:${row.snapshot_id}` ? '…' : t.snapshotRestore),
                    h('button', {
                      key: 'compare-set',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (event) => {
                        event.stopPropagation();
                        setSnapshotCompare((prev) => ({ ...prev, left: row.snapshot_id, right: prev.right || '', result: null }));
                      },
                    }, t.diagCompare)),
                ],
              });
            }),
            rows.length > listLimit ? moreRow('more-snapshots', rows.length) : null));
    } else if (tab === 'knowledge') {
      const pending = Number(data?.knowledgePending ?? 0);
      content = h('div', { style: styles.list },
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            style: { ...styles.input, maxWidth: '320px' },
            placeholder: t.searchPlaceholder,
            value: query,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void runSearch(query);
            },
          }),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.primary,
            disabled: toolBusy === 'search',
            onClick: () => runSearch(query),
          }, toolBusy === 'search' ? t.searching : t.searchRun),
          query !== '' ? h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => setQuery('') }, t.clearSearch) : null,
          h('button', {
            type: 'button',
            className: 'aim-btn aim-export-toggle',
            style: styles.button,
            onClick: () => setExportOpen((current) => !current),
          }, exportOpen ? t.exportClose : t.exportButton),
          h('a', {
            href: data?.capabilityExport === true ? snapshotHref() : '#',
            title: t.exportSnapshotHint,
            className: 'aim-btn',
            style: { ...styles.button, textDecoration: 'none' },
            onClick: (event) => {
              if (data?.capabilityExport !== true) {
                event.preventDefault();
                setNotice({ kind: 'err', text: t.exportDisabled });
              }
            },
          }, t.exportSnapshot)),
        h('input', {
          style: { ...styles.input, maxWidth: '260px' },
          placeholder: t.importSnapshotPlaceholder,
          title: t.importSnapshotHint,
          value: snapshotImportPath,
          onChange: (event) => setSnapshotImportPath(event.target.value),
        }),
        h('select', {
          style: { ...styles.input, width: 'auto' },
          value: snapshotImportStrategy,
          onChange: (event) => setSnapshotImportStrategy(event.target.value === 'overwrite' ? 'overwrite' : 'skip'),
        },
        h('option', { value: 'skip' }, t.importStrategySkip),
        h('option', { value: 'overwrite' }, t.importStrategyOverwrite)),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: snapshotImportBusy !== '' || data?.capabilityForget !== true,
          onClick: () => void importSnapshotFile(false),
        }, snapshotImportBusy === 'preview' ? '…' : t.importPreview),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: { ...styles.button, color: colors.error },
          disabled: snapshotImportBusy !== '' || data?.capabilityForget !== true || snapshotImportPath.trim() === '',
          onClick: () => void importSnapshotFile(true),
        }, snapshotImportBusy === 'apply' ? '…' : t.importApply),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '150px' }, value: knowledgeCategory,
            onChange: (event) => setKnowledgeCategory(event.target.value),
          },
          h('option', { value: 'all' }, `${t.filterCategory}: ${t.all}`),
          knowledgeCategories.map((category) => h('option', { key: category, value: category }, category))),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '130px' }, value: knowledgeSource,
            onChange: (event) => setKnowledgeSource(event.target.value),
          },
          h('option', { value: 'all' }, `${t.filterSource}: ${t.all}`),
          knowledgeSources.map((source) => h('option', { key: source, value: source }, source))),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '130px' }, value: knowledgeStatus,
            onChange: (event) => setKnowledgeStatus(event.target.value),
          },
          h('option', { value: 'all' }, `${t.filterStatus}: ${t.all}`),
          h('option', { value: 'unverified' }, t.unverified),
          h('option', { value: 'verified' }, t.verified)),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '140px' }, value: knowledgeSort,
            onChange: (event) => setKnowledgeSort(event.target.value),
          },
          h('option', { value: 'updated' }, t.sortUpdated),
          h('option', { value: 'confidence' }, t.sortConfidence),
          h('option', { value: 'hits' }, t.sortHits),
          h('option', { value: 'weight' }, t.sortWeight)),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: knowledge.length === 0,
            onClick: () => setSelectedKnowledge((prev) => {
              const next = new Set(prev);
              const allSelected = knowledge.every((doc) => next.has(knowledgeSelectionKey(doc)));
              for (const doc of knowledge) {
                const key = knowledgeSelectionKey(doc);
                if (allSelected) next.delete(key); else next.add(key);
              }
              return next;
            }),
          }, t.selectAll),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: knowledgeBusy !== '' || selectedKnowledge.size === 0,
            onClick: verifySelectedKnowledge,
          }, knowledgeBusy === 'verify' ? '…' : `${t.batchVerify} (${selectedKnowledge.size})`),
          h('span', { style: { ...styles.meta, marginLeft: 'auto' } },
            `${t.loadedOf}: ${knowledge.length}/${data?.knowledgeTotal ?? knowledgeRows.length}`
              + (data?.knowledgeLimited
                ? `｜${t.cappedNotice.replace('{n}', String(data?.knowledgeLimit ?? 200))}`
                : ''))),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            style: { ...styles.input, maxWidth: '520px' },
            placeholder: t.sqlPlaceholder,
            value: sqlQuery,
            onChange: (event) => setSqlQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') void runSearch(sqlQuery, 'sql');
            },
          }),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: toolBusy === 'search',
            onClick: () => runSearch(sqlQuery || query, 'sql'),
          }, t.sqlRun)),
        h('div', {
          style: {
            padding: '8px 10px', border: '1px solid rgba(127,127,127,0.28)',
            borderRadius: '8px', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center',
          },
        },
        h('span', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.quickActions),
        h('select', {
          style: { ...styles.input, maxWidth: '150px' },
          value: memoryAction,
          onChange: (event) => setMemoryAction(event.target.value),
        },
        h('option', { value: 'stage' }, t.actionStage),
        h('option', { value: 'remember' }, t.actionRemember),
        h('option', { value: 'promote' }, t.actionPromote),
        h('option', { value: 'snapshot' }, t.actionSnapshot),
        h('option', { value: 'archive' }, t.actionArchive),
        h('option', { value: 'incident' }, t.actionIncident)),
        ['stage', 'remember', 'incident'].includes(memoryAction)
          ? h('textarea', {
            style: { ...styles.input, minWidth: '260px', minHeight: '34px', flex: '1 1 320px' },
            placeholder: t.memoryTextPlaceholder,
            value: memoryText,
            onChange: (event) => setMemoryText(event.target.value),
          })
          : null,
        ['snapshot', 'incident'].includes(memoryAction)
          ? h('input', {
            style: { ...styles.input, maxWidth: '220px' },
            placeholder: t.memoryNamePlaceholder,
            value: memoryName,
            onChange: (event) => setMemoryName(event.target.value),
          })
          : null,
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: toolBusy === `memory:${memoryAction}`,
          onClick: runMemoryAction,
        }, toolBusy === `memory:${memoryAction}` ? '…' : t.quickActions)),
        exportOpen
          ? h('div', {
            className: 'aim-export-panel',
            style: {
              display: 'flex', gap: '14px', flexWrap: 'wrap', alignItems: 'center',
              padding: '8px 10px', border: '1px solid rgba(127, 127, 127, 0.28)', borderRadius: '8px',
            },
          },
          h('label', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12.5px' } },
            h('input', {
              type: 'checkbox',
              checked: exportTypes.includes('knowledge'),
              onChange: () => toggleExportType('knowledge'),
            }), t.exportKnowledge),
          h('label', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12.5px' } },
            h('input', {
              type: 'checkbox',
              checked: exportTypes.includes('sql'),
              onChange: () => toggleExportType('sql'),
            }), t.exportSql),
          h('label', { style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12.5px' } },
            h('input', {
              type: 'checkbox',
              checked: exportTypes.includes('rag'),
              onChange: () => toggleExportType('rag'),
            }), t.exportRag),
          exportTypes.includes('knowledge')
            ? h('label', { style: { display: 'inline-flex', gap: '6px', alignItems: 'center', fontSize: '12.5px' } },
              t.exportFormat,
              h('select', {
                style: { ...styles.input, width: 'auto', padding: '2px 6px' },
                value: exportFormat,
                onChange: (event) => setExportFormat(event.target.value),
              },
              h('option', { value: 'json' }, 'JSON'),
              h('option', { value: 'markdown' }, 'Markdown')))
            : null,
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: exportTypes.length === 0,
            onClick: exportSelected,
          }, `${t.exportRun}（${exportTypes.length}）`))
          : null,
        h('p', { style: styles.hint }, t.exportHint),
        h('p', { style: styles.hint },
          pending > 0 ? `${t.knowledgePending}: ${pending}` : t.knowledgeHint),
        (data?.knowledgePendingUpdates ?? []).length > 0
          ? h('div', {
            style: {
              padding: '8px 10px', border: '1px solid #f59e0b', borderRadius: '8px',
              background: '#fffbeb', color: '#92400e', fontSize: '12.5px',
            },
          },
          h('div', { style: { fontWeight: 600 } },
            `⚠ ${t.pendingUpdates}：${data.knowledgePendingUpdates.length}`),
          h('div', { style: { margin: '4px 0' } }, t.pendingUpdatesHint),
          ...data.knowledgePendingUpdates.slice(0, 5).map((row) => h('div', {
            key: row.pending_id,
            style: { margin: '6px 0', paddingTop: '6px', borderTop: '1px dashed rgba(146,64,14,0.35)' },
          },
          h('div', { style: { fontWeight: 600 } },
            row.kind === 'candidate'
              ? t.pendingCandidate
              : `${t.pendingUpdateTarget}: ${row.update_of}`),
          row.kind === 'candidate' && row.tags?.length > 0
            ? h('div', { style: styles.meta }, row.tags.join(' · '))
            : null,
          pendingEdit.id === row.pending_id
            ? h('textarea', {
              style: { ...styles.input, width: '100%', minHeight: '64px', marginTop: '4px' },
              value: pendingEdit.text,
              onChange: (event) => setPendingEdit({ id: row.pending_id, text: event.target.value }),
            })
            : h('div', { style: { whiteSpace: 'pre-wrap' } }, clipPreview(row.text, 220)),
          h('div', { style: { opacity: 0.85, marginTop: '2px' } },
            `${row.reason || ''}${row.seen_count ? `｜见过 ${row.seen_count} 次` : ''}`
              + (row.first_seen_at ? `｜首次 ${formatTime(row.first_seen_at)}` : '')),
          (row.conflicts ?? []).length > 0
            ? h('div', { style: { marginTop: '3px', opacity: 0.9 } },
              `⚠ 冲突：${(row.conflicts ?? []).map((item) => item.text ?? item).join(' / ')}`)
            : null,
          row.origin_label ? h('div', { style: { opacity: 0.8 } }, `对话：${row.origin_label}`) : null,
          h('div', { style: { display: 'flex', gap: '6px', marginTop: '5px', flexWrap: 'wrap' } },
            row.kind === 'candidate'
              ? (pendingEdit.id === row.pending_id
                ? h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.primary,
                  disabled: pendingBusy === row.pending_id || pendingEdit.text.trim() === '',
                  onClick: (event) => {
                    event.stopPropagation();
                    resolvePendingUpdate(row, 'accept', pendingEdit.text);
                  },
                }, pendingBusy === row.pending_id ? '…' : t.pendingEditSave)
                : h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.button,
                  disabled: pendingBusy === row.pending_id,
                  onClick: (event) => {
                    event.stopPropagation();
                    setPendingEdit({ id: row.pending_id, text: row.text });
                  },
                }, t.pendingEdit))
              : null,
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.primary,
              disabled: pendingBusy === row.pending_id,
              onClick: (event) => {
                event.stopPropagation();
                if (pendingEdit.id === row.pending_id) {
                  resolvePendingUpdate(row, 'accept', pendingEdit.text);
                } else {
                  resolvePendingUpdate(row, 'accept');
                }
              },
            }, pendingBusy === row.pending_id ? '…' : t.pendingAccept),
            pendingEdit.id === row.pending_id
              ? h('button', {
                type: 'button',
                className: 'aim-btn',
                style: styles.button,
                disabled: pendingBusy === row.pending_id,
                onClick: (event) => {
                  event.stopPropagation();
                  setPendingEdit({ id: '', text: '' });
                },
              }, t.pendingCancel)
              : null,
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.button,
              disabled: pendingBusy === row.pending_id,
              onClick: (event) => {
                event.stopPropagation();
                resolvePendingUpdate(row, 'reject');
              },
            }, t.pendingReject)))))
          : null,
        knowledgeConflicts.length > 0
          ? h('div', {
            style: {
              padding: '8px 10px', border: '1px solid #f59e0b', borderRadius: '8px',
              background: '#fffbeb', color: '#92400e', fontSize: '12.5px',
            },
          },
          h('div', { style: { fontWeight: 600 } },
            `⚠ ${t.conflictsTitle}：${knowledgeConflictOpen} ${t.conflictsOpen}`),
          h('div', { style: { margin: '4px 0' } }, t.conflictsHint),
          ...knowledgeConflicts.slice(0, 5).map((row) => h('div', {
            key: row.conflict_id,
            style: { margin: '6px 0', paddingTop: '6px', borderTop: '1px dashed rgba(146,64,14,0.35)' },
          },
          h('div', { style: { fontWeight: 600 } },
            `${row.resolved ? t.conflictsResolved : t.conflictsOpen}｜${formatTime(row.at)}`
              + (row.category ? `｜${row.category}` : '')),
          h('div', { style: { whiteSpace: 'pre-wrap' } },
            `${t.conflictsIncoming}: ${clipPreview(row.text, 220)}`),
          (row.conflicts ?? []).length > 0
            ? h('div', { style: { marginTop: '3px', opacity: 0.9 } },
              `${t.conflictsTarget}: ${(row.conflicts ?? []).map((item) => clipPreview(item.text ?? '', 120)).join(' / ')}`)
            : null,
          row.origin_label ? h('div', { style: { opacity: 0.8 } }, `对话：${row.origin_label}`) : null,
          )))
          : null,
        h('section', { style: styles.card },
          h('h3', { style: styles.cardTitle }, t.relationsTitle),
          h('p', { style: styles.hint }, t.relationsHint),
          h('div', { style: styles.actions },
            h('select', {
              style: styles.input,
              value: relationUi.method,
              title: t.relationsMethodHint,
              onChange: (event) => relationUi.setMethod(event.target.value),
            },
            h('option', { value: 'lexical' }, t.relationsMethodLexical),
            h('option', { value: 'embedding' }, t.relationsMethodEmbedding),
            h('option', { value: 'llm' }, t.relationsMethodLlm)),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: relationUi.busy === 'discover',
              onClick: relationUi.discover,
            }, relationUi.busy === 'discover' ? t.relationsDiscovering : t.relationsDiscover)),
          relationUi.candidates.length > 0
            ? h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.relationsCandidates),
              ...relationUi.candidates.slice(0, 10).map((candidate) => h('div', {
                key: `${candidate.from}:${candidate.to}:${candidate.type}`,
                style: { padding: '5px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('div', { style: { fontSize: '12.5px' } },
                `${candidate.from_label || candidate.from} → [${candidate.type}] → ${candidate.to_label || candidate.to}`),
              h('div', { style: styles.meta },
                `权重 ${Number(candidate.weight).toFixed(2)}`
                  + (Array.isArray(candidate.evidence) && candidate.evidence.length > 0
                    ? `｜${candidate.evidence.join('；')}` : '')),
              h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
                h('button', {
                  type: 'button', className: 'aim-btn', style: styles.primary,
                  disabled: relationUi.busy === 'accept',
                  onClick: () => void relationUi.acceptCandidate(candidate),
                }, t.relationAdd),
                h('button', {
                  type: 'button', className: 'aim-btn', style: styles.button,
                  onClick: () => relationUi.ignoreCandidate(candidate),
                }, t.relationIgnore)))))
            : null,
          h('div', { style: { ...styles.actions, marginTop: '8px' } },
            h('input', {
              style: { ...styles.input, minWidth: '180px' },
              placeholder: t.relationFrom,
              value: relationUi.from,
              onChange: (event) => relationUi.setFrom(event.target.value),
            }),
            h('input', {
              style: { ...styles.input, minWidth: '180px' },
              placeholder: t.relationTo,
              value: relationUi.to,
              onChange: (event) => relationUi.setTo(event.target.value),
            }),
            h('select', {
              style: { ...styles.input, width: 'auto' },
              value: relationUi.type,
              onChange: (event) => relationUi.setType(event.target.value),
            }, ...['related_to', 'part_of', 'depends_on', 'causes', 'contradicts', 'supersedes', 'example_of', 'sibling_of']
              .map((type) => h('option', { key: type, value: type }, type))),
            h('input', {
              style: { ...styles.input, width: '76px' },
              type: 'number', min: 0, max: 1, step: 0.05,
              title: t.relationWeight,
              value: relationUi.weight,
              onChange: (event) => relationUi.setWeight(event.target.value),
            })),
          h('div', { style: styles.actions },
            h('input', {
              style: { ...styles.input, minWidth: '260px', flex: '1 1 260px' },
              placeholder: t.relationEvidence,
              value: relationUi.evidence,
              onChange: (event) => relationUi.setEvidence(event.target.value),
            }),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.primary,
              disabled: relationUi.busy === 'add',
              onClick: relationUi.add,
            }, t.relationAdd)),
          relationUi.relations.length === 0
            ? h('p', { style: styles.hint }, t.relationsEmpty)
            : h('div', { style: styles.list },
              ...relationUi.relations.slice(0, 12).map((row) => {
                const relationId = row.relation_id || row.id;
                const rowKey = `${row.session_scope ?? ''}:${row.session_key ?? ''}:${relationId}`;
                return h('div', { key: rowKey, style: { padding: '6px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' } },
                  h('div', { style: { fontSize: '12.5px' } },
                    `${row.from_label || row.from} → [${row.type}] → ${row.to_label || row.to}`),
                  h('div', { style: styles.meta },
                    `权重 ${Number(row.weight).toFixed(2)}｜${row.verified === true ? t.relationVerified : t.relationUnverified}`
                      + (row.source ? `｜${row.source}` : '')
                      + (Array.isArray(row.evidence) && row.evidence.length > 0 ? `｜${row.evidence.join('；')}` : '')),
                  h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
                    h('button', {
                      type: 'button', className: 'aim-btn', style: styles.button,
                      disabled: relationUi.busy === `verify:${relationId}`,
                      onClick: () => void relationUi.verify(row),
                    }, row.verified === true ? t.relationUnverify : t.relationVerify),
                    h('button', {
                      type: 'button', className: 'aim-btn', style: styles.button,
                      disabled: relationUi.busy === `forget:${relationId}`,
                      onClick: () => void relationUi.forget(row),
                    }, t.relationForget)));
              })),
          relationUi.concepts.length > 0
            ? h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.conceptsTitle),
              ...relationUi.concepts.slice(0, 20).map((concept) => h('div', {
                key: `${concept.origin_scope ?? ''}:${concept.origin_key ?? ''}:${concept.id}`,
                style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('span', { style: { fontSize: '12.5px', flex: '1 1 auto' } },
                `${concept.name}${Array.isArray(concept.aliases) && concept.aliases.length > 0 ? `（${concept.aliases.join('/')}）` : ''}`
                  + (concept.description ? `｜${concept.description}` : '')),
              h('button', {
                type: 'button', className: 'aim-btn', style: styles.button,
                disabled: relationUi.busy === `concept:${concept.id}`,
                onClick: () => void relationUi.forgetConcept(concept),
              }, relationUi.busy === `concept:${concept.id}` ? '…' : t.conceptForget))))
            : h('p', { style: styles.hint }, t.conceptsEmpty),
          h('div', { style: { ...styles.actions, marginTop: '8px' } },
            h('input', {
              style: { ...styles.input, minWidth: '240px', flex: '1 1 240px' },
              placeholder: t.relatedPlaceholder,
              value: relationUi.relatedInput,
              onChange: (event) => relationUi.setRelatedInput(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') void relationUi.runRelated();
              },
            }),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: relationUi.busy === 'related' || relationUi.relatedInput.trim() === '',
              onClick: relationUi.runRelated,
            }, relationUi.busy === 'related' ? t.relatedSearching : t.relatedRun)),
          relationUi.related.length === 0
            ? (relationUi.relatedInput.trim() === '' ? null : h('p', { style: styles.hint }, t.relatedEmpty))
            : h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.relatedResults),
              ...relationUi.related.slice(0, 10).map((row) => h('div', {
                key: `${row.origin_scope ?? ''}:${row.origin_key ?? ''}:${row.doc_id}`,
                style: { padding: '5px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('div', { style: { fontSize: '12.5px' } },
                `[${row.category}] ${row.doc_id}（${row.origin_label || ''}｜score=${Number(row.score).toFixed(2)}`
                  + `${row.verified === true ? `｜${t.relationVerified}` : ''}${row.auto === true ? '｜auto' : ''}）`),
              h('div', { style: { fontSize: '12.5px', whiteSpace: 'pre-wrap' } }, String(row.text ?? '')),
              Array.isArray(row.evidence) && row.evidence.length > 0
                ? h('div', { style: styles.meta }, row.evidence.join('；'))
                : null)))),
        knowledge.length === 0
          ? h(Empty, { text: query.trim() === '' ? t.emptyKnowledge : t.emptyKnowledgeSearch })
          : h('div', { style: styles.list },
            ...knowledge.slice(0, listLimit).map((doc) => {
              const key = keyOf(doc.session_key, doc.doc_id);
              const selectionKey = knowledgeSelectionKey(doc);
              const modelClaim = doc.provenance === 'model' && doc.verified !== true;
              return h(LogRow, {
                key,
                rowKey: key,
                open: rowOpen(key),
                onToggle: toggleRow,
                leading: h('input', {
                  type: 'checkbox',
                  checked: selectedKnowledge.has(selectionKey),
                  onClick: (event) => event.stopPropagation(),
                  onChange: (event) => setSelectedKnowledge((prev) => {
                    const next = new Set(prev);
                    if (event.target.checked) next.add(selectionKey); else next.delete(selectionKey);
                    return next;
                  }),
                }),
                head: [
                  h('span', { key: 'id', style: { fontWeight: 600 } }, doc.doc_id),
                  h('span', { key: 'cat', style: badgeStyle('pending') }, doc.category),
                  h('span', {
                    key: 'prov',
                    style: badgeStyle(doc.provenance === 'user' ? 'pass' : (doc.verified === true ? 'pending' : 'fail')),
                  }, provenanceLabel(doc, t)),
                  doc.source === 'mcp'
                    ? h('span', { key: 'mcp', style: { ...badgeStyle('pending'), background: '#eef2ff', color: '#4338ca' } }, 'MCP')
                    : null,
                  (doc.changes_count ?? 0) > 0
                    ? h('span', {
                      key: 'updated',
                      style: { ...badgeStyle('pending'), background: '#eff6ff', color: '#1d4ed8', borderColor: '#93c5fd' },
                    }, `⤴ ${t.updated} ×${doc.changes_count}`)
                    : null,
                  modelClaim
                    ? h('span', {
                      key: 'claim',
                      style: { ...badgeStyle('pending'), background: '#fef3c7', color: '#92400e', borderColor: '#f59e0b' },
                    }, `⚠ ${t.modelClaim}`)
                    : null,
                  doc.source ? h('span', { key: 'src', style: badgeStyle('pending') }, doc.source) : null,
                  h('span', { key: 'hits', style: styles.meta }, `${t.diagHits}: ${doc.hits ?? 0}`),
                  h('span', { key: 'weight', style: styles.meta }, `${t.diagWeight}: ${Number(doc.weight ?? 0).toFixed(2)}`),
                  h('span', { key: 'confidence', style: styles.meta },
                    `${t.confidence}: ${Number(doc.confidence ?? 0.8).toFixed(2)}`),
                  Number(doc.revision ?? 1) > 1
                    ? h('span', { key: 'revision', style: badgeStyle('pending') }, `r${doc.revision}`)
                    : null,
                  (doc.tags ?? []).map((tag) => h('span', { key: `tag-${tag}`, style: styles.meta }, `#${tag}`)),
                  showSession && doc.session_label
                    ? h('span', { key: 'session', style: badgeStyle('pending') }, doc.session_label)
                    : null,
                  h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } },
                    `${t.evidence}: ${doc.evidence_count ?? 0}｜${formatTime(doc.updated_at || doc.created_at)}`),
                ],
                preview: doc.text,
                children: [
                  modelClaim
                    ? h('p', { key: 'claim-hint', style: { ...styles.hint, color: '#92400e' } },
                      `⚠ ${t.modelClaimHint}`)
                    : null,
                  knowledgeEditingId === doc.doc_id
                    ? h('div', {
                      key: 'edit',
                      style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' },
                    },
                    h('input', {
                      style: { ...styles.input, flex: '1 1 320px' },
                      value: knowledgeDraft,
                      onChange: (event) => setKnowledgeDraft(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: verifyingId === doc.doc_id || knowledgeDraft.trim() === '',
                      onClick: (event) => {
                        event.stopPropagation();
                        void editKnowledgeDoc(doc);
                      },
                    }, verifyingId === doc.doc_id ? t.saving : t.knowledgeSaveAndVerify),
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (event) => {
                        event.stopPropagation();
                        setKnowledgeEditingId('');
                        setKnowledgeDraft('');
                      },
                    }, t.knowledgeCancel))
                    : null,
                  modelClaim && knowledgeEditingId !== doc.doc_id
                    ? h('button', {
                      key: 'edit-btn',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (event) => {
                        event.stopPropagation();
                        setKnowledgeEditingId(doc.doc_id);
                        setKnowledgeDraft(doc.text);
                      },
                    }, t.knowledgeEdit)
                    : null,
                  modelClaim
                    ? h('button', {
                      key: 'verify',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (event) => {
                        event.stopPropagation();
                        verifyKnowledgeDoc(doc);
                      },
                    }, verifyingId === doc.doc_id ? t.verifying : t.verifyClaim)
                    : null,
                  doc.verified === true && doc.source === 'user-confirmed'
                    ? h('button', {
                      key: 'unverify',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (event) => {
                        event.stopPropagation();
                        void unverifyKnowledgeDoc(doc);
                      },
                    }, t.verifyUndo)
                    : null,
                  h('button', {
                    key: 'open-file',
                    type: 'button',
                    className: 'aim-btn',
                    style: styles.button,
                    onClick: (event) => {
                      event.stopPropagation();
                      void callApi('/reveal', {
                        method: 'POST',
                        body: {
                          root: selectedRoot,
                          scope: doc.session_scope === 'shared' ? 'shared' : 'session',
                          session: doc.session_key || panelSession,
                          kind: 'knowledge',
                          id: doc.doc_id,
                        },
                      }).catch((openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
                    },
                  }, t.diagOpenFile),
                  h('a', {
                    href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                      root: selectedRoot,
                      scope: doc.session_scope === 'shared' ? 'shared' : 'session',
                      session: doc.session_key || panelSession || '',
                      identity: currentPanelSessionId(),
                      kind: 'knowledge',
                      id: doc.doc_id,
                    }).toString()}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'aim-btn',
                    style: { ...styles.button, textDecoration: 'none' },
                    onClick: (event) => event.stopPropagation(),
                  }, t.diagDownload),
                  h('button', {
                    key: 'delete',
                    type: 'button',
                    className: 'aim-btn',
                    style: {
                      ...styles.button,
                      color: deleteArmed === doc.doc_id ? colors.error : undefined,
                    },
                    onClick: (event) => {
                      event.stopPropagation();
                      void forgetKnowledgeDoc(doc);
                    },
                  }, deleteArmed === doc.doc_id ? t.confirmDelete : t.delete),
                  h('p', { key: 'text', style: styles.content }, doc.text),
                  h('div', {
                    key: 'why',
                    style: { marginTop: '4px', padding: '8px 10px', borderRadius: '6px', background: 'rgba(127,127,127,0.07)' },
                  },
                  h('div', { style: { fontWeight: 600, marginBottom: '3px' } }, t.whyRemembered),
                  h('p', { style: styles.hint },
                    `${t.whyProvenance}: ${provenanceLabel(doc, t)}`
                      + (doc.session_label ? `｜${t.source}: ${doc.session_label}` : '')),
                  h('p', { style: styles.hint }, `${t.whyEvidence}: ${doc.evidence_count ?? 0}`),
                  (doc.evidence ?? []).length > 0
                    ? h('div', { style: styles.hint }, ...[...doc.evidence].map((item, index) => h('div', {
                      key: `evidence-${index}`,
                      style: { marginLeft: '10px' },
                    }, `- ${item.kind || 'evidence'}${item.ref ? `：${item.ref}` : ''}`)))
                    : h('p', { style: styles.hint }, t.whyNoEvidence),
                  h('p', { style: styles.hint },
                    (doc.changes_count ?? 0) > 0
                      ? `${t.whyChanges}: ${doc.last_change_kind || 'text'}`
                        + (doc.last_change_at ? ` ${formatTime(doc.last_change_at)}` : '')
                        + (doc.last_change_before || doc.last_change_after
                          ? `｜${doc.last_change_before || '—'} → ${doc.last_change_after || '—'}`
                          : (doc.previous_text ? `｜${t.previousText}: ${doc.previous_text}` : ''))
                      : t.whyNoChanges),
                  h('p', { style: styles.hint },
                    `${t.whyUsage}: ${t.whyHits} ${doc.hits ?? 0}`
                      + `｜${t.whyWeight} ${Number(doc.weight ?? 0).toFixed(2)}`
                      + `｜${t.whyLastUsed} ${formatTime(doc.last_used_at) || '—'}`)),
                  doc.url ? h('p', { key: 'url', style: styles.hint }, `${t.sourceUrl}: ${doc.url}`) : null,
                ],
              });
            }),
            knowledge.length > listLimit ? moreRow('more-knowledge', knowledge.length) : null));
    } else if (tab === 'decisions') {
      // /state keeps review rows and the automatic activity log in separate
      // arrays so the list endpoint stays bounded. The page needs both:
      // using only `decisions` made the Routine section permanently empty.
      const rows = [...(data?.decisions ?? []), ...(data?.decisionsAuto ?? [])]
        .sort((left, right) => String(right.timestamp ?? '').localeCompare(String(left.timestamp ?? '')));
      const outcomeSummary = Object.entries(data?.decisionsByOutcome ?? {})
        .map(([outcome, count]) => `${outcome}=${count}`).join('｜');
      // Routine records are observed turn activity; risk records are the
      // reviewed aim_decide decisions. They stay in one layer but are shown
      // as two sections so the original review path keeps its own place.
      const isRoutine = (row) => row.outcome === 'observed' || row.kind === 'turn-activity';
      const routineRows = rows.filter(isRoutine);
      const riskRows = rows.filter((row) => !isRoutine(row));
      const routineTotal = data?.counts?.decisionsAuto ?? routineRows.length;
      const riskTotal = data?.counts?.decisions ?? riskRows.length;
      const decisionCard = (row) => {
        const key = keyOf(row.session_key, row.decision_id);
        return h(LogRow, {
          key,
          rowKey: key,
          open: rowOpen(key),
          onToggle: toggleRow,
          head: [
            h('span', { key: 'outcome', style: badgeStyle(row.outcome) }, row.outcome),
            h('span', { key: 'review', style: badgeStyle(row.reviewed ? 'pending' : 'approved') },
              row.reviewed
                ? t.decisionReviewed
                : (row.outcome === 'observed' ? t.decisionObserved : t.decisionAuto)),
            h('span', { key: 'approved', style: badgeStyle(row.approved ? 'approved' : 'rejected') },
              row.approved ? t.decisionApproved : t.decisionRejected),
            h('span', { key: 'risk', style: badgeStyle(row.risk_level) }, `${t.risk}: ${row.risk_level}`),
            showSession && row.session_label
              ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
              : null,
            h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.timestamp)),
          ],
          preview: row.decision,
          children: [
            h('p', { key: 'decision', style: styles.content }, row.decision),
            row.reason ? h('p', { key: 'reason', style: styles.hint }, `${t.reason}: ${row.reason}`) : null,
            row.thesis || row.antithesis
              ? h('div', { key: 'thesis', style: styles.meta },
                row.thesis ? h('span', null, `${t.thesis}: ${row.thesis}`) : null,
                row.antithesis ? h('span', null, `${t.antithesis}: ${row.antithesis}`) : null)
              : null,
            row.irreversible !== null && row.irreversible !== undefined
              ? h('p', { key: 'gate', style: styles.hint },
                `${t.decisionGate}: ${row.irreversible ? t.decisionIrreversible : t.decisionReversible}`
                  + (row.recoverable_via ? `｜${t.decisionRecoverable}: ${row.recoverable_via}` : ''))
              : null,
          ],
        });
      };
      const decisionSection = (label, total, list, emptyText, moreKey) => h('div', { key: `section-${moreKey}` },
        h('p', { style: { ...styles.hint, margin: '0 0 4px', fontWeight: 600 } }, `${label}（${total}）`),
        list.length === 0
          ? h('p', { style: { ...styles.hint, margin: '0 0 8px' } }, emptyText)
          : h('div', { style: styles.list },
            ...list.slice(0, listLimit).map((row) => decisionCard(row)),
            list.length > listLimit ? moreRow(moreKey, list.length) : null));
      content = h('div', null,
        outcomeSummary !== ''
          ? h('p', { style: { ...styles.hint, margin: '0 0 8px' } }, `${t.decisionStats}: ${outcomeSummary}`)
          : null,
        decisionSection(t.decisionRoutine, routineTotal, routineRows, t.emptyRoutine, 'more-routine'),
        decisionSection(t.risk, riskTotal, riskRows, t.emptyDecisions, 'more-decisions'));
    } else if (tab === 'contexts') {
      const rows = data?.contexts ?? [];
      content = h('div', null,
        h('div', { style: { ...styles.actions, marginBottom: '8px' } },
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.primary,
            disabled: toolBusy === 'context:save',
            onClick: () => runContextAction('save'),
          }, toolBusy === 'context:save' ? '…' : t.contextSave),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: { ...styles.button, color: contextClearArmed ? colors.error : undefined },
            disabled: toolBusy === 'context:clear',
            onClick: () => runContextAction('clear'),
          }, contextClearArmed ? t.contextClearConfirm : t.contextClear),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: { ...styles.button, color: contextPruneArmed ? colors.error : undefined },
            disabled: toolBusy === 'context:prune',
            onClick: () => runContextAction('prune'),
          }, contextPruneArmed ? t.contextPruneConfirm : t.contextPrune)),
        cappedNote(rows.length, counts.contexts),
        rows.length === 0
        ? h(Empty, { text: t.emptyContexts })
        : h('div', { style: styles.list },
          ...rows.slice(0, listLimit).map((row) => {
            const key = keyOf(row.session_key, row.context_id);
            const rowScope = row.session_scope === 'shared' ? 'shared' : 'session';
            const rawCount = Number(row.raw_count ?? 0);
            const turnLabel = row.turn_count === 0 && rawCount > 0
              ? `0 轮（含 ${rawCount} 个步骤）` : `${row.turn_count} 轮`;
            const meta = `第 ${row.turn_from}-${row.turn_to} 轮｜${turnLabel}｜${row.chars} 字符`;
            return h(LogRow, {
              key,
              rowKey: key,
              open: rowOpen(key),
              onToggle: toggleRow,
              actions: h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.primary, padding: '2px 8px', fontSize: '11.5px' },
                disabled: toolBusy === `context:${row.context_id}`,
                onClick: (event) => {
                  event.stopPropagation();
                  void restoreContextRow(row);
                },
              }, toolBusy === `context:${row.context_id}` ? '…' : t.contextRestore),
              head: [
                h('span', { key: 'id', style: { fontWeight: 600 } }, row.context_id),
                h('span', { key: 'label', style: badgeStyle('pending') }, row.label),
                showSession && row.session_label
                  ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
                  : null,
                h('span', { key: 'time', style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.created_at)),
              ],
              preview: `${meta}｜${clipPreview(row.text ?? '', 80)}`,
              children: [
                h('div', { key: 'meta', style: styles.meta },
                  h('span', null, `第 ${row.turn_from}-${row.turn_to} 轮`),
                  h('span', null, turnLabel),
                  h('span', null, `${row.chars} 字符`)),
                row.model_summary
                  ? h('p', { key: 'summary', style: styles.hint }, row.model_summary)
                  : null,
                row.text ? h('pre', { key: 'text', style: styles.pre }, row.text) : null,
                h('div', { key: 'files', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: styles.button,
                    onClick: (event) => {
                      event.stopPropagation();
                      void callApi('/reveal', {
                        method: 'POST',
                        body: { root: selectedRoot, scope: rowScope, session: row.session_key || panelSession, kind: 'context', id: row.context_id },
                      }).catch((openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
                    },
                  }, t.diagOpenFile),
                  h('a', {
                    href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                      root: selectedRoot, scope: rowScope, session: row.session_key || panelSession,
                      identity: currentPanelSessionId(),
                      kind: 'context', id: row.context_id,
                    }).toString()}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'aim-btn',
                    style: { ...styles.button, textDecoration: 'none' },
                    onClick: (event) => event.stopPropagation(),
                  }, t.diagDownload),
                  h('a', {
                    href: `/ai-for-memory/api/record/download?${new URLSearchParams({
                      root: selectedRoot, scope: rowScope, session: row.session_key || panelSession,
                      identity: currentPanelSessionId(),
                      kind: 'context', id: row.context_id, format: 'markdown',
                    }).toString()}`,
                    target: '_blank',
                    rel: 'noreferrer',
                    className: 'aim-btn',
                    style: { ...styles.button, textDecoration: 'none' },
                    onClick: (event) => event.stopPropagation(),
                  }, t.contextExportMarkdown)),
              ],
            });
          }),
          rows.length > listLimit ? moreRow('more-contexts', rows.length) : null));
    } else if (tab === 'user') {
      const entries = userLayer?.entries ?? [];
      const stats = userLayer?.stats ?? data?.userProfile ?? null;
      const labels = t.userCategoryLabels ?? {};
      const viewerRows = (Array.isArray(conversationRows) ? conversationRows : [])
        .filter((row) => row.key !== panelSession && row.sessionId !== panelSession);
      const viewerLabel = (row) => (typeof conversationName === 'function'
        ? conversationName(row) : (row.label || row.name || row.title || row.key));
      const scopeOf = (row) => (row.scope === 'shared' ? 'shared' : row.scope === 'viewers' ? 'viewers' : 'session');
      content = h('div', null,
        h('p', { style: styles.hint }, t.userLayerHint),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', margin: '4px 0 8px' } },
          h('label', { style: { ...styles.label, flexDirection: 'row', alignItems: 'center', gap: '8px', margin: 0 } },
            t.userLayerDisplayRange,
            h('select', {
              style: { ...styles.input, width: 'auto', minWidth: '180px' },
              value: userLayerView === 'all' ? 'all' : 'visible',
              onChange: (event) => {
                setUserShareDraft(null);
                setUserLayerView(event.target.value === 'all' ? 'all' : 'visible');
              },
            },
            h('option', { value: 'visible' }, t.userLayerDisplayVisible),
            h('option', { value: 'all' }, t.userLayerDisplayAll)))),
        h('p', { style: styles.meta },
          `${stats?.count ?? entries.length} ${t.userLayerCount}`
          + ` · ${t.userLayerShared} ${stats?.shared?.count ?? userLayer?.counts?.shared ?? 0}`
          + ` · ${t.userLayerSession} ${stats?.session?.count ?? userLayer?.counts?.session ?? 0}`
          + ((stats?.viewers ?? userLayer?.counts?.viewers ?? 0) > 0
            ? ` · ${t.userLayerViewers} ${stats?.viewers ?? userLayer?.counts?.viewers ?? 0}` : '')
          + ((stats?.other ?? 0) > 0
            ? ` · ${t.userLayerOtherConversations ?? '其他对话'} ${stats.other}` : '')
          + ` · ${t.userLayerVerified} ${stats?.verified ?? 0}`),
        entries.length === 0
          ? h(Empty, { text: t.emptyUser })
          : h('div', { style: styles.list },
            ...entries.map((row) => {
              const scope = scopeOf(row);
              const readOnly = row.readOnly === true || row.foreign === true;
              const editingShare = userShareDraft?.id === row.id;
              const selectScope = editingShare ? 'viewers' : scope;
              const draftViewers = editingShare ? userShareDraft.viewers : (Array.isArray(row.viewers) ? row.viewers : []);
              const badgeText = row.foreign && scope === 'session'
                ? t.userLayerPrivateOther
                : scope === 'session'
                  ? t.userLayerSession
                  : scope === 'viewers' ? t.userLayerViewers : t.userLayerShared;
              const scopeOptions = [
                ['session', t.userLayerScopeSession],
                ['shared', t.userLayerScopeShared],
                ['viewers', t.userLayerScopeViewers],
              ];
              return h('div', { key: row.id, style: styles.row },
                h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                  h('span', { style: badgeStyle(scope === 'session' ? 'pass' : 'pending') }, badgeText),
                  row.foreign && scope !== 'session' ? h('span', { style: badgeStyle('low') }, t.userLayerForeign) : null,
                  h('span', { style: badgeStyle('pending') }, labels[row.category] ?? row.category),
                  row.verified
                    ? null
                    : h('span', { style: badgeStyle('low') }, t.userLayerUnverified),
                  h('span', { style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.updated_at))),
                h('div', { style: { marginTop: '3px' } }, row.text),
                row.foreign && row.ownerLabel
                  ? h('p', { style: styles.hint }, t.userLayerFromOwner.replace('{name}', row.ownerLabel))
                  : null,
                readOnly
                  ? null
                  : h('div', { style: { marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '4px' } },
                    h('label', { style: { ...styles.label, maxWidth: '360px' } },
                      t.userLayerScopeLabel,
                      h('select', {
                        style: { ...styles.input, width: 'auto', minWidth: '220px' },
                        value: selectScope,
                        disabled: userLayerBusy !== '',
                        onChange: (event) => {
                          const nextScope = event.target.value;
                          if (nextScope === 'viewers') {
                            setUserShareDraft({ id: row.id, viewers: [...(row.viewers ?? [])] });
                            return;
                          }
                          setUserShareDraft((draft) => (draft?.id === row.id ? null : draft));
                          void actOnUserLayer('visibility', row, { visibility: nextScope, viewers: [] });
                        },
                      }, ...scopeOptions.map(([value, label]) => h('option', { key: value, value }, label)))),
                    selectScope === 'viewers'
                      ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
                        h('span', { style: styles.label }, t.userLayerViewersPick),
                        viewerRows.length === 0
                          ? h('span', { style: styles.hint }, t.userLayerViewersEmpty)
                          : viewerRows.map((candidate) => {
                            const id = candidate.sessionId || candidate.key;
                            const checked = draftViewers.includes(id) || draftViewers.includes(candidate.key);
                            return h('label', {
                              key: candidate.key,
                              style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px' },
                            }, h('input', {
                              type: 'checkbox',
                              checked,
                              onChange: () => {
                                setUserShareDraft((draft) => {
                                  const base = draft?.id === row.id ? [...draft.viewers] : [...(row.viewers ?? [])];
                                  if (base.includes(id) || base.includes(candidate.key)) {
                                    return { id: row.id, viewers: base.filter((value) => value !== id && value !== candidate.key) };
                                  }
                                  return { id: row.id, viewers: [...base, id] };
                                });
                              },
                            }), h('span', null, viewerLabel(candidate)));
                          }),
                        h('button', {
                          type: 'button',
                          className: 'aim-btn',
                          style: { ...styles.primary, alignSelf: 'flex-start', marginTop: '4px' },
                          disabled: userLayerBusy !== '' || draftViewers.length === 0,
                          onClick: async () => {
                            const ok = await actOnUserLayer('visibility', row, {
                              visibility: 'viewers',
                              viewers: draftViewers,
                            });
                            if (ok) setUserShareDraft((draft) => (draft?.id === row.id ? null : draft));
                          },
                        }, userLayerBusy === `visibility:${row.id}` ? '…' : t.userLayerViewersSave))
                      : null),
                readOnly
                  ? null
                  : h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
                    row.verified
                      ? null
                      : h('button', {
                        type: 'button', className: 'aim-btn', style: styles.button,
                        disabled: userLayerBusy !== '',
                        onClick: () => void actOnUserLayer('verify', row),
                      }, userLayerBusy === `verify:${row.id}` ? '…' : t.userLayerVerify),
                    h('button', {
                      type: 'button', className: 'aim-btn',
                      style: { ...styles.button, color: colors.error },
                      disabled: userLayerBusy !== '',
                      onClick: () => void actOnUserLayer('delete', row),
                    }, userLayerBusy === `delete:${row.id}` ? '…' : t.userLayerDelete)));
            })));
    }
    return content;
  }

function OverviewView(props) {
    const {
      activeRow,
      buildRag,
      busy,
      conversationName,
      copyPath,
      counts,
      data,
      firstRun,
      formKnowledgeMode,
      formNetworkEnabled,
      goDiagnostics,
      goLayer,
      goSettings,
      injectionSourceText,
      layerTiles,
      liveCacheText,
      liveHitRateText,
      liveInjectionText,
      liveItem,
      liveLastClearText,
      liveLatencyText,
      livePendingText,
      livePrefetchText,
      liveProfileText,
      liveToolsText,
      liveTriggerText,
      networkBusy,
      overviewQuery,
      ragBusy,
      ragFormReady,
      ragNeedsIndex,
      recentStaging,
      reveal,
      runNetwork,
      searchFromOverview,
      selectedRoot,
      setOverviewQuery,
      statusPills,
    } = props;
  return h('div', { className: 'aim-fade-up', style: { display: 'flex', flexDirection: 'column', gap: '14px' } },
      h('section', { style: styles.card },
        h('div', { style: styles.overviewToolbar },
          h('span', { style: styles.overviewPill }, `● ${t.overviewLocalPill}`),
          data?.contextMeasuredPercent === null || data?.contextMeasuredPercent === undefined
            ? h('span', { style: styles.overviewPill }, `${t.overviewContextUsage}: —`)
            : h('span', { style: styles.overviewPill },
              `${t.overviewContextUsage}: ${Number(data.contextMeasuredPercent).toFixed(1)}% / `
                + `${Number(data?.contextUsagePercent ?? 50)}%`),
          h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginLeft: 'auto' } },
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: copyPath }, t.copy),
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: busy, onClick: reveal }, t.reveal),
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: goDiagnostics }, t.navDiagnostics),
            h('button', { type: 'button', className: 'aim-btn', style: styles.primary, onClick: () => goSettings() }, t.openSettings))),
        h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' } },
          h('h3', { style: { ...styles.cardTitle, margin: 0 } },
            activeRow ? (conversationName(activeRow) || t.overviewSession) : t.overviewSessionEmpty),
          h('span', { style: styles.hint }, `${t.overviewRoot}：${selectedRoot || '—'}`)),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          statusPills.map((text) => h('span', { key: text, style: styles.overviewPill }, text))),
        ragNeedsIndex
          ? h('p', { style: { ...styles.hint, color: colors.warn, margin: '8px 0 0' } }, t.ragIndexMissingBanner)
          : null,
        firstRun
          ? h('p', { style: { ...styles.hint, margin: '8px 0 0' } }, t.onboardingHint)
          : null),

      h('section', { style: styles.card },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          h('h3', { style: styles.cardTitle }, t.overviewCards),
          h('span', { style: styles.hint }, t.navLayersHint)),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' } }, layerTiles.map((item) => h('button', {
          key: item.id,
          type: 'button',
          className: 'aim-stat-card',
          style: { ...styles.tile, textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit' },
          onClick: () => goLayer(item.id),
        },
        h('span', { style: styles.tileLabel }, item.label),
        h('span', { style: styles.tileValue }, String(item.value ?? 0)),
        h('span', { style: { ...styles.hint, fontSize: '11px', marginTop: '-2px' } }, t.layerShort?.[item.id] ?? ''))))),

      h('div', { className: 'aim-overview-grid', style: styles.overviewGrid },
        h('section', { style: styles.card },
          h('div', { style: { display: 'flex', alignItems: 'center' } },
            h('h3', { style: styles.cardTitle }, t.overviewRecent),
            h('button', {
              type: 'button', className: 'aim-btn', style: { ...styles.button, marginLeft: 'auto', padding: '2px 9px', fontSize: '11.5px' },
              onClick: () => goLayer('staging'),
            }, t.viewAll)),
          recentStaging.length === 0
            ? h(Empty, { text: t.overviewNoRecent })
            : h('div', { style: styles.list }, recentStaging.map((row) => h('div', {
              key: row.dedup_id,
              style: { ...styles.row, padding: '7px 9px' },
            },
            h('div', { style: styles.rowHead },
              row.kind ? h('span', { style: badgeStyle('pending') }, row.kind) : null,
              row.category ? h('span', { style: badgeStyle('pending') }, row.category) : null,
              h('span', { style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(row.timestamp))),
            h('p', { style: styles.logPreview }, clipPreview(row.content, 150)))))),
        h('section', { style: styles.card },
          h('div', { style: { display: 'flex', alignItems: 'center' } },
            h('h3', { style: styles.cardTitle }, t.overviewRemembered),
            h('button', {
              type: 'button', className: 'aim-btn', style: { ...styles.button, marginLeft: 'auto', padding: '2px 9px', fontSize: '11.5px' },
              onClick: () => goLayer('knowledge'),
            }, t.viewKnowledge)),
          (data?.knowledge ?? []).length === 0
            ? h(Empty, { text: t.overviewRememberedEmpty })
            : h('div', { style: styles.list }, (data.knowledge ?? []).slice(0, 3).map((doc) => h('div', {
              key: doc.doc_id,
              style: { ...styles.row, padding: '7px 9px' },
            },
            h('div', { style: styles.rowHead },
              h('span', { style: badgeStyle('pending') }, doc.category),
              h('span', {
                style: badgeStyle(doc.provenance === 'user' ? 'pass' : (doc.verified === true ? 'pending' : 'fail')),
              }, provenanceLabel(doc, t)),
              h('span', { style: { ...styles.meta, marginLeft: 'auto' } }, formatTime(doc.updated_at || doc.created_at))),
            h('p', { style: styles.logPreview }, clipPreview(doc.text, 140)))))),
      ),

      h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.overviewHealth),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px' } },
          liveItem(t.livePending, livePendingText),
          liveItem(t.liveLastClear, liveLastClearText),
          liveItem(t.livePrefetch, livePrefetchText),
          liveItem(t.liveTrigger, liveTriggerText),
          liveItem(t.liveHitRate, liveHitRateText),
          liveItem(t.liveLatency, liveLatencyText),
          liveItem(t.liveInjection, liveInjectionText),
          liveItem(t.liveInjectionSources, injectionSourceText),
          liveItem(t.liveCache, liveCacheText),
          liveItem(t.liveTools, liveToolsText, { gridColumn: '1 / -1' }),
          liveItem(t.liveProfile, liveProfileText, { gridColumn: '1 / -1' }))),


      h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.overviewSearchTitle),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('input', {
            style: { ...styles.input, ...styles.overviewSearch },
            placeholder: t.overviewSearchPlaceholder,
            value: overviewQuery,
            onChange: (event) => setOverviewQuery(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') searchFromOverview(); },
          }),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: searchFromOverview }, t.overviewSearch)),
        h('p', { style: styles.hint }, t.overviewSearchHint),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goLayer('knowledge') }, `${t.tabKnowledge} · ${counts.knowledge ?? 0}`),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goLayer('contexts') }, `${t.tabContexts} · ${counts.contexts ?? 0}`),
            h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goSettings('retrieval') }, t.retrievalTitle),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, onClick: () => goSettings('network') }, t.settingsNetwork),
          formKnowledgeMode !== 'local' && ragFormReady
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: ragBusy, onClick: () => buildRag(false),
            }, ragBusy ? t.ragBuilding : t.ragBuild)
            : null,
          formNetworkEnabled
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: networkBusy, onClick: () => runNetwork('push'),
            }, networkBusy ? t.networkBusy : t.networkUpload)
            : null)),

      h('details', { style: styles.overviewNote },
        h('summary', { style: styles.summary }, t.overviewContextBehavior),
        h('p', { style: { ...styles.hint, marginTop: '6px' } },
          t.overviewContextBehaviorText
            .replace('{n}', String(data?.contextUsagePercent ?? 50))
            .replace('{k}', String(data?.keepRecentTurns ?? 2)))),
      h('p', { style: { ...styles.hint, margin: 0 } },
        `${t.overviewGenerated}：${formatTime(data?.generatedAt)}`));
  }

function DiagnosticsView(props) {
    const {
      bulkBusy,
      bulkConversations,
      data,
      diagAudit,
      diagConversations,
      diagHealthRows,
      diagUsage,
      hitRateCard,
      injectionDiag,
      openRecord,
      panelSession,
      pluginHealthRows,
      scope,
      securityCheck,
      selectedConversations,
      selectedRoot,
      sessionLogCard,
      setSelectedConversations,
      setSnapshotCompare,
      snapshotCompare,
      storageHealth,
      workerModeLabel,
      workerRows,
      workers,
    } = props;
  return h('div', { className: 'aim-fade-up', style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h('details', { style: styles.card, open: true, },
        h('summary', { style: styles.summary }, t.diagHealth),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '6px' } },
          diagHealthRows.map(([label, value]) => h('div', {
            key: label,
            style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '3px 0' },
          },
          h('span', { style: { color: colors.secondary, flex: '0 0 96px' } }, label),
          h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, String(value)))))),
      h('details', { style: styles.card, open: pluginHealthRows.length > 0 },
        h('summary', { style: styles.summary }, `${t.diagPluginHealth}${pluginHealthRows.length > 0 ? ` · ${pluginHealthRows.length}` : ''}`),
        h('p', { style: styles.hint }, t.diagPluginHealthHint),
        pluginHealthRows.length === 0
          ? h(Empty, { text: t.diagPluginHealthEmpty })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            ...pluginHealthRows.slice().reverse().map((row, index) => h('div', {
              key: `${row.at}-${row.code}-${index}`,
              style: { display: 'flex', gap: '8px', flexWrap: 'wrap', fontSize: '12px', padding: '3px 0', borderTop: index === 0 ? 'none' : `1px solid ${colors.border}` },
            },
            h('span', { style: { flex: '0 0 120px', color: colors.error } }, row.code),
            h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, row.detail || '—'),
            row.at ? h('span', { style: styles.meta }, formatTime(row.at)) : null)))),
      workers === null ? null : h('details', { style: styles.card, open: true },
        h('summary', { style: styles.summary }, `${t.diagWorkers} · ${workerModeLabel}`),
        h('p', { style: styles.hint }, t.diagWorkersHint),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '6px' } },
          workerRows.map(([label, value]) => h('div', {
            key: label,
            style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '3px 0' },
          },
          h('span', { style: { color: colors.secondary, flex: '0 0 96px' } }, label),
          h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, String(value)))))),
      injectionDiag === null ? null : h('details', { style: styles.card },
        h('summary', { style: styles.summary }, `${t.diagInjection} · ${injectionDiag.samples ?? 0} ${t.diagInjectionSamples}`),
        h('p', { style: styles.hint }, t.diagInjectionHint),
        injectionDiag.samples === 0
          ? h(Empty, { text: t.diagInjectionNoData })
          : h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: '6px', marginBottom: '8px' } },
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionLast), h('span', { style: styles.tileValue }, `${injectionDiag.last?.tokens ?? 0} tokens`), h('span', { style: styles.hint }, `${injectionDiag.last?.chars ?? 0} chars · ${injectionDiag.last?.blocks ?? 0} blocks`)),
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionP95), h('span', { style: styles.tileValue }, `${injectionDiag.tokens?.p95 ?? '—'} tokens`), h('span', { style: styles.hint }, `max ${injectionDiag.tokens?.max ?? '—'}`)),
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionTotal), h('span', { style: styles.tileValue }, `${injectionDiag.tokens?.total ?? 0}`), h('span', { style: styles.hint }, `avg ${injectionDiag.tokens?.avg ?? 0}`)),
            h('div', { style: styles.tile }, h('span', { style: styles.tileLabel }, t.diagInjectionZero), h('span', { style: styles.tileValue }, `${injectionDiag.zeroTurns ?? 0}`))),
        h('h4', { style: { margin: '10px 0 4px' } }, t.diagInjectionRecent),
        h('div', { style: styles.list },
          ...(injectionDiag.recent ?? []).slice().reverse().slice(0, 12).map((row) => h('div', { key: `${row.turn}-${row.at}`, style: styles.row },
            h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: '11.5px' } }, `T${row.turn ?? '—'} · ${row.tokens ?? 0} tokens`),
              h('span', { style: styles.meta }, `${row.chars ?? 0} chars · ${row.blocks ?? 0} blocks`),
              row.at ? h('span', { style: styles.meta }, formatTime(row.at)) : null),
            h('div', { style: { ...styles.meta, marginTop: '2px' } },
              Object.entries(row.bySource ?? {}).filter(([, source]) => Number(source?.tokens) > 0)
                .map(([source, value]) => `${source} ${value.tokens}`).join(' · ') || '—'))))),

      h('details', { style: styles.card, open: storageHealth !== null && storageHealth.healthy !== true, },
        h('summary', { style: styles.summary }, t.diagStorageIssues),
        h('p', { style: styles.hint }, t.diagStorageIssuesHint),
        storageHealth === null
          ? h(Empty, { text: t.diagUnavailable })
          : (storageHealth.issues ?? []).length === 0
            ? h(Empty, { text: t.diagStorageNoIssues })
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              ...(storageHealth.issues ?? []).slice(0, 30).map((issue, index) => h('div', {
                key: `${issue.code}-${issue.path}-${index}`,
                style: { padding: '4px 0', borderTop: index === 0 ? 'none' : `1px solid ${colors.border}` },
              },
              h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
                h('span', { style: { color: issue.severity === 'critical' ? colors.error : colors.secondary, fontSize: '12px', fontWeight: 600 } },
                  issue.severity === 'critical' ? t.diagUnavailable : t.diagAvailable),
                h('span', { style: { ...styles.mono, fontSize: '11.5px' } }, `${issue.code} · ${issue.path}`)),
              h('div', { style: { ...styles.meta, marginTop: '2px' } }, issue.message),
              issue.hint ? h('div', { style: { ...styles.meta, marginTop: '2px' } }, issue.hint) : null)))),
      h('details', { style: styles.card, open: true, },
        h('summary', { style: styles.summary }, t.diagSecurityTitle),
        h('p', { style: styles.hint }, t.diagSecurityHint),
        securityCheck === null
          ? h(Empty, { text: t.diagSecurityEmpty })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
            h('p', { style: { ...styles.hint, color: securityCheck.ok ? colors.success : colors.error, margin: '0 0 4px' } },
              securityCheck.ok ? t.diagSecurityOk : t.diagSecurityFail),
            ...securityCheck.checks.map((check) => h('div', {
              key: check.id,
              style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '3px 0', borderTop: `1px solid ${colors.border}` },
            },
            h('span', { style: { flex: '0 0 120px', color: check.ok ? colors.success : colors.error } },
              check.ok ? t.diagAvailable : t.diagUnavailable),
            h('span', { style: { ...styles.mono, overflowWrap: 'anywhere' } }, `${check.id}：${check.detail}`))))),
      hitRateCard,
      sessionLogCard(false),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagUsage),
        h('p', { style: styles.hint }, t.diagUsageHint),
        diagUsage.length === 0
          ? h(Empty, { text: t.diagNoUsage })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
            diagUsage.slice(0, 60).map((row) => h('div', {
              key: `${row.scope}:${row.session}:${row.doc_id}`,
              style: { display: 'flex', alignItems: 'center', gap: '7px', padding: '4px 0', borderTop: `1px solid ${colors.border}`, fontSize: '12px' },
            },
            h('span', { style: { ...styles.mono, flex: '0 0 88px', color: colors.secondary } }, row.count === 0 ? t.diagDead : `${t.diagHits} ${row.count}`),
            h('span', { style: { ...styles.mono, flex: '0 0 54px' } }, Number(row.weight).toFixed(2)),
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.text }, row.text),
            h('button', {
              type: 'button', className: 'aim-btn', style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
              onClick: () => openRecord('knowledge', row.doc_id, row.scope, row.session),
            }, t.diagOpenFile))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagConversations),
        h('div', { style: { display: 'flex', gap: '6px', marginBottom: '6px' } },
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: bulkBusy !== '' || selectedConversations.size === 0, onClick: () => bulkConversations('open') }, t.diagBulkOpen),
          h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: bulkBusy !== '' || selectedConversations.size === 0, onClick: () => bulkConversations('close') }, t.diagBulkClose),
          h('span', { style: { ...styles.hint, marginLeft: 'auto' } }, `${selectedConversations.size}/${diagConversations.length}`)),
        diagConversations.length === 0
          ? h(Empty, { text: t.diagNoConversations })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            diagConversations.map((row) => h('label', {
              key: row.key,
              style: { display: 'flex', alignItems: 'center', gap: '7px', padding: '3px 0', borderTop: `1px solid ${colors.border}`, fontSize: '12px' },
            },
            h('input', {
              type: 'checkbox',
              checked: selectedConversations.has(row.key),
              onChange: (event) => setSelectedConversations((prev) => {
                const next = new Set(prev);
                if (event.target.checked) next.add(row.key); else next.delete(row.key);
                return next;
              }),
            }),
            h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.label || row.session_id || row.key),
            h('span', { style: { ...styles.mono, color: colors.secondary } }, `${row.public ? 'open' : 'closed'} · ${formatBytes(row.bytes)}`))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagAudit),
        diagAudit.length === 0
          ? h(Empty, { text: t.diagNoAudit })
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            diagAudit.slice(0, 60).map((row, index) => h('div', {
              key: `${row.at}:${index}`,
              style: { display: 'flex', gap: '7px', fontSize: '12px', padding: '3px 0', borderTop: `1px solid ${colors.border}` },
            },
            h('span', { style: { ...styles.mono, flex: '0 0 132px', color: colors.secondary } }, formatTime(row.at)),
            h('span', { style: { flex: '0 0 150px' } }, row.action),
            h('span', { style: { ...styles.mono, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: row.detail }, row.detail))))),
      h('details', { style: styles.card, },
        h('summary', { style: styles.summary }, t.diagCompare),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
          h('select', { style: styles.input, value: snapshotCompare.left, onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, left: event.target.value, result: null })) },
            h('option', { value: '' }, t.diagCompareLeft),
            (data?.snapshots ?? []).map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('select', { style: styles.input, value: snapshotCompare.right, onChange: (event) => setSnapshotCompare((prev) => ({ ...prev, right: event.target.value, result: null })) },
            h('option', { value: '' }, t.diagCompareRight),
            (data?.snapshots ?? []).map((row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: snapshotCompare.left === '' || snapshotCompare.right === '',
            onClick: async () => {
              try {
                const leftRow = (data?.snapshots ?? []).find((row) => row.snapshot_id === snapshotCompare.left);
                const compareScope = scope?.kind === 'all'
                  ? 'all'
                  : leftRow?.session_scope === 'shared' ? 'shared' : 'session';
                const result = await callApi('/snapshot/compare', {
                  method: 'POST',
                  body: {
                    root: selectedRoot,
                    scope: compareScope,
                    session: compareScope === 'session'
                      ? (leftRow?.session_id || leftRow?.session_key || panelSession)
                      : undefined,
                    left: snapshotCompare.left,
                    right: snapshotCompare.right,
                  },
                });
                setSnapshotCompare((prev) => ({ ...prev, result, error: '' }));
              } catch (compareError) {
                setSnapshotCompare((prev) => ({ ...prev, result: null, error: String(compareError?.message ?? compareError) }));
              }
            },
          }, t.diagCompareRun)),
        snapshotCompare.error ? h('p', { style: { color: colors.error } }, snapshotCompare.error) : null,
        snapshotCompare.result
          ? h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginTop: '8px' } },
            h('pre', { style: styles.pre }, JSON.stringify(snapshotCompare.result.left?.state ?? {}, null, 2)),
            h('pre', { style: styles.pre }, JSON.stringify(snapshotCompare.result.right?.state ?? {}, null, 2)))
          : null));
  }

function SettingsView(props) {
    const {
      applyLocalModel,
      askBusy,
      askDocs,
      askResult,
      askText,
      buildRag,
      cloudBusy,
      cloudCurrent,
      cloudDraft,
      cloudLimitKey,
      cloudModels,
      cloudNotice,
      cloudProviders,
      conversationName,
      conversationRows,
      counts,
      data,
      engineModelOptions,
      externalProbing,
      externalStatus,
      formAllowLocalValidatorWrite,
      formArchiveExternal,
      formAutoDecisionLog,
      formAutoDecisionRetention,
      formAutoKnowledge,
      formKnowledgeReviewQueue,
      formAutoKnowledgeLimit,
      formAutoSnapshot,
      formBackupRetention,
      formBm25B,
      formBm25K1,
      formCapabilityApi,
      formCapabilityExport,
      formCapabilityForget,
      formCapabilityMcp,
      formCapabilityRepair,
      formContextExternal,
      formContextExternalTimeout,
      formContextRetention,
      formDecisionRetention,
      formDefaultPublic,
      formDir,
      formEmbedBase,
      formEmbedKey,
      formEmbedModel,
      formEngineLifecycle,
      formEnginePreferredChat,
      formEnginePreferredEmbedding,
      formEnginePreferredRerank,
      formEngineStartCount,
      formEngineStartupTimeout,
      formExternalBase,
      formExternalKey,
      formExternalModel,
      formExternalTimeout,
      formState,
      formKeepRecent,
      formKeepSteps,
      formKnowledgeExternal,
      formKnowledgeMode,
      formLibraryCacheBytes,
      formLibraryCacheMinBytes,
      formLibraryCacheMinEntries,
      formLlmRewrite,
      formLocalLlamaServer,
      formLocalModelsRoot,
      formLocalRerank,
      formMaxClearChars,
      formMaxClearTurns,
      formMaxContent,
      formMaxContext,
      formMaxExportBytes,
      formMaxSnapshotBytes,
      formMaxTokens,
      formMcpEnabled,
      formMcpToken,
      formMcpTools,
      formMemoryTrigger,
      formMinClearChars,
      formMode,
      formName,
      formNetworkEnabled,
      formNetworkAuto,
      formNetworkAutoInterval,
      formNetworkGroup,
      formNetworkPaths,
      formNetworkRemote,
      formNetworkRole,
      formPrefetchContexts,
      formPrefetchDocs,
      formPrefetchEnabled,
      formPrefetchMiB,
      formPreset,
      formPublic,
      formQueryExpand,
      formRawBudgetBytes,
      formRecencyGapFill,
      formRecencyWeight,
      formRedactSecrets,
      formRequestAnchor,
      formRerankBase,
      formRerankKey,
      formRerankModel,
      formResetCooldown,
      formResetsPerTurn,
      formRestoreMax,
      formRestoreReasoning,
      formRetrievalMode,
      formRetrievalOverrides,
      formReviewHighRiskOnly,
      formRoot,
      formRounds,
      formSnapshotEvery,
      formSnapshotMax,
      formStagingRetention,
      formStorage,
      formSweepGrace,
      formSweepMax,
      formThreshold,
      formToolsMode,
      formEnabledTools,
      setFormEnabledTools,
      formDisabledFeatures,
      setFormDisabledFeatures,
      formTopK,
      formTopical,
      formTriggerBudget,
      formTriggerCue,
      formTriggerError,
      formTriggerMaxHits,
      formTriggerWrite,
      formTtlDays,
      formUsage,
      formUserProfileChars,
      formUserProfileDefaultScope,
      formUserProfileInject,
      formViewers,
      formWorkerMode,
      hasEmbedKey,
      hasExternalKey,
      hasRerankKey,
      importSkillFromPanel,
      isSettings,
      llamaBinary,
      llamaColumns,
      llamaCtx,
      llamaExtra,
      llamaKind,
      llamaModelId,
      llamaModelPath,
      llamaModels,
      llamaPooling,
      llamaPort,
      llamaSelected,
      llamaTimeout,
      loadSkills,
      localCtxDrafts,
      localModelBusy,
      localPathsBusy,
      mcpHasToken,
      mcpTokenFile,
      mcpUrl,
      mountSkillRoot,
      namePlaceholder,
      networkBusy,
      networkStatus,
      ragBusy,
      ragFormReady,
      ragIndex,
      readSkillFromPanel,
      removeCloudProvider,
      removeSkillFromPanel,
      retentionBusy,
      rotateMcpToken,
      runAskAction,
      runNetwork,
      runRetentionCleanup,
      saveCloudLimit,
      saveCloudProvider,
      saveConfig,
      saveConversation,
      saveLlamaConfig,
      saveLocalCtx,
      saveLocalKind,
      saveLocalPaths,
      saveNetwork,
      saving,
      selectCloudModel,
      selectedSession,
      sessionSaving,
      setAskDocs,
      setAskText,
      setCloudDraft,
      setCloudLimitKey,
      setCloudModels,
      setFormAllowLocalValidatorWrite,
      setFormArchiveExternal,
      setFormAutoDecisionLog,
      setFormAutoDecisionRetention,
      setFormAutoKnowledge,
      setFormKnowledgeReviewQueue,
      setFormAutoKnowledgeLimit,
      setFormAutoSnapshot,
      setFormBackupRetention,
      setFormBm25B,
      setFormBm25K1,
      setFormCapabilityApi,
      setFormCapabilityExport,
      setFormCapabilityForget,
      setFormCapabilityMcp,
      setFormCapabilityRepair,
      setFormContextExternal,
      setFormContextExternalTimeout,
      setFormContextRetention,
      setFormDecisionRetention,
      setFormDefaultPublic,
      setFormDir,
      setFormEmbedBase,
      setFormEmbedKey,
      setFormEmbedModel,
      setFormEngineLifecycle,
      setFormEnginePreferredChat,
      setFormEnginePreferredEmbedding,
      setFormEnginePreferredRerank,
      setFormEngineStartCount,
      setFormEngineStartupTimeout,
      setFormExternalBase,
      setFormExternalKey,
      setFormExternalModel,
      setFormExternalTimeout,
      setFormKeepRecent,
      setFormKeepSteps,
      setFormKnowledgeExternal,
      setFormLibraryCacheBytes,
      setFormLibraryCacheMinBytes,
      setFormLibraryCacheMinEntries,
      setFormLlmRewrite,
      setFormLocalLlamaServer,
      setFormLocalModelsRoot,
      setFormLocalRerank,
      setFormMaxClearChars,
      setFormMaxClearTurns,
      setFormMaxContent,
      setFormMaxContext,
      setFormMaxExportBytes,
      setFormMaxSnapshotBytes,
      setFormMaxTokens,
      setFormMcpEnabled,
      setFormMcpToken,
      setFormMcpTools,
      setFormMemoryTrigger,
      setFormMinClearChars,
      setFormMode,
      setFormName,
      setFormNetworkEnabled,
      setFormNetworkAuto,
      setFormNetworkAutoInterval,
      setFormNetworkGroup,
      setFormNetworkRemote,
      setFormNetworkRole,
      setFormPrefetchContexts,
      setFormPrefetchDocs,
      setFormPrefetchEnabled,
      setFormPrefetchMiB,
      setFormPreset,
      setFormPublic,
      setFormQueryExpand,
      setFormRawBudgetBytes,
      setFormRecencyGapFill,
      setFormRecencyWeight,
      setFormRedactSecrets,
      setFormRequestAnchor,
      setFormRerankBase,
      setFormRerankKey,
      setFormRerankModel,
      setFormResetCooldown,
      setFormResetsPerTurn,
      setFormRestoreMax,
      setFormRestoreReasoning,
      setFormRetrievalMode,
      setFormRetrievalOverrides,
      setFormReviewHighRiskOnly,
      setFormRoot,
      setFormRounds,
      setFormSnapshotEvery,
      setFormSnapshotMax,
      setFormStagingRetention,
      setFormStorage,
      setFormSweepGrace,
      setFormSweepMax,
      setFormThreshold,
      setFormToolsMode,
      setFormTopK,
      setFormTopical,
      setFormTriggerBudget,
      setFormTriggerCue,
      setFormTriggerError,
      setFormTriggerMaxHits,
      setFormTriggerWrite,
      setFormTtlDays,
      setFormUsage,
      setFormUserProfileChars,
      setFormUserProfileDefaultScope,
      setFormUserProfileInject,
      setFormViewers,
      setFormWorkerMode,
      setLlamaBinary,
      setLlamaCtx,
      setLlamaExtra,
      setLlamaKind,
      setLlamaModelId,
      setLlamaModelPath,
      setLlamaPooling,
      setLlamaPort,
      setLlamaTimeout,
      setLocalCtxDrafts,
      selectSettingsSection,
      setSkillImportName,
      setSkillImportSource,
      setSkillRootInput,
      settingsGroups,
      settingsSection,
      settingsSections,
      skillBusy,
      skillCatalog,
      skillImportName,
      skillImportSource,
      skillNotice,
      skillRead,
      skillRootInput,
      startLlamaModel,
      stopLlamaModel,
      stopLocalEngine,
      testCloudProvider,
      testExternal,
      toggleNetworkPath,
      toggleSkillFromPanel,
      unmountSkillRoot,
    } = props;
    if (!isSettings) return null;
    const capabilityRow = (label, value, setter) => h('div', { style: styles.modeRow },
      h('span', { style: { fontSize: '13px', fontWeight: 600 } }, label),
      h('button', {
        type: 'button', role: 'switch', 'aria-checked': value === true,
        className: 'aim-switch',
        style: { ...styles.switchOption, ...(value === true ? styles.switchOptionOn : {}) },
        onClick: () => setter(true),
      }, t.switchOn),
      h('button', {
        type: 'button', role: 'switch', 'aria-checked': value !== true,
        className: 'aim-switch',
        style: { ...styles.switchOption, ...(value !== true ? styles.switchOptionOn : {}) },
        onClick: () => setter(false),
      }, t.switchOff));
    return h('div', { className: 'aim-settings-shell', style: styles.settingsShell },
      h('nav', {
        className: 'aim-settings-nav',
        style: styles.settingsNav,
        'aria-label': t.settingsTitle,
      },
      ...settingsGroups.map((group) => h('div', {
        key: group.title,
        className: 'aim-settings-group',
        style: styles.settingsNavGroup,
      },
      h('div', { style: styles.navGroupTitle }, group.title),
      ...group.items.map((id) => {
        const item = settingsSections.find((row) => row.id === id);
        if (!item) return null;
        return h('button', {
          key: item.id,
          type: 'button',
          className: 'aim-btn',
          'aria-current': settingsSection === item.id ? 'page' : undefined,
          style: {
            ...styles.settingsNavItem,
            ...(settingsSection === item.id ? styles.settingsNavItemOn : {}),
          },
          onClick: (event) => {
            event.currentTarget.blur();
            selectSettingsSection(item.id);
          },
        }, item.label);
      })))),
      h('div', { className: 'aim-settings-body', style: styles.settingsBody },
      isSettings && ['general', 'tools', 'retrieval', 'injection', 'models', 'llama', 'api', 'mcp', 'externalApi', 'capabilities', 'advanced'].includes(settingsSection)
      ? h('div', { className: 'aim-settings-savebar', style: styles.saveBar },
        h('span', { style: styles.hint }, t.settingsSaveHint),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.primary,
          disabled: saving || data === null,
          onClick: saveConfig,
        }, saving ? t.saving : t.save)) : null,
      isSettings && settingsSection === 'conversation' && selectedSession === null
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.conversationSettings),
        h('p', { style: styles.hint }, t.overviewSessionEmpty))
      : null,
      isSettings && settingsSection === 'conversation' && selectedSession !== null
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.conversationSettings),
        h('p', { style: styles.hint }, t.conversationHint),
        h('div', { style: styles.grid2 },
          h('label', { style: styles.label },
            t.conversationName,
            h('input', {
              style: styles.input,
              value: formName,
              placeholder: namePlaceholder,
              maxLength: 80,
              onChange: (event) => setFormName(event.target.value),
            })),
          h('div', { style: styles.label },
            t.conversationAccess,
            h('div', { style: styles.modeRow },
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': formPublic,
                className: 'aim-switch',
          style: { ...styles.switchOption, ...(formPublic ? styles.switchOptionOn : {}) },
                onClick: () => setFormPublic(true),
              }, t.conversationOpen),
              h('button', {
                type: 'button',
                role: 'switch',
                'aria-checked': !formPublic,
                className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formPublic ? styles.switchOptionOn : {}) },
                onClick: () => setFormPublic(false),
              }, t.conversationClosed)))),
        h('p', { style: styles.hint }, formPublic ? t.conversationOpenHintOn : t.conversationOpenHintOff),
        formPublic
          ? h('p', { style: styles.hint }, t.conversationViewersAll)
          : h('div', { style: styles.label },
            t.conversationViewers,
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              conversationRows.filter((row) => row.key !== selectedSession.key).length === 0
                ? h('span', { style: styles.hint }, t.conversationViewersEmpty)
                : conversationRows
                  .filter((row) => row.key !== selectedSession.key)
                  .map((row) => {
                    // Grants are stored as Session ids; rows persisted before
                    // this feature may only carry a key, so accept both on read.
                    const id = row.sessionId || row.key;
                    const checked = formViewers.includes(id) || formViewers.includes(row.key);
                    return h('label', {
                      key: row.key,
                      style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px' },
                    }, h('input', {
                      type: 'checkbox',
                      checked,
                      onChange: () => setFormViewers((current) => {
                        const next = new Set(current);
                        if (next.has(id) || next.has(row.key)) {
                          next.delete(id);
                          next.delete(row.key);
                        } else {
                          next.add(id);
                        }
                        return [...next];
                      }),
                    }), h('span', null, conversationName(row)));
                  })),
            h('p', { style: styles.hint }, t.conversationViewersHint)),
        h('div', { style: styles.meta },
          h('span', { style: styles.mono }, `${t.conversationFolder}: sessions/${selectedSession.key}`),
          selectedSession.sessionId
            ? h('span', { style: styles.mono }, `id: ${String(selectedSession.sessionId).slice(0, 16)}…`)
            : null),
        h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.primary,
            disabled: sessionSaving,
            onClick: saveConversation,
          }, sessionSaving ? t.saving : t.saveConversation)))
      : null,
      isSettings && settingsSection === 'retrieval'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.retrievalTitle),
      h('p', { style: styles.hint }, t.retrievalHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.retrievalDefault),
        h('select', {
          style: { ...styles.input, width: 'auto', minWidth: '260px' },
          value: formRetrievalMode,
          onChange: (event) => setFormRetrievalMode(event.target.value),
        },
        h('option', { value: 'auto' }, t.ragModeAuto),
        h('option', { value: 'local' }, t.ragModeLocal),
        h('option', { value: 'embedding' }, t.ragModeEmbedding),
        h('option', { value: 'hybrid' }, t.ragModeHybrid))),
      h('p', { style: styles.hint },
        formRetrievalMode === 'local' ? t.ragModeHintLocal
          : formRetrievalMode === 'embedding' ? t.ragModeHintEmbedding
            : formRetrievalMode === 'hybrid' ? t.ragModeHintHybrid
              : t.ragModeHintAuto),
      h('div', { style: { ...styles.grid2, marginTop: '8px' } },
        h('label', { style: styles.label }, t.retrievalKnowledge,
          h('select', {
            style: styles.input,
            value: formRetrievalOverrides.knowledge ?? '',
            onChange: (event) => setFormRetrievalOverrides((prev) => ({ ...prev, knowledge: event.target.value })),
          },
          h('option', { value: '' }, t.retrievalInherit),
          h('option', { value: 'auto' }, t.ragModeAuto),
          h('option', { value: 'local' }, t.ragModeLocal),
          h('option', { value: 'embedding' }, t.ragModeEmbedding),
          h('option', { value: 'hybrid' }, t.ragModeHybrid))),
        h('label', { style: styles.label }, t.retrievalContext,
          h('select', {
            style: styles.input,
            value: formRetrievalOverrides.context ?? '',
            onChange: (event) => setFormRetrievalOverrides((prev) => ({ ...prev, context: event.target.value })),
          },
          h('option', { value: '' }, t.retrievalInherit),
          h('option', { value: 'auto' }, t.ragModeAuto),
          h('option', { value: 'local' }, t.ragModeLocal),
          h('option', { value: 'embedding' }, t.ragModeEmbedding)))),
      h('p', { style: styles.hint },
        `${t.retrievalKnowledge}：${t.retrievalKnowledgeHint} ${t.retrievalContext}：${t.retrievalContextHint}`),
      h('div', { style: { borderTop: `1px solid ${colors.border}`, margin: '10px 0' } }),
      h('h3', { style: styles.cardTitle }, t.ragIndexTitle),
      h('p', { style: styles.hint }, t.ragIndexHint),
      h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: ragBusy || formKnowledgeMode === 'local' || !ragFormReady,
          onClick: () => buildRag(false),
        }, ragBusy ? t.ragBuilding : t.ragBuild),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: ragBusy || formKnowledgeMode === 'local' || !ragFormReady,
          onClick: () => {
            void requestPanelConfirm(t.ragFullConfirm).then((confirmed) => {
              if (confirmed) void buildRag(true);
            });
          },
        }, ragBusy ? t.ragBuilding : t.ragFullBuild),
        h('span', { style: styles.hint }, ragIndex?.built
          ? `${t.ragIndexed} ${ragIndex.docs} 篇 · ${t.ragConsidered} ${ragIndex.considered ?? ragIndex.docs} 篇 · `
            + `${t.ragDeduped} ${ragIndex.deduped ?? 0} 篇`
            + (Number(ragIndex.truncated) > 0 ? ` · ${t.ragTruncated} ${ragIndex.truncated} 篇` : '')
            + ` · ${ragIndex.dim}d · ${ragIndex.model || 'local'}`
          : t.ragNoIndex)),
      ragIndex?.stale
        ? h('p', { style: { ...styles.hint, color: '#c2410c', margin: '6px 0 0' } },
          `${t.ragStale}（${ragIndex.dim}d · ${ragIndex.model || 'local'} → ${ragIndex.current_model || 'local'}）`)
        : null,
      formKnowledgeMode !== 'local' && !ragFormReady
        ? h('p', { style: { ...styles.hint, color: '#c2410c' } },
          formKnowledgeMode === 'embedding' ? t.ragNeedEmbedding : t.ragNeedHybrid)
        : null,
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.queryExpandTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formQueryExpand,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formQueryExpand ? styles.switchOptionOn : {}) },
          onClick: () => setFormQueryExpand(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formQueryExpand,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formQueryExpand ? styles.switchOptionOn : {}) },
          onClick: () => setFormQueryExpand(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.queryExpandHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.localRerankTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formLocalRerank,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formLocalRerank ? styles.switchOptionOn : {}) },
          onClick: () => setFormLocalRerank(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formLocalRerank,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formLocalRerank ? styles.switchOptionOn : {}) },
          onClick: () => setFormLocalRerank(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.localRerankHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.llmRewriteTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formLlmRewrite,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formLlmRewrite ? styles.switchOptionOn : {}) },
          onClick: () => setFormLlmRewrite(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formLlmRewrite,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formLlmRewrite ? styles.switchOptionOn : {}) },
          onClick: () => setFormLlmRewrite(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.llmRewriteHint),
      ) : null,
      isSettings && settingsSection === 'models'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.settingsModels),
        h('p', { style: styles.hint }, t.settingsModelsHint),
      h('div', { style: { borderTop: `1px solid ${colors.border}`, margin: '10px 0' } }),
      llamaColumns,
      h('h3', { style: styles.cardTitle }, t.externalTitle),
      h('p', { style: styles.hint }, t.externalHint),
      h('div', {
        style: {
          margin: '8px 0', padding: '8px 10px', border: `1px solid ${colors.border}`,
          borderRadius: '8px', background: colors.bg2,
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, t.localModelsTitle),
      h('p', { style: styles.hint }, t.localModelsHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label }, t.localModelsPath,
          h('input', {
            style: styles.input,
            value: formLocalModelsRoot,
            placeholder: (data?.localModels?.roots ?? []).find((row) => row.source === 'user')?.dir ?? '',
            onChange: (event) => setFormLocalModelsRoot(event.target.value),
          })),
        h('label', { style: styles.label }, t.localLlamaPath,
          h('input', {
            style: styles.input,
            value: formLocalLlamaServer,
            placeholder: 'llama-server',
            onChange: (event) => setFormLocalLlamaServer(event.target.value),
          }))),
      h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '4px' } },
        h('button', {
          type: 'button', className: 'aim-btn', style: styles.button,
          disabled: localPathsBusy, onClick: saveLocalPaths,
        }, localPathsBusy ? t.saving : t.localPathsSave),
        h('span', { style: styles.hint }, t.localModelsPathHint),
        h('span', { style: styles.hint }, t.localLlamaPathHint)),
      (data?.localModels?.roots ?? (data?.localModels?.root
        ? [{ dir: data.localModels.root }]
        : [])).length > 0
        ? h('p', { style: styles.meta }, `${t.localModelsRoot}: ${(data.localModels.roots
          ?? [{ dir: data.localModels.root }]).map((row) => row.dir).join(' · ')}`)
        : null,
      (data?.localModels?.categories ?? []).length === 0
        ? h('p', { style: styles.hint }, t.localModelsEmpty)
        : (data.localModels.categories.map((category) => h('div', {
          key: category.name,
          style: { marginTop: '6px' },
        },
        h('div', { style: { fontWeight: 600, fontSize: '12px' } }, category.name),
        category.models.length === 0
          ? h('p', { style: styles.hint }, t.localModelsEmpty)
          : category.models.map((model) => h('div', {
            key: model.id,
            style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginTop: '3px' },
          },
          h('span', { style: { fontSize: '12.5px' } }, model.label),
          h('span', { style: styles.hint },
            `${t.localModelKind}: ${model.kind || t.localModelKindUnknown}`
              + (model.kindSource === 'name' ? `（${t.localModelKindByName}）` : '')),
          category.name === 'Loose'
            ? h('span', { style: { display: 'flex', gap: '4px' } },
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalKind(model, 'Embedding'),
              }, t.localModelMarkEmbedding),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalKind(model, 'Rerank'),
              }, t.localModelMarkRerank),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalKind(model, 'Chat'),
              }, t.localModelMarkChat))
            : null,
          model.runnable
            ? h('span', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
              h('span', { style: styles.hint }, t.localModelCtx),
              h('input', {
                style: { ...styles.input, width: '78px', padding: '2px 5px', fontSize: '11.5px' },
                type: 'number',
                min: 256,
                max: 131072,
                step: 256,
                value: localCtxDrafts[model.id] ?? (model.ctxSize > 0 ? model.ctxSize : 2048),
                onChange: (event) => setLocalCtxDrafts((prev) => ({ ...prev, [model.id]: event.target.value })),
              }),
              h('button', {
                type: 'button',
                className: 'aim-btn',
                style: { ...styles.button, padding: '1px 7px', fontSize: '11px' },
                disabled: localModelBusy === model.id,
                onClick: () => saveLocalCtx(model),
              }, t.localModelCtxSave))
            : null,
          h('span', { style: styles.hint },
            model.runnable
              ? ((data?.localEngines ?? []).find((engine) => engine.id === model.id)?.ready
                ? `${(data?.localEngines ?? []).find((engine) => engine.id === model.id)?.stale
                  ? t.localModelStaleEngine
                  : (data?.localEngines ?? []).find((engine) => engine.id === model.id)?.adopted
                    ? t.localModelAdopted
                    : t.localModelEngineRunning}：${(data?.localEngines ?? []).find((engine) => engine.id === model.id)?.baseUrl ?? ''}`
                      + ((data?.localEngines ?? []).find((engine) => engine.id === model.id)?.buildInfo
                        ? ` · ${(data?.localEngines ?? []).find((engine) => engine.id === model.id)?.buildInfo}` : '')
                : (data?.localEngines ?? []).some((engine) => engine.id === model.id)
                  ? t.localModelEngineUnready
                  : (engineSkipFor(data, model.id)?.reason ?? t.localModelGguf))
              : (model.configured ? t.localModelReady : (model.error || t.localModelUnconfigured))),
          (model.runnable || model.configured)
            && (['Embedding', 'Rerank', 'Chat'].includes(category.name) || category.name === 'Loose')
            ? h('button', {
              type: 'button',
              className: 'aim-btn',
              style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
              disabled: localModelBusy === model.id,
              onClick: () => applyLocalModel(category.name, model),
            }, localModelBusy === model.id
              ? t.localModelStarting
              : (model.runnable ? t.localModelStart : t.localModelUse))
            : null,
          (data?.localEngines ?? []).some((engine) => engine.id === model.id)
            ? h('button', {
              type: 'button',
              className: 'aim-btn',
              style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
              disabled: localModelBusy === model.id,
              onClick: () => stopLocalEngine(model),
            }, t.localModelStop)
            : null)))),
      ((data?.localEngines ?? []).filter((engine) => engine.error).length > 0
        ? h('div', { style: { marginTop: '8px' } },
          h('div', { style: { fontWeight: 600, fontSize: '12px' } }, t.localModelDiagnostics),
          ...(data.localEngines ?? []).filter((engine) => engine.error).map((engine) => h('pre', {
            key: `engine-error-${engine.id}`,
            style: {
              margin: '4px 0 0',
              padding: '8px',
              maxHeight: '240px',
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              fontSize: '11px',
              lineHeight: 1.45,
              fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
              background: 'rgba(0, 0, 0, 0.04)',
              border: '1px solid rgba(0, 0, 0, 0.12)',
              borderRadius: '6px',
            },
          }, engine.error)))
        : null),
      h('p', { style: styles.hint }, t.localModelFuture))),
      h('div', {
        style: {
          margin: '10px 0', padding: '8px 10px', border: `1px solid ${colors.border}`,
          borderRadius: '8px', background: colors.bg2,
        },
      },
      h('div', { style: { fontWeight: 600, fontSize: '12.5px' } }, t.askTitle),
      h('p', { style: styles.hint }, t.askHint),
      h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '6px 0' } },
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('models') }, t.askModels),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('probe') }, t.askProbe),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('chat') }, t.askChat),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('embed') }, t.askEmbed),
        h('button', { type: 'button', className: 'aim-btn', style: styles.button, disabled: askBusy, onClick: () => runAskAction('rerank') }, t.askRerank)),
      h('input', {
        style: styles.input,
        placeholder: t.askTextPlaceholder,
        value: askText,
        onChange: (event) => setAskText(event.target.value),
      }),
      h('textarea', {
        style: { ...styles.input, marginTop: '5px', minHeight: '48px' },
        placeholder: t.askDocsPlaceholder,
        value: askDocs,
        onChange: (event) => setAskDocs(event.target.value),
      }),
      askResult !== ''
        ? h('pre', { style: { ...styles.pre, maxHeight: '260px', marginTop: '6px' } }, askResult)
        : null),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalPreset,
          h('select', {
            style: styles.input,
            value: formPreset,
            onChange: (event) => {
              const preset = EXTERNAL_PRESETS.find((row) => row.id === event.target.value);
              setFormPreset(event.target.value);
              if (!preset || preset.id === 'custom') return;
              setFormExternalBase(preset.baseUrl);
              setFormEmbedBase('');
              setFormRerankBase('');
              setFormEmbedModel(preset.embedModel);
              setFormRerankModel(preset.rerankModel);
            },
          }, EXTERNAL_PRESETS.map((preset) => h('option', {
            key: preset.id,
            value: preset.id,
          }, preset.label)))),
        h('label', { style: styles.label },
          t.externalApiKey,
          h('input', {
            style: styles.input,
            type: 'password',
            autoComplete: 'off',
            value: formExternalKey,
            placeholder: hasExternalKey ? t.externalKeySaved : t.externalKeyEmpty,
            onChange: (event) => setFormExternalKey(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalEmbedApiKey,
          h('input', {
            style: styles.input,
            type: 'password',
            autoComplete: 'off',
            value: formEmbedKey,
            placeholder: hasEmbedKey ? t.externalKeySaved : t.externalKeyEmpty,
            onChange: (event) => setFormEmbedKey(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalRerankApiKey,
          h('input', {
            style: styles.input,
            type: 'password',
            autoComplete: 'off',
            value: formRerankKey,
            placeholder: hasRerankKey ? t.externalKeySaved : t.externalKeyEmpty,
            onChange: (event) => setFormRerankKey(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalBase,
          h('input', {
            style: styles.input,
            type: 'url',
            value: formExternalBase,
            placeholder: 'http://127.0.0.1:9931',
            onChange: (event) => setFormExternalBase(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalModel,
          h('input', {
            style: styles.input,
            value: formExternalModel,
            placeholder: 'qwen2.5-7b-instruct',
            onChange: (event) => setFormExternalModel(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalTimeout,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1000,
            max: 600000,
            step: 1000,
            value: formExternalTimeout,
            onChange: (event) => setFormExternalTimeout(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalEmbedBase,
          h('input', {
            style: styles.input,
            type: 'url',
            value: formEmbedBase,
            placeholder: t.externalSameAs,
            onChange: (event) => setFormEmbedBase(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalEmbedModel,
          h('input', {
            style: styles.input,
            value: formEmbedModel,
            placeholder: 'bge-m3 / nomic-embed-text',
            onChange: (event) => setFormEmbedModel(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalRerankBase,
          h('input', {
            style: styles.input,
            type: 'url',
            value: formRerankBase,
            placeholder: t.externalSameAs,
            onChange: (event) => setFormRerankBase(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalRerankModel,
          h('input', {
            style: styles.input,
            value: formRerankModel,
            placeholder: 'qwen3-reranker-0.6b',
            onChange: (event) => setFormRerankModel(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.externalCloudHint),
      h('div', { style: styles.actions },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: externalProbing,
          onClick: testExternal,
        }, externalProbing ? t.externalTesting : t.externalTest),
        externalStatus !== '' ? h('span', { style: styles.hint }, externalStatus) : null),
      h('h3', { style: styles.cardTitle }, t.processingTitle),
      h('p', { style: styles.hint }, t.processingHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeArchive),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formArchiveExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formArchiveExternal ? {} : styles.switchOptionOn) },
          onClick: () => setFormArchiveExternal(false),
        }, t.modeLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formArchiveExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formArchiveExternal ? styles.switchOptionOn : {}) },
          onClick: () => setFormArchiveExternal(true),
        }, t.modeExternal)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeKnowledge),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formKnowledgeExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formKnowledgeExternal ? {} : styles.switchOptionOn) },
          onClick: () => setFormKnowledgeExternal(false),
        }, t.modeLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formKnowledgeExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formKnowledgeExternal ? styles.switchOptionOn : {}) },
          onClick: () => setFormKnowledgeExternal(true),
        }, t.modeExternal)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeContext),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formContextExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formContextExternal ? {} : styles.switchOptionOn) },
          onClick: () => setFormContextExternal(false),
        }, t.modeLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formContextExternal,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formContextExternal ? styles.switchOptionOn : {}) },
          onClick: () => setFormContextExternal(true),
        }, t.modeExternal)),
      h('p', { style: styles.hint }, t.modeHint),
      h('p', { style: styles.hint }, (formArchiveExternal || formKnowledgeExternal || formContextExternal)
        ? t.modeNeedsServer
        : t.modeLocalHint)) : null,
      isSettings && settingsSection === 'skills'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.skillsTitle),
      h('p', { style: styles.hint }, t.skillsHint),
      h('p', { style: styles.hint }, t.skillsToggleHint),
      skillNotice !== null
        ? h('div', {
          className: 'aim-notice',
          style: {
            ...styles.notice,
            color: skillNotice.kind === 'error' ? colors.error : colors.success,
            borderColor: skillNotice.kind === 'error' ? colors.error : colors.success,
          },
        }, skillNotice.text)
        : null,
      h('div', { style: { marginTop: '10px', fontSize: '12px' } },
        h('div', { style: { fontWeight: 600 } }, t.skillsManaged),
        h('div', { style: styles.path }, skillCatalog?.managed ?? '—')),
      h('div', { style: { marginTop: '12px', fontSize: '12px' } },
        h('div', { style: { fontWeight: 600 } }, t.skillsExternal),
        (skillCatalog?.skillDirs ?? []).length === 0
          ? h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, '—')
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '4px' } },
            ...(skillCatalog?.skillDirs ?? []).map((dir) => h('div', {
              key: dir,
              style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
            },
            h('span', { style: { ...styles.path, flex: '1 1 320px' } }, dir),
            h('button', {
              type: 'button', style: styles.button, disabled: skillBusy,
              onClick: () => void unmountSkillRoot(dir),
            }, t.skillsRemove))))),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' } },
        h('input', {
          style: { ...styles.input, flex: '1 1 360px' },
          value: skillRootInput,
          placeholder: t.skillsRootPlaceholder,
          onChange: (event) => setSkillRootInput(event.target.value),
        }),
        h('button', {
          type: 'button', style: styles.primary, disabled: skillBusy,
          onClick: () => void mountSkillRoot(),
        }, t.skillsAddRoot)),
      h('div', { style: { marginTop: '14px', paddingTop: '12px', borderTop: `1px solid ${colors.border}` } },
        h('div', { style: { fontSize: '12px', fontWeight: 600 } }, t.skillsImport),
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '6px' } },
          h('input', {
            style: { ...styles.input, flex: '1 1 360px' },
            value: skillImportSource,
            placeholder: t.skillsImportPlaceholder,
            onChange: (event) => setSkillImportSource(event.target.value),
          }),
          h('input', {
            style: { ...styles.input, flex: '0 1 160px' },
            value: skillImportName,
            placeholder: t.skillsImportName,
            onChange: (event) => setSkillImportName(event.target.value),
          }),
          h('button', {
            type: 'button', style: styles.primary, disabled: skillBusy || skillImportSource.trim() === '',
            onClick: () => void importSkillFromPanel(),
          }, t.skillsImportButton))),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '16px' } },
        h('div', { style: { fontSize: '12px', fontWeight: 600, flex: 1 } },
          `${t.skillsTitle} · ${(skillCatalog?.skills ?? []).filter((skill) => skill.enabled !== false).length}`
          + ` / ${(skillCatalog?.skills ?? []).length}`),
        h('button', {
          type: 'button', style: styles.button, disabled: skillBusy,
          onClick: () => void loadSkills(),
        }, t.skillsReload)),
      (skillCatalog?.skills ?? []).length === 0
        ? h('p', { style: { ...styles.hint, marginTop: '8px' } }, t.skillsEmpty)
        : h('div', { style: { marginTop: '8px' } },
          ...(skillCatalog?.skills ?? []).map((skill) => h('div', {
            key: skill.name,
            style: {
              borderTop: `1px solid ${colors.border}`,
              padding: '10px 0',
              opacity: skill.enabled === false ? 0.55 : 1,
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: '13px' } }, skill.name),
            h('span', { style: { fontSize: '11px', color: colors.secondary } },
              skill.source === 'managed' ? t.skillsSourceManaged : t.skillsSourceExternal),
            h('span', { style: { fontSize: '11px', color: skill.enabled === false ? colors.secondary : colors.success } },
              skill.enabled === false ? t.skillsDisabled : t.skillsEnabled),
            h('span', { style: { fontSize: '11px', color: colors.secondary } },
              `${skill.chars} ${t.skillsChars}`),
            h('span', { style: { flex: 1 } }),
            h('button', {
              type: 'button', style: styles.button, disabled: skillBusy,
              onClick: () => void toggleSkillFromPanel(skill),
            }, skill.enabled === false ? t.skillsEnable : t.skillsDisable),
            h('button', {
              type: 'button', style: styles.button, disabled: skillBusy || skill.enabled === false,
              onClick: () => void readSkillFromPanel(skill.name),
            }, skillRead?.name === skill.name ? t.skillsHide : t.skillsRead),
            skill.source === 'managed'
              ? h('button', {
                type: 'button', style: styles.button, disabled: skillBusy,
                onClick: () => void removeSkillFromPanel(skill.name),
              }, t.skillsRemove)
              : null),
          h('p', { style: { ...styles.hint, margin: '4px 0 0' } }, skill.description || ''),
          skillRead?.name === skill.name
            ? h('div', null,
              h('div', { style: { fontSize: '11px', color: colors.secondary, marginTop: '6px' } },
                t.skillsReadTitle),
              h('pre', {
                style: {
                  whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '360px',
                  overflow: 'auto', fontSize: '12px', background: colors.bg2,
                  border: `1px solid ${colors.border}`, borderRadius: '8px', padding: '10px',
                },
              }, skillRead.body),
              (skillRead.resources ?? []).length > 0
                ? h('p', { style: { ...styles.hint, margin: '4px 0 0' } },
                  (skillRead.resources ?? []).join(' · '))
                : null)
            : null))))
      : null,
      isSettings && settingsSection === 'network'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.networkTitle),
      h('p', { style: styles.hint }, t.networkHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.networkEnable),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formNetworkEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formNetworkEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormNetworkEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formNetworkEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formNetworkEnabled ? {} : styles.switchOptionOn) },
          onClick: () => setFormNetworkEnabled(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.networkAuto),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formNetworkAuto,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formNetworkAuto ? styles.switchOptionOn : {}) },
          onClick: () => setFormNetworkAuto(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formNetworkAuto,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formNetworkAuto ? styles.switchOptionOn : {}) },
          onClick: () => setFormNetworkAuto(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.networkAutoHint),
      formNetworkAuto
        ? h('label', { style: styles.label },
          t.networkAutoInterval,
          h('input', {
            style: styles.input, type: 'number', min: 1, max: 1440,
            value: formNetworkAutoInterval,
            onChange: (event) => setFormNetworkAutoInterval(event.target.value),
          }))
        : null,
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.networkRole,
          h('select', {
            style: styles.input,
            value: formNetworkRole,
            onChange: (event) => setFormNetworkRole(event.target.value),
          },
          h('option', { value: 'host' }, t.networkHost),
          h('option', { value: 'peer' }, t.networkPeer))),
        h('label', { style: styles.label },
          t.networkGroup,
          h('input', {
            style: styles.input,
            value: formNetworkGroup,
            placeholder: 'project-group',
            onChange: (event) => setFormNetworkGroup(event.target.value),
          }))),
      h('label', { style: styles.label },
        t.networkRemote,
        h('input', {
          style: styles.input,
          value: formNetworkRemote,
          placeholder: 'ssh://user@host/path/to/memory.git',
          onChange: (event) => setFormNetworkRemote(event.target.value),
        })),
      h('div', { style: styles.label },
        t.networkPaths,
        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          ...[
            ['knowledge', t.networkPathKnowledge],
            ['user', t.networkPathUser],
            ['archive', t.networkPathArchive],
            ['decisions', t.networkPathDecisions],
            ['snapshots', t.networkPathSnapshots],
            ['staging', t.networkPathStaging],
            ['contexts', t.networkPathContexts],
            ['sessions', t.networkPathSessions],
          ].map(([id, label]) => h('label', {
            key: id,
            style: { display: 'inline-flex', gap: '4px', alignItems: 'center', fontSize: '12px' },
          },
          h('input', {
            type: 'checkbox',
            checked: formNetworkPaths.includes(id),
            onChange: () => toggleNetworkPath(id),
          }), label)))),
      h('div', { style: styles.logBar },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.primary,
          disabled: networkBusy,
          onClick: saveNetwork,
        }, t.networkSave),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('init'),
        }, t.networkInit),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('commit'),
        }, t.networkCommit),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('push'),
        }, t.networkUpload),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('pull'),
        }, t.networkPull),
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: networkBusy || !formNetworkEnabled,
          onClick: () => runNetwork('scan'),
        }, t.networkScan)),
      networkStatus
        ? h('p', { style: styles.hint },
          networkStatus.error
            ? networkStatus.error
            : `${t.networkStatus}: ${networkStatus.initialized ? (networkStatus.branch || 'git') : t.networkNoRepo}`
              + (networkStatus.dirty > 0 ? `｜${t.networkDirty.replace('{n}', String(networkStatus.dirty))}` : `｜${t.networkClean}`)
              + (networkStatus.ahead > 0 ? `｜${t.networkAhead} ${networkStatus.ahead}` : '')
              + (networkStatus.behind > 0 ? `｜${t.networkBehind} ${networkStatus.behind}` : '')
              + (networkStatus.lastCommit ? `｜${networkStatus.lastCommit.hash} ${networkStatus.lastCommit.subject}` : '')
              + `｜${t.networkAutoLast}：${networkStatus.config?.autoLastAt
                ? `${formatTime(networkStatus.config.autoLastAt)} ${networkStatus.config.autoLastOk === true
                  ? t.networkAutoOk
                  : networkStatus.config.autoLastOk === false ? t.networkAutoFailed : ''}`
                  + (networkStatus.config.autoLastOk === false && networkStatus.config.autoLastError
                    ? `（${clipPreview(networkStatus.config.autoLastError, 100)}）` : '')
                : t.networkAutoNever}`)
        : null) : null,
      isSettings && settingsSection === 'api'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.apiTitle),
        h('p', { style: styles.hint }, t.apiHint),
        h('p', { style: styles.hint }, t.apiNeedCapability),
        capabilityRow(t.capabilityApiLabel, formCapabilityApi, setFormCapabilityApi),
        cloudNotice
          ? h('p', { style: { ...styles.hint, color: cloudNotice.kind === 'err' ? colors.error : colors.success } }, cloudNotice.text)
          : null,
        cloudProviders.length === 0
          ? h('p', { style: styles.hint }, t.apiEmpty)
          : h('div', { style: { display: 'grid', gap: '8px', margin: '8px 0' } },
            ...cloudProviders.map((row) => h('div', {
              key: row.provider,
              style: { border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '8px 10px' },
            },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
              h('strong', null, `${row.provider} · ${row.display_name}`),
              h('span', { style: styles.hint }, `${row.has_key ? t.apiKeySaved : t.apiKeyMissing}`),
            ),
            h('div', { style: styles.hint }, `${row.api} · ${row.base_url}`),
            h('div', { style: styles.hint }, `模型：${(row.models ?? []).join(', ') || '—'}`),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: { ...styles.button, marginTop: '6px' },
              disabled: cloudBusy,
              onClick: () => removeCloudProvider(row.provider),
            }, t.apiDelete)))),
        h('div', { style: { margin: '12px 0', paddingTop: '10px', borderTop: `1px solid ${colors.border}` } },
          h('h4', { style: { margin: '0 0 6px', fontSize: '13px' } }, t.apiCurrent),
          h('select', {
            style: styles.input,
            value: cloudCurrent ? JSON.stringify([cloudCurrent.provider, cloudCurrent.model]) : '',
            disabled: cloudBusy || cloudModels.length === 0,
            onChange: (event) => {
              try {
                const [provider, model] = JSON.parse(event.target.value);
                if (provider && model) void selectCloudModel(provider, model);
              } catch { /* the empty option */ }
            },
          },
          h('option', { value: '' }, t.apiCurrentHint),
          cloudModels.map((row) => h('option', {
            key: `${row.provider}\u0000${row.model}`,
            value: JSON.stringify([row.provider, row.model]),
          }, `${row.provider} / ${row.model}${row.enabled ? ` · ${t.apiLimitOn}` : ''}`))),
          h('p', { style: styles.hint }, t.apiCurrentHint)),
        h('div', { style: { margin: '12px 0', paddingTop: '10px', borderTop: `1px solid ${colors.border}` } },
          h('h4', { style: { margin: '0 0 6px', fontSize: '13px' } }, t.apiModelLimits),
          h('p', { style: styles.hint }, t.apiModelLimitsHint),
          (() => {
            const rows = cloudModels.filter((row) => cloudProviders.some((provider) => provider.provider === row.provider));
            if (rows.length === 0) return h('p', { style: styles.hint }, t.apiNoModels);
            const active = rows.find((row) => `${row.provider}\u0000${row.model}` === cloudLimitKey) ?? rows[0];
            const activeKey = `${active.provider}\u0000${active.model}`;
            const fields = [
              [t.apiRpm, 'rpm', '50', 'number'],
              [t.apiRpd, 'rpd', '5000', 'text'],
              [t.apiTpm, 'tpm', '2000000 / 2M', 'text'],
              [t.apiTpd, 'tpd', '10000000', 'text'],
              [t.apiItpm, 'itpm', '1000000', 'text'],
              [t.apiOtpm, 'otpm', '200000', 'text'],
              [t.apiConcurrency, 'concurrency', '10', 'number'],
              [t.apiQps, 'qps', '5', 'number'],
              [t.apiContextWindow, 'context_window_override',
                active.context_window > 0 ? String(active.context_window) : '128k', 'text'],
            ];
            const update = (field, value) => setCloudModels((items) => items.map((item) => (
              item.provider === active.provider && item.model === active.model
                ? { ...item, [field]: value } : item
            )));
            return h('div', null,
              h('select', {
                style: styles.input,
                value: activeKey,
                onChange: (event) => setCloudLimitKey(event.target.value),
              },
              rows.map((row) => h('option', {
                key: `${row.provider}\u0000${row.model}`,
                value: `${row.provider}\u0000${row.model}`,
              }, `${row.provider} / ${row.model}${row.enabled ? ` · ${t.apiLimitOn}` : ''}`))),
              h('div', {
                style: { border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '8px 10px', marginTop: '8px' },
              },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                h('strong', null, `${active.provider} / ${active.model}`),
                h('span', { style: styles.hint }, active.enabled ? t.apiLimitOn : t.apiLimitOff)),
              h('div', { style: styles.grid2 },
                ...fields.map(([label, field, placeholder, type]) => h('label', { key: field, style: styles.label }, label,
                  h('input', {
                    style: styles.input,
                    type,
                    inputMode: type === 'number' ? undefined : 'numeric',
                    min: type === 'number' ? 0 : undefined,
                    placeholder,
                    value: active[field] ?? '',
                    onChange: (event) => update(field, event.target.value),
                  })))),
              h('p', { style: styles.hint }, t.apiLimitFieldHint),
              h('p', { style: styles.hint }, t.apiContextWindowHint),
              h('div', { style: { display: 'flex', gap: '8px', marginTop: '6px', flexWrap: 'wrap' } },
                h('button', {
                  type: 'button', className: 'aim-btn', style: styles.button, disabled: cloudBusy,
                  onClick: () => saveCloudLimit(active, {
                    enabled: active.enabled, rpm: active.rpm, rpd: active.rpd, tpm: active.tpm, tpd: active.tpd,
                    itpm: active.itpm, otpm: active.otpm, concurrency: active.concurrency, qps: active.qps,
                    context_window: active.context_window_override ?? 0,
                  }),
                }, t.apiSaveLimit),
                h('button', {
                  type: 'button', className: 'aim-btn',
                  style: { ...styles.button, ...(active.enabled ? {} : styles.primary) }, disabled: cloudBusy,
                  onClick: () => saveCloudLimit(active, {
                    enabled: !active.enabled, rpm: active.rpm, rpd: active.rpd, tpm: active.tpm, tpd: active.tpd,
                    itpm: active.itpm, otpm: active.otpm, concurrency: active.concurrency, qps: active.qps,
                    context_window: active.context_window_override ?? 0,
                  }),
                }, active.enabled ? t.apiDisable : t.apiEnable))));
          })()),
        h('div', { style: styles.grid2 },
          h('label', { style: styles.label }, t.apiProvider,
            h('input', {
              style: styles.input,
              value: cloudDraft.provider,
              placeholder: 'acme-gateway',
              onChange: (event) => setCloudDraft({ ...cloudDraft, provider: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiDisplay,
            h('input', {
              style: styles.input,
              value: cloudDraft.display_name,
              onChange: (event) => setCloudDraft({ ...cloudDraft, display_name: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiBase,
            h('input', {
              style: styles.input,
              value: cloudDraft.base_url,
              placeholder: 'https://gateway.example/v1',
              onChange: (event) => setCloudDraft({ ...cloudDraft, base_url: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiProtocol,
            h('select', {
              style: styles.input,
              value: cloudDraft.api,
              onChange: (event) => setCloudDraft({ ...cloudDraft, api: event.target.value }),
            },
            h('option', { value: 'openai-completions' }, 'OpenAI Chat Completions'),
            h('option', { value: 'openai-responses' }, 'OpenAI Responses'),
            h('option', { value: 'anthropic-messages' }, 'Anthropic Messages'),
            h('option', { value: 'google-generative-ai' }, 'Gemini API'))),
          h('label', { style: styles.label }, t.apiModels,
            h('textarea', {
              style: { ...styles.input, minHeight: '64px' },
              value: cloudDraft.models,
              onChange: (event) => setCloudDraft({ ...cloudDraft, models: event.target.value }),
            })),
          h('label', { style: styles.label }, t.apiKey,
            h('input', {
              style: styles.input,
              type: 'password',
              value: cloudDraft.api_key,
              onChange: (event) => setCloudDraft({ ...cloudDraft, api_key: event.target.value }),
            })),
        ),
        h('p', { style: styles.hint }, `${t.apiProviderHint} ${t.apiBaseHint} ${t.apiModelsHint}`),
        h('div', { style: { display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' } },
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: cloudBusy, onClick: saveCloudProvider,
          }, t.apiSave),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: cloudBusy, onClick: testCloudProvider,
          }, t.apiTest)))
      : null,
      isSettings && settingsSection === 'llama'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.llamaTuneTitle),
        h('p', { style: styles.hint }, t.llamaAdvancedHint),
        h('div', { style: { margin: '2px 0 10px' } },
          h('div', { style: { ...styles.label, marginBottom: '4px' } }, t.engineLifecycle),
          h('div', { style: { display: 'flex', gap: '16px', flexWrap: 'wrap' } },
            [['manual', t.engineLifecycleManual], ['always', t.engineLifecycleAlways],
              ['turn', t.engineLifecycleTurn]].map(([value, label]) => h('label', {
              key: value,
              style: { display: 'inline-flex', gap: '5px', alignItems: 'center', fontSize: '12.5px' },
            },
            h('input', {
              type: 'radio',
              name: 'aimEngineLifecycle',
              value,
              checked: formEngineLifecycle === value,
              onChange: () => setFormEngineLifecycle(value),
            }), label))),
          h('p', { style: { ...styles.hint, margin: '4px 0 0' } },
            formEngineLifecycle === 'manual' ? t.engineLifecycleManualHint
              : formEngineLifecycle === 'always' ? t.engineLifecycleAlwaysHint
                : t.engineLifecycleTurnHint),
          h('p', { style: { ...styles.hint, margin: '2px 0 0' } },
            llamaModels.length > 0 ? t.engineLifecycleDetected : t.engineLifecycleNone),
          h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.engineLifecycleSaveNote)),
        h('div', {
          style: {
            display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))',
            gap: '8px', marginTop: '10px',
          },
        },
        h('label', { style: styles.label }, t.enginePreferredEmbedding,
          h('select', {
            style: styles.input,
            value: formEnginePreferredEmbedding,
            onChange: (event) => setFormEnginePreferredEmbedding(event.target.value),
          }, engineModelOptions('embedding', formEnginePreferredEmbedding))),
        h('label', { style: styles.label }, t.enginePreferredRerank,
          h('select', {
            style: styles.input,
            value: formEnginePreferredRerank,
            onChange: (event) => setFormEnginePreferredRerank(event.target.value),
          }, engineModelOptions('rerank', formEnginePreferredRerank))),
        // Optional: empty keeps local chat off, so an external OpenAI-compatible
        // endpoint (or no rewrite at all) behaves exactly as before.
        h('label', { style: styles.label }, t.enginePreferredChat,
          h('select', {
            style: styles.input,
            value: formEnginePreferredChat,
            onChange: (event) => setFormEnginePreferredChat(event.target.value),
          }, engineModelOptions('chat', formEnginePreferredChat))),
        h('label', { style: styles.label }, t.engineStartCount,
          h('input', {
            style: styles.input, type: 'number', min: 0, max: 20, step: 1,
            value: formEngineStartCount,
            onChange: (event) => setFormEngineStartCount(event.target.value),
          })),
        h('label', { style: styles.label }, t.engineStartupTimeout,
          h('input', {
            style: styles.input, type: 'number', min: 1000, max: 600000, step: 1000,
            value: formEngineStartupTimeout,
            onChange: (event) => setFormEngineStartupTimeout(event.target.value),
          }))),
        h('p', { style: { ...styles.hint, margin: '4px 0 0' } }, t.enginePreferredHint),
        h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.engineStartCountHint),
        h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.engineStartupTimeoutHint),
        h('label', { style: styles.label },
          t.llamaSelectModel,
          h('select', {
            style: styles.input,
            value: llamaModelId,
            onChange: (event) => setLlamaModelId(event.target.value),
          },
          llamaModels.length === 0 ? h('option', { value: '' }, t.llamaNoModels) : null,
          llamaModels.map((model) => h('option', { key: model.id, value: model.id },
            `${model.label}（${model.kind || t.localModelKindUnknown}）`)))),
        llamaSelected
          ? h('div', {
            style: {
              marginTop: '12px', paddingTop: '12px',
              borderTop: '1px solid rgba(128,128,128,0.25)',
            },
          },
          h('h4', { style: styles.cardTitle }, t.llamaAdvancedTitle),
          h('p', { style: { ...styles.hint, margin: '0 0 8px' } },
            `${t.llamaConfigFile}：${llamaSelected.category === 'Loose'
              ? t.llamaConfigFileLoose
              : (llamaSelected.manifest || '—')}`),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))', gap: '8px' } },
            h('label', { style: styles.label }, t.llamaKind,
              h('select', {
                style: styles.input, value: llamaKind,
                onChange: (event) => setLlamaKind(event.target.value),
              },
              h('option', { value: '' }, t.llamaKindAuto),
              ['Embedding', 'Rerank', 'Chat'].map((value) => h('option', { key: value, value }, value)))),
            h('label', { style: styles.label }, t.llamaModelPath,
              h('input', {
                style: styles.input, value: llamaModelPath,
                placeholder: llamaSelected.modelPath || '',
                disabled: llamaSelected.category === 'Loose',
                onChange: (event) => setLlamaModelPath(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaCtx,
              h('input', {
                style: styles.input, type: 'number', min: 256, max: 131072, step: 256,
                value: llamaCtx, onChange: (event) => setLlamaCtx(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaPort,
              h('input', {
                style: styles.input, type: 'number', min: 0, max: 65535,
                value: llamaPort, onChange: (event) => setLlamaPort(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaPooling,
              h('select', {
                style: styles.input, value: llamaPooling,
                onChange: (event) => setLlamaPooling(event.target.value),
              },
              h('option', { value: '' }, '—'),
              ['cls', 'mean', 'last', 'none', 'rank'].map((value) => h('option', { key: value, value }, value)))),
            h('label', { style: styles.label }, t.llamaTimeout,
              h('input', {
                style: styles.input, type: 'number', min: 1000, max: 600000, step: 1000,
                value: llamaTimeout, onChange: (event) => setLlamaTimeout(event.target.value),
              })),
            h('label', { style: styles.label }, t.llamaBinary,
              h('input', {
                style: styles.input, value: llamaBinary,
                placeholder: 'llama-server',
                onChange: (event) => setLlamaBinary(event.target.value),
              })),
            h('label', { style: { ...styles.label, gridColumn: '1 / -1' } }, t.llamaExtra,
              h('textarea', {
                style: { ...styles.input, minHeight: '62px', resize: 'vertical', fontFamily: 'ui-monospace, Consolas, monospace' },
                value: llamaExtra, onChange: (event) => setLlamaExtra(event.target.value),
              }))),
          h('p', { style: { ...styles.hint, margin: '6px 0 0' } }, t.llamaPoolingHint),
          h('p', { style: { ...styles.hint, margin: '6px 0 0' } }, t.llamaModelPathHint),
          h('p', { style: { ...styles.hint, margin: '2px 0 0' } }, t.llamaRestartHint))
          : null,
        h('div', { style: { display: 'flex', gap: '7px', flexWrap: 'wrap', marginTop: '9px', alignItems: 'center' } },
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: !llamaSelected || localModelBusy === llamaSelected.id,
            onClick: saveLlamaConfig,
          }, t.llamaSave),
          llamaSelected?.runnable
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: localModelBusy === llamaSelected.id,
              onClick: () => startLlamaModel(),
            }, t.llamaStart)
            : null,
          llamaSelected && (data?.localEngines ?? []).some((engine) => engine.id === llamaSelected.id)
            ? h('button', {
              type: 'button', className: 'aim-btn', style: styles.button,
              disabled: localModelBusy === llamaSelected.id,
              onClick: () => stopLlamaModel(),
            }, t.llamaStop)
            : null,
          h('span', { style: { ...styles.hint, marginLeft: 'auto' } },
            llamaSelected
              ? `${t.llamaModel}：${llamaSelected.path}`
              : t.llamaNoModels)))
      : null,
      isSettings && settingsSection === 'advanced'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.settingsAdvanced),
      h('p', { style: styles.hint }, t.advancedHint),
      h('div', { style: { ...styles.modeRow, marginTop: '8px' } },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.workerModeTitle),
        h('select', {
          style: { ...styles.input, width: 'auto', minWidth: '260px' },
          value: formWorkerMode,
          onChange: (event) => setFormWorkerMode(event.target.value),
        },
        h('option', { value: 'auto' }, t.workerModeAuto),
        h('option', { value: 'off' }, t.workerModeOff),
        h('option', { value: 'max' }, t.workerModeMax))),
      h('p', { style: styles.hint }, t.workerModeHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.maxContextChars,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 200000, value: formMaxContext, onChange: (event) => setFormMaxContext(event.target.value) })),
        h('label', { style: styles.label },
          t.defaultTopK,
          h('input', { style: styles.input, type: 'number', min: 1, max: 50, value: formTopK, onChange: (event) => setFormTopK(event.target.value) })),
        h('label', { style: styles.label },
          t.maxContentChars,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 200000, value: formMaxContent, onChange: (event) => setFormMaxContent(event.target.value) })),
        h('label', { style: styles.label },
          t.maxSnapshotBytes,
          h('input', { style: styles.input, type: 'number', min: 1024, max: 1000000000, step: 1024, value: formMaxSnapshotBytes, onChange: (event) => setFormMaxSnapshotBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.maxClearTurns,
          h('input', { style: styles.input, type: 'number', min: 1, max: 50, value: formMaxClearTurns, onChange: (event) => setFormMaxClearTurns(event.target.value) })),
        h('label', { style: styles.label },
          t.minClearChars,
          h('input', { style: styles.input, type: 'number', min: 0, max: 20000, value: formMinClearChars, onChange: (event) => setFormMinClearChars(event.target.value) })),
        h('label', { style: styles.label },
          t.maxClearChars,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 1000000, value: formMaxClearChars, onChange: (event) => setFormMaxClearChars(event.target.value) })),
        h('label', { style: styles.label },
          t.autoKnowledgeLimit,
          h('input', { style: styles.input, type: 'number', min: 1, max: 100, value: formAutoKnowledgeLimit, onChange: (event) => setFormAutoKnowledgeLimit(event.target.value) }))),
      // Runtime knobs that shipped only in config.json before: keep them
      // grouped and labelled with their units so the panel matches the code.
      h('h4', { style: { ...styles.cardTitle, marginTop: '14px' } }, t.runtimeTitle),
      h('p', { style: styles.hint }, t.runtimeHint),
      h('p', { style: styles.hint }, t.libraryCacheHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.resetCooldown,
          h('input', { style: styles.input, type: 'number', min: 0, max: 2000, value: formResetCooldown, onChange: (event) => setFormResetCooldown(event.target.value) })),
        h('label', { style: styles.label },
          t.resetsPerTurn,
          h('input', { style: styles.input, type: 'number', min: 0, max: 100, value: formResetsPerTurn, onChange: (event) => setFormResetsPerTurn(event.target.value) })),
        h('label', { style: styles.label },
          t.contextExternalTimeout,
          h('input', { style: styles.input, type: 'number', min: 1000, max: 120000, step: 1000, value: formContextExternalTimeout, onChange: (event) => setFormContextExternalTimeout(event.target.value) })),
        h('label', { style: styles.label },
          t.rawBudgetBytes,
          h('input', { style: styles.input, type: 'number', min: 16384, max: 268435456, step: 16384, value: formRawBudgetBytes, onChange: (event) => setFormRawBudgetBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.libraryCacheBytes,
          h('input', { style: styles.input, type: 'number', min: 1048576, max: 1073741824, step: 1048576, value: formLibraryCacheBytes, onChange: (event) => setFormLibraryCacheBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.libraryCacheMinEntries,
          h('input', { style: styles.input, type: 'number', min: 1, max: 64, step: 1, value: formLibraryCacheMinEntries, onChange: (event) => setFormLibraryCacheMinEntries(event.target.value) })),
        h('label', { style: styles.label },
          t.libraryCacheMinBytes,
          h('input', { style: styles.input, type: 'number', min: 0, max: 268435456, step: 1048576, value: formLibraryCacheMinBytes, onChange: (event) => setFormLibraryCacheMinBytes(event.target.value) })),
        h('label', { style: styles.label },
          t.recencyWeight,
          h('input', { style: styles.input, type: 'number', min: 0, max: 2, step: 0.01, value: formRecencyWeight, onChange: (event) => setFormRecencyWeight(event.target.value) })),
        h('label', { style: styles.label },
          t.recencyGapFill,
          h('input', { style: styles.input, type: 'number', min: 0, max: 10, value: formRecencyGapFill, onChange: (event) => setFormRecencyGapFill(event.target.value) })),
        h('label', { style: styles.label },
          t.bm25K1,
          h('input', { style: styles.input, type: 'number', min: 0.1, max: 3, step: 0.05, value: formBm25K1, onChange: (event) => setFormBm25K1(event.target.value) })),
        h('label', { style: styles.label },
          t.bm25B,
          h('input', { style: styles.input, type: 'number', min: 0, max: 1, step: 0.05, value: formBm25B, onChange: (event) => setFormBm25B(event.target.value) })),
        h('label', { style: styles.label },
          t.ttlLabel,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formTtlDays, onChange: (event) => setFormTtlDays(event.target.value) })),
        h('label', { style: styles.label },
          t.sweepGrace,
          h('input', { style: styles.input, type: 'number', min: 0, max: 365, value: formSweepGrace, onChange: (event) => setFormSweepGrace(event.target.value) })),
        h('label', { style: styles.label },
          t.sweepMax,
          h('input', { style: styles.input, type: 'number', min: 1, max: 5000, value: formSweepMax, onChange: (event) => setFormSweepMax(event.target.value) })),
        h('label', { style: styles.label },
          t.maxExportBytes,
          h('input', { style: styles.input, type: 'number', min: 1048576, max: 1073741824, step: 1048576, value: formMaxExportBytes, onChange: (event) => setFormMaxExportBytes(event.target.value) }))),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.memoryTriggerLabel),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formMemoryTrigger,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMemoryTrigger ? styles.switchOptionOn : {}) },
          onClick: () => setFormMemoryTrigger(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formMemoryTrigger,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formMemoryTrigger ? styles.switchOptionOn : {}) },
          onClick: () => setFormMemoryTrigger(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.redactSecretsLabel),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formRedactSecrets,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formRedactSecrets ? styles.switchOptionOn : {}) },
          onClick: () => setFormRedactSecrets(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formRedactSecrets,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formRedactSecrets ? styles.switchOptionOn : {}) },
          onClick: () => setFormRedactSecrets(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.reviewHighRiskOnly),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formReviewHighRiskOnly,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formReviewHighRiskOnly ? styles.switchOptionOn : {}) },
          onClick: () => setFormReviewHighRiskOnly(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formReviewHighRiskOnly,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formReviewHighRiskOnly ? styles.switchOptionOn : {}) },
          onClick: () => setFormReviewHighRiskOnly(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.autoKnowledge),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formAutoKnowledge,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAutoKnowledge ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoKnowledge(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formAutoKnowledge,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formAutoKnowledge ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoKnowledge(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.knowledgeReviewQueue),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formKnowledgeReviewQueue,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formKnowledgeReviewQueue ? styles.switchOptionOn : {}) },
          onClick: () => setFormKnowledgeReviewQueue(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formKnowledgeReviewQueue,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formKnowledgeReviewQueue ? styles.switchOptionOn : {}) },
          onClick: () => setFormKnowledgeReviewQueue(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.knowledgeReviewQueueHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.autoDecisionLog),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formAutoDecisionLog,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAutoDecisionLog ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoDecisionLog(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formAutoDecisionLog,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formAutoDecisionLog ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoDecisionLog(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.autoDecisionLogHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.requestAnchor),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formRequestAnchor,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formRequestAnchor ? styles.switchOptionOn : {}) },
          onClick: () => setFormRequestAnchor(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formRequestAnchor,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formRequestAnchor ? styles.switchOptionOn : {}) },
          onClick: () => setFormRequestAnchor(false),
        }, t.switchOff)),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.userProfileInject),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': formUserProfileInject,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formUserProfileInject ? styles.switchOptionOn : {}) },
          onClick: () => setFormUserProfileInject(true),
        }, t.switchOn),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': !formUserProfileInject,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formUserProfileInject ? styles.switchOptionOn : {}) },
          onClick: () => setFormUserProfileInject(false),
        }, t.switchOff)),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.userProfileInjectHint),
      formUserProfileInject
        ? h('label', { style: styles.label },
          t.userProfileInjectChars,
          h('input', {
            style: styles.input, type: 'number', min: 0, max: 4000,
            value: formUserProfileChars,
            onChange: (event) => setFormUserProfileChars(event.target.value),
          }))
        : null,
      h('label', { style: styles.label },
        t.userProfileDefaultScope,
        h('select', {
          style: { ...styles.input, width: 'auto', minWidth: '220px' },
          value: formUserProfileDefaultScope === 'shared' ? 'shared' : 'session',
          onChange: (event) => setFormUserProfileDefaultScope(event.target.value === 'shared' ? 'shared' : 'session'),
        },
        h('option', { value: 'session' }, t.userLayerScopeSession),
        h('option', { value: 'shared' }, t.userLayerScopeShared))),
      h('p', { style: { ...styles.hint, marginTop: '-4px' } }, t.userProfileDefaultScopeHint),
      h('h4', { style: { ...styles.cardTitle, marginTop: '14px' } }, t.retentionTitle),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.stagingRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formStagingRetention, onChange: (event) => setFormStagingRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.contextRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formContextRetention, onChange: (event) => setFormContextRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.decisionRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formDecisionRetention, onChange: (event) => setFormDecisionRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.autoDecisionRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formAutoDecisionRetention, onChange: (event) => setFormAutoDecisionRetention(event.target.value) })),
        h('label', { style: styles.label },
          t.backupRetentionDays,
          h('input', { style: styles.input, type: 'number', min: 0, max: 3650, value: formBackupRetention, onChange: (event) => setFormBackupRetention(event.target.value) }))),
      h('p', { style: styles.hint }, t.retentionNever),
      h('p', { style: styles.hint },
        `${t.storageUsed}: ${formatBytes(data?.storage?.totalBytes ?? 0)}｜`
          + `${t.storageContexts}: ${counts.contexts ?? 0} 个 / ${formatBytes(data?.sessionStorage?.bytes?.contexts ?? data?.storage?.bytes?.contexts ?? 0)}｜`
          + `${t.tabDecisions}: ${counts.decisions ?? 0} 个 / ${formatBytes(data?.sessionStorage?.bytes?.decisions ?? data?.storage?.bytes?.decisions ?? 0)}`
          + `｜${t.storageBackups}: ${formatBytes(data?.storage?.bytes?.backups ?? 0)}`),
      h('div', { style: { display: 'flex', gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' } },
        h('button', {
          type: 'button', className: 'aim-btn', style: styles.button,
          disabled: retentionBusy, onClick: runRetentionCleanup,
        }, retentionBusy ? t.retentionCleaning : t.retentionCleanup))) : null,
      isSettings && settingsSection === 'injection'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.settingsInjection),
      // Hot-layer prefetch. Same switch shape as the snapshot row so the
      // panel reads consistently; the byte budget is edited in MiB.
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.prefetchTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formPrefetchEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formPrefetchEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormPrefetchEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formPrefetchEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formPrefetchEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormPrefetchEnabled(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.prefetchHint),
      formPrefetchEnabled
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '200px' } },
            t.prefetchDocs,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 500,
              value: formPrefetchDocs,
              onChange: (event) => setFormPrefetchDocs(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '200px' } },
            t.prefetchContexts,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 20,
              value: formPrefetchContexts,
              onChange: (event) => setFormPrefetchContexts(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.prefetchMiB,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 256,
              value: formPrefetchMiB,
              onChange: (event) => setFormPrefetchMiB(event.target.value),
            })))
        : null,
      // Deterministic read triggers: each one is an on/off choice plus one
      // shared per-injection budget, so a trigger can never flood a turn.
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.triggerTitle)),
      h('p', { style: styles.hint }, t.triggerHint),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('label', { style: { ...styles.label, maxWidth: '200px' } },
          t.triggerCue,
          h('select', {
            style: styles.input,
            value: formTriggerCue ? 'on' : 'off',
            onChange: (event) => setFormTriggerCue(event.target.value === 'on'),
          },
          h('option', { value: 'on' }, t.switchOn),
          h('option', { value: 'off' }, t.switchOff))),
        h('label', { style: { ...styles.label, maxWidth: '200px' } },
          t.triggerError,
          h('select', {
            style: styles.input,
            value: formTriggerError ? 'on' : 'off',
            onChange: (event) => setFormTriggerError(event.target.value === 'on'),
          },
          h('option', { value: 'on' }, t.switchOn),
          h('option', { value: 'off' }, t.switchOff))),
        h('label', { style: { ...styles.label, maxWidth: '200px' } },
          t.triggerWrite,
          h('select', {
            style: styles.input,
            value: formTriggerWrite ? 'on' : 'off',
            onChange: (event) => setFormTriggerWrite(event.target.value === 'on'),
          },
          h('option', { value: 'on' }, t.switchOn),
          h('option', { value: 'off' }, t.switchOff)))),
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('label', { style: { ...styles.label, maxWidth: '220px' } },
          t.triggerMaxHits,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 5,
            value: formTriggerMaxHits,
            onChange: (event) => setFormTriggerMaxHits(event.target.value),
          })),
        h('label', { style: { ...styles.label, maxWidth: '240px' } },
          t.triggerBudget,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 160,
            max: 2000,
            step: 40,
            value: formTriggerBudget,
            onChange: (event) => setFormTriggerBudget(event.target.value),
          }))),
      ) : null,
      isSettings && settingsSection === 'tools'
      ? h('section', { style: styles.card },
        h('h3', { style: styles.cardTitle }, t.settingsTools),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: styles.modeRow },
          h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.modeToolsMode),
          h('select', {
            style: { ...styles.input, maxWidth: '260px' },
            value: formToolsMode,
            onChange: (event) => setFormToolsMode(event.target.value),
          },
          h('option', { value: 'core' }, t.modeToolsCore),
          h('option', { value: 'full' }, t.modeToolsFull))),
        h('p', { style: styles.hint }, t.modeToolsHint),
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '6px' } },
          ...(Array.isArray(data?.toolNames) ? data.toolNames : []).map((name) => {
            const base = Array.isArray(formEnabledTools)
              ? formEnabledTools
              : (formToolsMode === 'full'
                ? (Array.isArray(data?.toolNames) ? data.toolNames : [])
                : (Array.isArray(data?.coreToolNames) ? data.coreToolNames : []));
            const featureOff = Array.isArray(formDisabledFeatures) && formDisabledFeatures.includes(name);
            const modelActive = !featureOff && base.includes(name);
            const core = Array.isArray(data?.coreToolNames) && data.coreToolNames.includes(name);
            return h('div', {
              key: name,
              style: {
                display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
                padding: '4px 6px', borderRadius: '6px',
                border: '1px solid rgba(127,127,127,0.22)',
                opacity: featureOff ? 0.62 : 1,
              },
            },
            h('span', { style: { flex: '1 1 150px', fontSize: '12.5px' }, title: core ? t.modeToolsCoreBadge : t.modeToolsFullBadge }, name),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              'aria-pressed': modelActive,
              title: t.modeToolModelHint,
              disabled: featureOff,
              style: {
                ...styles.button,
                ...(modelActive ? styles.primary : {}),
                opacity: featureOff ? 0.45 : 1,
                fontSize: '12px',
                padding: '3px 8px',
              },
              onClick: () => setFormEnabledTools((current) => {
                const modelBase = Array.isArray(current)
                  ? current
                  : (formToolsMode === 'full'
                    ? (Array.isArray(data?.toolNames) ? data.toolNames : [])
                    : (Array.isArray(data?.coreToolNames) ? data.coreToolNames : []));
                if (modelBase.includes(name)) return modelBase.filter((value) => value !== name);
                return [...modelBase, name];
              }),
            }, `${modelActive ? '✓ ' : ''}${t.modeToolModel}`),
            h('button', {
              type: 'button',
              className: 'aim-btn',
              'aria-pressed': !featureOff,
              title: t.modeToolFeatureHint,
              style: {
                ...styles.button,
                ...(!featureOff ? styles.primary : {}),
                fontSize: '12px',
                padding: '3px 8px',
              },
              onClick: () => setFormDisabledFeatures((current) => {
                const list = Array.isArray(current) ? current : [];
                return list.includes(name)
                  ? list.filter((value) => value !== name)
                  : [...list, name];
              }),
            }, `${!featureOff ? '✓ ' : ''}${t.modeToolFeature}`));
          })),
        h('div', { style: { ...styles.actions, marginTop: '6px' } },
          h('span', { style: styles.meta },
            Array.isArray(formEnabledTools)
              ? t.modeToolsCustom : t.modeToolsDefault),
          Array.isArray(formDisabledFeatures) && formDisabledFeatures.length > 0
            ? h('span', { style: styles.meta }, `${t.modeToolsFeatureOff}：${formDisabledFeatures.join('、')}`)
            : null,
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: formEnabledTools === null && (!Array.isArray(formDisabledFeatures) || formDisabledFeatures.length === 0),
            onClick: () => {
              setFormEnabledTools(null);
              setFormDisabledFeatures([]);
            },
          }, t.modeToolsReset))),
      ) : null,
      isSettings && settingsSection === 'general'
      ? h('section', { style: styles.card },
      h('h3', { style: styles.cardTitle }, t.storageSettings),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.autoMode),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formMode === 'auto',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMode === 'auto' ? styles.switchOptionOn : {}) },
          onClick: () => setFormMode('auto'),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formMode === 'manual',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMode === 'manual' ? styles.switchOptionOn : {}) },
          onClick: () => setFormMode('manual'),
        }, t.switchOff)),
      h('p', { style: styles.hint }, formMode === 'auto' ? t.modeHintAuto : t.modeHintManual),
      formMode === 'auto'
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.modeRounds,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              value: formRounds,
              onChange: (event) => setFormRounds(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.modeUsage,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              step: 5,
              value: formUsage,
              onChange: (event) => setFormUsage(event.target.value),
            })))
        : null,
      formMode === 'auto'
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '240px' } },
            t.modeMaxTokens,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 2000000,
              step: 1000,
              value: formMaxTokens,
              onChange: (event) => setFormMaxTokens(event.target.value),
            })),
          null)
        : null,
      h('p', { style: styles.hint }, t.modeBudgetHint),
      h('p', { style: styles.budgetNote }, t.modeBudgetNote),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.snapshotTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formAutoSnapshot,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAutoSnapshot ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoSnapshot(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formAutoSnapshot,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formAutoSnapshot ? styles.switchOptionOn : {}) },
          onClick: () => setFormAutoSnapshot(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.snapshotHint),
      formAutoSnapshot
        ? h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.snapshotEvery,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              value: formSnapshotEvery,
              onChange: (event) => setFormSnapshotEvery(event.target.value),
            })),
          h('label', { style: { ...styles.label, maxWidth: '220px' } },
            t.snapshotMax,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 200,
              value: formSnapshotMax,
              onChange: (event) => setFormSnapshotMax(event.target.value),
            })))
        : null,
      h('p', { style: styles.hint }, t.storageBase),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.storageSqlTitle),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formStorage === 'sqlite',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formStorage === 'sqlite' ? styles.switchOptionOn : {}) },
          onClick: () => setFormStorage('sqlite'),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formStorage === 'json',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formStorage === 'json' ? styles.switchOptionOn : {}) },
          onClick: () => setFormStorage('json'),
        }, t.switchOff)),
      h('p', { style: styles.hint }, formStorage === 'sqlite' ? t.storageSqlOn : t.storageSqlOff),
      formStorage === 'sqlite' && data?.knowledgeStorage?.sqliteAvailable === false
        ? h('p', { style: styles.hint }, t.storageSqliteUnavailable)
        : null,
      formStorage === 'sqlite'
      && data?.knowledgeStorage?.sqliteAvailable !== false
      && data?.knowledgeStorage?.fts5Available === false
        ? h('p', { style: styles.hint }, t.storageFts5Unavailable)
        : null,
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.defaultPublic),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formDefaultPublic,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formDefaultPublic ? styles.switchOptionOn : {}) },
          onClick: () => setFormDefaultPublic(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formDefaultPublic,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formDefaultPublic ? styles.switchOptionOn : {}) },
          onClick: () => setFormDefaultPublic(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.defaultPublicHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.clearingTopic),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formTopical,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formTopical ? styles.switchOptionOn : {}) },
          onClick: () => setFormTopical(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formTopical,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formTopical ? styles.switchOptionOn : {}) },
          onClick: () => setFormTopical(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.clearingHint),
      formTopical
        ? h('div', { style: styles.grid2 },
          h('label', { style: styles.label },
            t.clearingThreshold,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0.01,
              max: 0.95,
              step: 0.01,
              value: formThreshold,
              onChange: (event) => setFormThreshold(event.target.value),
            })),
          h('label', { style: styles.label },
            t.clearingKeep,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 20,
              value: formKeepRecent,
              onChange: (event) => setFormKeepRecent(event.target.value),
            })),
          h('label', { style: styles.label },
            t.clearingKeepSteps,
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 20,
              value: formKeepSteps,
              onChange: (event) => setFormKeepSteps(event.target.value),
            })))
        : null,
      h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
        h('label', { style: { ...styles.label, maxWidth: '220px' } },
          t.restoreBudget,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1000,
            max: 100000,
            step: 1000,
            value: formRestoreMax,
            onChange: (event) => setFormRestoreMax(event.target.value),
          })),
        h('label', { style: { ...styles.label, maxWidth: '260px' } },
          t.restoreReasoning,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 0,
            max: 20000,
            step: 200,
            value: formRestoreReasoning,
            onChange: (event) => setFormRestoreReasoning(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.restoreReasoningHint),
      h('p', { style: styles.hint }, t.storageHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.fixedPath,
          h('input', {
            style: styles.input,
            value: formRoot,
            placeholder: 'D:\\ai\\工作区\\ai-for-memory-data',
            onChange: (event) => setFormRoot(event.target.value),
          })),
        h('label', { style: styles.label },
          t.dirName,
          h('input', {
            style: styles.input,
            value: formDir,
            onChange: (event) => setFormDir(event.target.value),
          }))),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h4', { style: { ...styles.cardTitle, margin: '0 0 6px' } }, t.storageBackendTitle),
      h('p', { style: styles.hint }, t.storageBackendHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.storageBackendLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formStorageBackend !== 'network',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formStorageBackend !== 'network' ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormStorageBackend('local'),
        }, t.storageBackendLocal),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formStorageBackend === 'network',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formStorageBackend === 'network' ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormStorageBackend('network'),
        }, t.storageBackendNetwork)),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.networkLockStaleLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 5000,
            max: 600000,
            step: 1000,
            value: formState.formNetworkLockStale,
            onChange: (event) => formState.setFormNetworkLockStale(event.target.value),
          })),
        h('label', { style: styles.label },
          t.networkLockTimeoutLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1000,
            max: 300000,
            step: 1000,
            value: formState.formNetworkLockTimeout,
            onChange: (event) => formState.setFormNetworkLockTimeout(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.networkLockHint)),
      ) : null,
      isSettings && settingsSection === 'mcp'
      ? h('section', { style: styles.card },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h3', { style: styles.cardTitle }, t.mcpTitle),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.mcpEnabledLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formMcpEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMcpEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormMcpEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formMcpEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formMcpEnabled ? styles.switchOptionOn : {}) },
          onClick: () => setFormMcpEnabled(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.mcpHint),
      capabilityRow(t.capabilityMcpLabel, formCapabilityMcp, setFormCapabilityMcp),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.mcpToolsLabel),
        h('button', {
          type: 'button',
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formMcpTools.length === 0 ? styles.switchOptionOn : {}) },
          'aria-pressed': formMcpTools.length === 0,
          onClick: () => setFormMcpTools([]),
        }, t.mcpToolsAll)),
      h('p', { style: styles.hint }, t.mcpToolsHint),
      h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
        ...['aim_roots', 'aim_search', 'aim_remember', 'aim_status', 'aim_context_list', 'aim_context_restore']
          .map((name) => {
            const active = formMcpTools.length === 0 || formMcpTools.includes(name);
            return h('button', {
              key: name,
              type: 'button',
              className: 'aim-btn',
              'aria-pressed': active,
              style: {
                ...styles.button,
                opacity: active ? 1 : 0.55,
              },
              onClick: () => setFormMcpTools((current) => {
                if (current.length === 0) return [name];
                if (current.includes(name)) {
                  const next = current.filter((value) => value !== name);
                  return next.length === 0 ? [] : next;
                }
                return [...current, name];
              }),
            }, name);
          })),
      h('label', { style: styles.label },
        t.mcpUrlLabel,
        h('input', {
          style: styles.input,
          readOnly: true,
          value: mcpUrl,
          onFocus: (event) => event.target.select(),
        })),
      h('label', { style: styles.label },
        t.mcpTokenLabel,
        h('input', {
          style: styles.input,
          type: 'password',
          value: formMcpToken,
          placeholder: mcpHasToken ? t.mcpTokenSaved : t.mcpTokenNone,
          onChange: (event) => setFormMcpToken(event.target.value),
        })),
      mcpTokenFile
        ? h('p', { style: styles.hint }, `${t.mcpTokenAuto}: ${mcpTokenFile}`)
        : null,
      h('div', { style: styles.actions },
        h('button', {
          type: 'button',
          className: 'aim-btn',
          style: styles.button,
          disabled: !formMcpEnabled,
          onClick: rotateMcpToken,
        }, t.mcpRotate))),
      ) : null,
      isSettings && settingsSection === 'externalApi'
      ? h('section', { style: styles.card },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h3', { style: styles.cardTitle }, t.externalApiTitle),
      h('p', { style: styles.hint }, t.externalApiHint),
      capabilityRow(t.capabilityExternalApiLabel, formState.formCapabilityExternalApi, formState.setFormCapabilityExternalApi),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.externalApiEnabledLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formExternalApiEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formExternalApiEnabled ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiEnabled(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formState.formExternalApiEnabled,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formState.formExternalApiEnabled ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiEnabled(false),
        }, t.switchOff)),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalApiHostLabel,
          h('input', {
            style: styles.input,
            value: formState.formExternalApiHost,
            placeholder: '127.0.0.1',
            onChange: (event) => formState.setFormExternalApiHost(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalApiPortLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 65535,
            value: formState.formExternalApiPort,
            onChange: (event) => formState.setFormExternalApiPort(event.target.value),
          }))),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.externalApiAllowRemoteLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formExternalApiAllowRemote,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formExternalApiAllowRemote ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowRemote(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formState.formExternalApiAllowRemote,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formState.formExternalApiAllowRemote ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowRemote(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.externalApiAllowRemoteHint),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.externalApiAllowWritesLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formState.formExternalApiAllowWrites,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formState.formExternalApiAllowWrites ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowWrites(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': !formState.formExternalApiAllowWrites,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(!formState.formExternalApiAllowWrites ? styles.switchOptionOn : {}) },
          onClick: () => formState.setFormExternalApiAllowWrites(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.externalApiAllowWritesHint),
      h('label', { style: styles.label },
        t.externalApiTokenLabel,
        h('input', {
          style: styles.input,
          type: 'password',
          value: formState.formExternalApiToken,
          placeholder: t.externalApiTokenPlaceholder,
          onChange: (event) => formState.setFormExternalApiToken(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiTokenHint)),
      h('label', { style: styles.label },
        t.externalApiReadTokenLabel,
        h('input', {
          style: styles.input,
          type: 'password',
          value: formState.formExternalApiReadToken,
          placeholder: t.externalApiReadTokenPlaceholder,
          onChange: (event) => formState.setFormExternalApiReadToken(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiReadTokenHint),
      h('label', { style: styles.label },
        t.externalApiAllowedRootsLabel,
        h('textarea', {
          style: { ...styles.input, minHeight: '64px' },
          value: formState.formExternalApiAllowedRoots,
          onChange: (event) => formState.setFormExternalApiAllowedRoots(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiAllowedRootsHint),
      h('label', { style: styles.label },
        t.externalApiReadRootsLabel,
        h('textarea', {
          style: { ...styles.input, minHeight: '64px' },
          value: formState.formExternalApiReadRoots,
          onChange: (event) => formState.setFormExternalApiReadRoots(event.target.value),
        })),
      h('p', { style: styles.hint }, t.externalApiReadRootsHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalApiCategoryLabel,
          h('input', {
            style: styles.input,
            value: formState.formExternalApiCategory,
            placeholder: 'project_facts',
            onChange: (event) => formState.setFormExternalApiCategory(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalApiReadCategoryLabel,
          h('input', {
            style: styles.input,
            value: formState.formExternalApiReadCategory,
            placeholder: t.externalApiReadCategoryPlaceholder,
            onChange: (event) => formState.setFormExternalApiReadCategory(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.externalApiCategoryHint),
      h('p', { style: styles.hint }, t.externalApiReadCategoryHint),
      h('div', { style: styles.grid2 },
        h('label', { style: styles.label },
          t.externalApiMaxTopKLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 50,
            value: formState.formExternalApiMaxTopK,
            onChange: (event) => formState.setFormExternalApiMaxTopK(event.target.value),
          })),
        h('label', { style: styles.label },
          t.externalApiReadMaxTopKLabel,
          h('input', {
            style: styles.input,
            type: 'number',
            min: 1,
            max: 50,
            value: formState.formExternalApiReadMaxTopK,
            onChange: (event) => formState.setFormExternalApiReadMaxTopK(event.target.value),
          }))),
      h('p', { style: styles.hint }, t.externalApiMaxTopKHint),
      ) : null,
      isSettings && settingsSection === 'capabilities'
      ? h('section', { style: styles.card },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      h('h3', { style: styles.cardTitle }, t.capabilityTitle),
      h('p', { style: styles.hint }, t.capabilityHint),
      ...[
        [t.capabilityExportLabel, formCapabilityExport, setFormCapabilityExport],
        [t.capabilityForgetLabel, formCapabilityForget, setFormCapabilityForget],
        [t.capabilityRepairLabel, formCapabilityRepair, setFormCapabilityRepair],
      ].map(([label, value, setter], index) => h('div', { key: `capability-${index}`, style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, label),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': value === true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(value === true ? styles.switchOptionOn : {}) },
          onClick: () => setter(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': value !== true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(value !== true ? styles.switchOptionOn : {}) },
          onClick: () => setter(false),
        }, t.switchOff)))),
      h('div', { style: styles.modeRow },
        h('span', { style: { fontSize: '13px', fontWeight: 600 } }, t.allowLocalValidatorWriteLabel),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formAllowLocalValidatorWrite === true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAllowLocalValidatorWrite === true ? styles.switchOptionOn : {}) },
          onClick: () => setFormAllowLocalValidatorWrite(true),
        }, t.switchOn),
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': formAllowLocalValidatorWrite !== true,
          className: 'aim-switch',
          style: { ...styles.switchOption, ...(formAllowLocalValidatorWrite !== true ? styles.switchOptionOn : {}) },
          onClick: () => setFormAllowLocalValidatorWrite(false),
        }, t.switchOff)),
      h('p', { style: styles.hint }, t.allowLocalValidatorWriteHint)) : null)
    );
  }

        return { LayersView, OverviewView, DiagnosticsView, SettingsView };
      },
    };
  },
});
