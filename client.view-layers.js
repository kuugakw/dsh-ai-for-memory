/**
 * AI for Memory — panel layers view.
 *
 * A package-local chunk of client.js. Dashboard locals arrive through props;
 * only the stable UI helpers come from create(deps).
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.view-layers.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelViewDeps} */ deps) {
        const { Empty, EntryRow, LogRow, React, badgeStyle, callApi, clipPreview, colors, currentPanelSessionId, formatBytes, formatTime, h, provenanceLabel, styles, t } = deps;

function LayersView(/** @type {any} */ props) {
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
      knowledgePage,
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
      readOnlyConversation,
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
      setKnowledgePage,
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
    const writeBlocked = (/** @type {any} */ row) => readOnlyConversation
      || Boolean(row && row.session_scope !== 'shared' && row.session_owned === false);
    const [userShareDraft, setUserShareDraft] = React.useState(null);
    const [pendingEdit, setPendingEdit] = React.useState({ id: '', text: '' });
    const [snapshotImportPath, setSnapshotImportPath] = React.useState('');
    const [snapshotImportBusy, setSnapshotImportBusy] = React.useState('');
    const [snapshotImportStrategy, setSnapshotImportStrategy] = React.useState('skip');
    const importSnapshotFile = async (/** @type {any} */ apply) => {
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
        setNotice({ kind: 'err', text: `${t.importFailed}: ${String(/** @type {any} */ (importError)?.message ?? importError)}` });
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
          ...rows.slice(0, listLimit).map((/** @type {any} */ row) => {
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
        : h('div', { style: styles.list }, groups.map((/** @type {any} */ group) => {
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
                  : entries.slice(0, listLimit).map((/** @type {any} */ row) => {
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
            onChange: (/** @type {any} */ event) => setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, left: event.target.value, result: null })),
          },
          h('option', { value: '' }, t.diagCompareLeft),
          rows.map((/** @type {any} */ row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('select', {
            style: styles.input,
            value: snapshotCompare.right,
            onChange: (/** @type {any} */ event) => setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, right: event.target.value, result: null })),
          },
          h('option', { value: '' }, t.diagCompareRight),
          rows.map((/** @type {any} */ row) => h('option', { key: row.snapshot_id, value: row.snapshot_id }, row.snapshot_id))),
          h('button', {
            type: 'button',
            className: 'aim-btn',
            style: styles.button,
            disabled: snapshotCompare.left === '' || snapshotCompare.right === '',
            onClick: async () => {
              try {
                const leftRow = rows.find((/** @type {any} */ item) => item.snapshot_id === snapshotCompare.left);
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
                setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, result, error: '' }));
              } catch (compareError) {
                setSnapshotCompare((/** @type {any} */ prev) => ({
                  ...prev,
                  result: null,
                  error: String(/** @type {any} */ (compareError)?.message ?? compareError),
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
            ...rows.slice(0, listLimit).map((/** @type {any} */ row) => {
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
                    onClick: (/** @type {any} */ event) => {
                      event.stopPropagation();
                      void restoreSnapshotRow(row);
                    },
                  }, toolBusy === `snapshot:${row.snapshot_id}` ? '…' : t.snapshotRestore),
                  h('button', {
                    type: 'button',
                    className: 'aim-btn',
                    style: { ...styles.button, padding: '2px 8px', fontSize: '11.5px' },
                    onClick: (/** @type {any} */ event) => {
                      event.stopPropagation();
                      setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, left: prev.left || row.snapshot_id, right: prev.right || '', result: null }));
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
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        void callApi('/reveal', {
                          method: 'POST',
                          body: { root: selectedRoot, scope: 'session', session: row.session_key || panelSession, kind: 'snapshot', id: row.snapshot_id },
                        }).catch((/** @type {any} */ openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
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
                      onClick: (/** @type {any} */ event) => event.stopPropagation(),
                    }, t.diagDownload)),
                  h('div', { key: 'actions', style: { display: 'flex', gap: '6px', flexWrap: 'wrap' } },
                    h('button', {
                      key: 'restore',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: toolBusy === `snapshot:${row.snapshot_id}`,
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        void restoreSnapshotRow(row);
                      },
                    }, toolBusy === `snapshot:${row.snapshot_id}` ? '…' : t.snapshotRestore),
                    h('button', {
                      key: 'compare-set',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        setSnapshotCompare((/** @type {any} */ prev) => ({ ...prev, left: row.snapshot_id, right: prev.right || '', result: null }));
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
            onChange: (/** @type {any} */ event) => setQuery(event.target.value),
            onKeyDown: (/** @type {any} */ event) => {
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
            onClick: () => setExportOpen((/** @type {any} */ current) => !current),
          }, exportOpen ? t.exportClose : t.exportButton),
          h('a', {
            href: data?.capabilityExport === true ? snapshotHref() : '#',
            title: t.exportSnapshotHint,
            className: 'aim-btn',
            style: { ...styles.button, textDecoration: 'none' },
            onClick: (/** @type {any} */ event) => {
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
          onChange: (/** @type {any} */ event) => setSnapshotImportPath(event.target.value),
        }),
        h('select', {
          style: { ...styles.input, width: 'auto' },
          value: snapshotImportStrategy,
          onChange: (/** @type {any} */ event) => setSnapshotImportStrategy(event.target.value === 'overwrite' ? 'overwrite' : 'skip'),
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
            onChange: (/** @type {any} */ event) => {
              setKnowledgeCategory(event.target.value);
              setKnowledgePage(0);
            },
          },
          h('option', { value: 'all' }, `${t.filterCategory}: ${t.all}`),
          knowledgeCategories.map((/** @type {any} */ category) => h('option', { key: category, value: category }, category))),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '130px' }, value: knowledgeSource,
            onChange: (/** @type {any} */ event) => {
              setKnowledgeSource(event.target.value);
              setKnowledgePage(0);
            },
          },
          h('option', { value: 'all' }, `${t.filterSource}: ${t.all}`),
          knowledgeSources.map((/** @type {any} */ source) => h('option', { key: source, value: source }, source))),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '130px' }, value: knowledgeStatus,
            onChange: (/** @type {any} */ event) => {
              setKnowledgeStatus(event.target.value);
              setKnowledgePage(0);
            },
          },
          h('option', { value: 'all' }, `${t.filterStatus}: ${t.all}`),
          h('option', { value: 'unverified' }, t.unverified),
          h('option', { value: 'verified' }, t.verified)),
          h('select', {
            style: { ...styles.input, width: 'auto', minWidth: '140px' }, value: knowledgeSort,
            onChange: (/** @type {any} */ event) => {
              setKnowledgeSort(event.target.value);
              setKnowledgePage(0);
            },
          },
          h('option', { value: 'updated' }, t.sortUpdated),
          h('option', { value: 'confidence' }, t.sortConfidence),
          h('option', { value: 'hits' }, t.sortHits),
          h('option', { value: 'weight' }, t.sortWeight)),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            disabled: knowledge.length === 0,
            onClick: () => setSelectedKnowledge((/** @type {any} */ prev) => {
              const next = new Set(prev);
              const allSelected = knowledge.every((/** @type {any} */ doc) => next.has(knowledgeSelectionKey(doc)));
              for (const doc of knowledge) {
                const key = knowledgeSelectionKey(doc);
                if (allSelected) next.delete(key); else next.add(key);
              }
              return next;
            }),
          }, t.selectAll),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.primary,
            disabled: knowledgeBusy !== '' || selectedKnowledge.size === 0 || readOnlyConversation,
            onClick: verifySelectedKnowledge,
          }, knowledgeBusy === 'verify' ? '…' : `${t.batchVerify} (${selectedKnowledge.size})`),
          h('span', { style: { ...styles.meta, marginLeft: 'auto' } },
            `${t.loadedOf}: ${knowledge.length}/${data?.knowledgeMatchedTotal ?? data?.knowledgeTotal ?? knowledgeRows.length}`
              + (data?.knowledgeLimited
                ? `｜${t.cappedNotice.replace('{n}', String(data?.knowledgeLimit ?? 200))}`
                : '')),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            title: t.prevPage, 'aria-label': t.prevPage,
            disabled: Number(knowledgePage ?? 0) <= 0,
            onClick: () => setKnowledgePage((/** @type {any} */ value) => Math.max(0, Number(value ?? 0) - 1)),
          }, '‹'),
          h('span', { style: styles.meta }, String(Number(knowledgePage ?? 0) + 1)),
          h('button', {
            type: 'button', className: 'aim-btn', style: styles.button,
            title: t.nextPage, 'aria-label': t.nextPage,
            disabled: data?.knowledgeHasMore !== true,
            onClick: () => setKnowledgePage((/** @type {any} */ value) => Number(value ?? 0) + 1),
          }, '›')),
        h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
          h('input', {
            style: { ...styles.input, maxWidth: '520px' },
            placeholder: t.sqlPlaceholder,
            value: sqlQuery,
            onChange: (/** @type {any} */ event) => setSqlQuery(event.target.value),
            onKeyDown: (/** @type {any} */ event) => {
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
          onChange: (/** @type {any} */ event) => setMemoryAction(event.target.value),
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
            onChange: (/** @type {any} */ event) => setMemoryText(event.target.value),
          })
          : null,
        ['snapshot', 'incident'].includes(memoryAction)
          ? h('input', {
            style: { ...styles.input, maxWidth: '220px' },
            placeholder: t.memoryNamePlaceholder,
            value: memoryName,
            onChange: (/** @type {any} */ event) => setMemoryName(event.target.value),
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
                onChange: (/** @type {any} */ event) => setExportFormat(event.target.value),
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
          ...data.knowledgePendingUpdates.slice(0, 5).map((/** @type {any} */ row) => h('div', {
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
              onChange: (/** @type {any} */ event) => setPendingEdit({ id: row.pending_id, text: event.target.value }),
            })
            : h('div', { style: { whiteSpace: 'pre-wrap' } }, clipPreview(row.text, 220)),
          h('div', { style: { opacity: 0.85, marginTop: '2px' } },
            `${row.reason || ''}${row.seen_count ? `｜见过 ${row.seen_count} 次` : ''}`
              + (row.first_seen_at ? `｜首次 ${formatTime(row.first_seen_at)}` : '')),
          (row.conflicts ?? []).length > 0
            ? h('div', { style: { marginTop: '3px', opacity: 0.9 } },
              `⚠ 冲突：${(row.conflicts ?? []).map((/** @type {any} */ item) => item.text ?? item).join(' / ')}`)
            : null,
          row.origin_label ? h('div', { style: { opacity: 0.8 } }, `对话：${row.origin_label}`) : null,
          h('div', { style: { display: 'flex', gap: '6px', marginTop: '5px', flexWrap: 'wrap' } },
            row.kind === 'candidate'
              ? (pendingEdit.id === row.pending_id
                ? h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.primary,
                  disabled: pendingBusy === row.pending_id || pendingEdit.text.trim() === '' || writeBlocked(row),
                  onClick: (/** @type {any} */ event) => {
                    event.stopPropagation();
                    resolvePendingUpdate(row, 'accept', pendingEdit.text);
                  },
                }, pendingBusy === row.pending_id ? '…' : t.pendingEditSave)
                : h('button', {
                  type: 'button',
                  className: 'aim-btn',
                  style: styles.button,
                  disabled: pendingBusy === row.pending_id || writeBlocked(row),
                  onClick: (/** @type {any} */ event) => {
                    event.stopPropagation();
                    setPendingEdit({ id: row.pending_id, text: row.text });
                  },
                }, t.pendingEdit))
              : null,
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.primary,
              disabled: pendingBusy === row.pending_id || writeBlocked(row),
              onClick: (/** @type {any} */ event) => {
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
                onClick: (/** @type {any} */ event) => {
                  event.stopPropagation();
                  setPendingEdit({ id: '', text: '' });
                },
              }, t.pendingCancel)
              : null,
            h('button', {
              type: 'button',
              className: 'aim-btn',
              style: styles.button,
              disabled: pendingBusy === row.pending_id || writeBlocked(row),
              onClick: (/** @type {any} */ event) => {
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
          ...knowledgeConflicts.slice(0, 5).map((/** @type {any} */ row) => h('div', {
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
              `${t.conflictsTarget}: ${(row.conflicts ?? []).map((/** @type {any} */ item) => clipPreview(item.text ?? '', 120)).join(' / ')}`)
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
              onChange: (/** @type {any} */ event) => relationUi.setMethod(event.target.value),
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
              ...relationUi.candidates.slice(0, 10).map((/** @type {any} */ candidate) => h('div', {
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
              onChange: (/** @type {any} */ event) => relationUi.setFrom(event.target.value),
            }),
            h('input', {
              style: { ...styles.input, minWidth: '180px' },
              placeholder: t.relationTo,
              value: relationUi.to,
              onChange: (/** @type {any} */ event) => relationUi.setTo(event.target.value),
            }),
            h('select', {
              style: { ...styles.input, width: 'auto' },
              value: relationUi.type,
              onChange: (/** @type {any} */ event) => relationUi.setType(event.target.value),
            }, ...['related_to', 'part_of', 'depends_on', 'causes', 'contradicts', 'supersedes', 'example_of', 'sibling_of']
              .map((type) => h('option', { key: type, value: type }, type))),
            h('input', {
              style: { ...styles.input, width: '76px' },
              type: 'number', min: 0, max: 1, step: 0.05,
              title: t.relationWeight,
              value: relationUi.weight,
              onChange: (/** @type {any} */ event) => relationUi.setWeight(event.target.value),
            })),
          h('div', { style: styles.actions },
            h('input', {
              style: { ...styles.input, minWidth: '260px', flex: '1 1 260px' },
              placeholder: t.relationEvidence,
              value: relationUi.evidence,
              onChange: (/** @type {any} */ event) => relationUi.setEvidence(event.target.value),
            }),
            h('button', {
              type: 'button', className: 'aim-btn', style: styles.primary,
              disabled: relationUi.busy === 'add',
              onClick: relationUi.add,
            }, t.relationAdd)),
          relationUi.relations.length === 0
            ? h('p', { style: styles.hint }, t.relationsEmpty)
            : h('div', { style: styles.list },
              ...relationUi.relations.slice(0, 12).map((/** @type {any} */ row) => {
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
                      disabled: relationUi.busy === `verify:${relationId}` || writeBlocked(row),
                      onClick: () => void relationUi.verify(row),
                    }, row.verified === true ? t.relationUnverify : t.relationVerify),
                    h('button', {
                      type: 'button', className: 'aim-btn', style: styles.button,
                      disabled: relationUi.busy === `forget:${relationId}` || writeBlocked(row),
                      onClick: () => void relationUi.forget(row),
                    }, t.relationForget)));
              })),
          relationUi.concepts.length > 0
            ? h('div', { style: { marginTop: '8px' } },
              h('div', { style: { fontSize: '12.5px', fontWeight: 600 } }, t.conceptsTitle),
              ...relationUi.concepts.slice(0, 20).map((/** @type {any} */ concept) => h('div', {
                key: `${concept.origin_scope ?? ''}:${concept.origin_key ?? ''}:${concept.id}`,
                style: { display: 'flex', alignItems: 'center', gap: '8px', padding: '4px 0', borderTop: '1px dashed rgba(127,127,127,0.25)' },
              },
              h('span', { style: { fontSize: '12.5px', flex: '1 1 auto' } },
                `${concept.name}${Array.isArray(concept.aliases) && concept.aliases.length > 0 ? `（${concept.aliases.join('/')}）` : ''}`
                  + (concept.description ? `｜${concept.description}` : '')),
              h('button', {
                type: 'button', className: 'aim-btn', style: styles.button,
                disabled: relationUi.busy === `concept:${concept.id}` || writeBlocked(concept),
                onClick: () => void relationUi.forgetConcept(concept),
              }, relationUi.busy === `concept:${concept.id}` ? '…' : t.conceptForget))))
            : h('p', { style: styles.hint }, t.conceptsEmpty),
          h('div', { style: { ...styles.actions, marginTop: '8px' } },
            h('input', {
              style: { ...styles.input, minWidth: '240px', flex: '1 1 240px' },
              placeholder: t.relatedPlaceholder,
              value: relationUi.relatedInput,
              onChange: (/** @type {any} */ event) => relationUi.setRelatedInput(event.target.value),
              onKeyDown: (/** @type {any} */ event) => {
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
              ...relationUi.related.slice(0, 10).map((/** @type {any} */ row) => h('div', {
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
            ...knowledge.slice(0, listLimit).map((/** @type {any} */ doc) => {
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
                  onClick: (/** @type {any} */ event) => event.stopPropagation(),
                  onChange: (/** @type {any} */ event) => setSelectedKnowledge((/** @type {any} */ prev) => {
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
                  doc.watch_stale
                    ? h('span', {
                      key: 'watch-stale',
                      style: { ...badgeStyle('fail'), background: '#fee2e2', color: '#991b1b', borderColor: '#fca5a5' },
                    }, `⚠ ${t.watchStale}`)
                    : null,
                  doc.source ? h('span', { key: 'src', style: badgeStyle('pending') }, doc.source) : null,
                  h('span', { key: 'hits', style: styles.meta }, `${t.diagHits}: ${doc.hits ?? 0}`),
                  h('span', { key: 'weight', style: styles.meta }, `${t.diagWeight}: ${Number(doc.weight ?? 0).toFixed(2)}`),
                  h('span', { key: 'confidence', style: styles.meta },
                    `${t.confidence}: ${Number(doc.confidence ?? 0.8).toFixed(2)}`),
                  Number(doc.revision ?? 1) > 1
                    ? h('span', { key: 'revision', style: badgeStyle('pending') }, `r${doc.revision}`)
                    : null,
                  (doc.tags ?? []).map((/** @type {any} */ tag) => h('span', { key: `tag-${tag}`, style: styles.meta }, `#${tag}`)),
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
                  doc.watch_stale
                    ? h('p', { key: 'watch-hint', style: { ...styles.hint, color: '#991b1b' } },
                      `⚠ ${t.watchStaleHint}`
                      + ([...(doc.watch_changed ?? []), ...(doc.watch_missing ?? [])].length > 0
                        ? `（${[...(doc.watch_changed ?? []), ...(doc.watch_missing ?? [])].slice(0, 4).join('、')}）`
                        : ''))
                    : null,
                  knowledgeEditingId === doc.doc_id
                    ? h('div', {
                      key: 'edit',
                      style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' },
                    },
                    h('input', {
                      style: { ...styles.input, flex: '1 1 320px' },
                      value: knowledgeDraft,
                      onChange: (/** @type {any} */ event) => setKnowledgeDraft(event.target.value),
                    }),
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: verifyingId === doc.doc_id || knowledgeDraft.trim() === '',
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        void editKnowledgeDoc(doc);
                      },
                    }, verifyingId === doc.doc_id ? t.saving : t.knowledgeSaveAndVerify),
                    h('button', {
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        setKnowledgeEditingId('');
                        setKnowledgeDraft('');
                      },
                    }, t.knowledgeCancel))
                    : null,
                  modelClaim && !writeBlocked(doc) && knowledgeEditingId !== doc.doc_id
                    ? h('button', {
                      key: 'edit-btn',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        setKnowledgeEditingId(doc.doc_id);
                        setKnowledgeDraft(doc.text);
                      },
                    }, t.knowledgeEdit)
                    : null,
                  modelClaim && !writeBlocked(doc)
                    ? h('button', {
                      key: 'verify',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.primary,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (/** @type {any} */ event) => {
                        event.stopPropagation();
                        verifyKnowledgeDoc(doc);
                      },
                    }, verifyingId === doc.doc_id ? t.verifying : t.verifyClaim)
                    : null,
                  doc.verified === true && doc.source === 'user-confirmed' && !writeBlocked(doc)
                    ? h('button', {
                      key: 'unverify',
                      type: 'button',
                      className: 'aim-btn',
                      style: styles.button,
                      disabled: verifyingId === doc.doc_id,
                      onClick: (/** @type {any} */ event) => {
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
                    onClick: (/** @type {any} */ event) => {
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
                      }).catch((/** @type {any} */ openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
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
                    onClick: (/** @type {any} */ event) => event.stopPropagation(),
                  }, t.diagDownload),
                  writeBlocked(doc)
                    ? null
                    : h('button', {
                      key: 'delete',
                      type: 'button',
                      className: 'aim-btn',
                      style: {
                        ...styles.button,
                        color: deleteArmed === doc.doc_id ? colors.error : undefined,
                      },
                      onClick: (/** @type {any} */ event) => {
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
      const isRoutine = (/** @type {any} */ row) => row.outcome === 'observed' || row.kind === 'turn-activity';
      const routineRows = rows.filter(isRoutine);
      const riskRows = rows.filter((row) => !isRoutine(row));
      const routineTotal = data?.counts?.decisionsAuto ?? routineRows.length;
      const riskTotal = data?.counts?.decisions ?? riskRows.length;
      const decisionCard = (/** @type {any} */ row) => {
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
      const decisionSection = (/** @type {any} */ label, /** @type {any} */ total, /** @type {any} */ list, /** @type {any} */ emptyText, /** @type {any} */ moreKey) => h('div', { key: `section-${moreKey}` },
        h('p', { style: { ...styles.hint, margin: '0 0 4px', fontWeight: 600 } }, `${label}（${total}）`),
        list.length === 0
          ? h('p', { style: { ...styles.hint, margin: '0 0 8px' } }, emptyText)
          : h('div', { style: styles.list },
            ...list.slice(0, listLimit).map((/** @type {any} */ row) => decisionCard(row)),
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
          ...rows.slice(0, listLimit).map((/** @type {any} */ row) => {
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
                onClick: (/** @type {any} */ event) => {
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
                    onClick: (/** @type {any} */ event) => {
                      event.stopPropagation();
                      void callApi('/reveal', {
                        method: 'POST',
                        body: { root: selectedRoot, scope: rowScope, session: row.session_key || panelSession, kind: 'context', id: row.context_id },
                      }).catch((/** @type {any} */ openError) => setNotice({ kind: 'err', text: String(openError?.message ?? openError) }));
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
                    onClick: (/** @type {any} */ event) => event.stopPropagation(),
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
                    onClick: (/** @type {any} */ event) => event.stopPropagation(),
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
      const viewerLabel = (/** @type {any} */ row) => (typeof conversationName === 'function'
        ? conversationName(row) : (row.label || row.name || row.title || row.key));
      const scopeOf = (/** @type {any} */ row) => (row.scope === 'shared' ? 'shared' : row.scope === 'viewers' ? 'viewers' : 'session');
      content = h('div', null,
        h('p', { style: styles.hint }, t.userLayerHint),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', margin: '4px 0 8px' } },
          h('label', { style: { ...styles.label, flexDirection: 'row', alignItems: 'center', gap: '8px', margin: 0 } },
            t.userLayerDisplayRange,
            h('select', {
              style: { ...styles.input, width: 'auto', minWidth: '180px' },
              value: userLayerView === 'all' ? 'all' : 'visible',
              onChange: (/** @type {any} */ event) => {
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
            ...entries.map((/** @type {any} */ row) => {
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
                        onChange: (/** @type {any} */ event) => {
                          const nextScope = event.target.value;
                          if (nextScope === 'viewers') {
                            setUserShareDraft({ id: row.id, viewers: [...(row.viewers ?? [])] });
                            return;
                          }
                          setUserShareDraft((/** @type {any} */ draft) => (draft?.id === row.id ? null : draft));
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
                                setUserShareDraft((/** @type {any} */ draft) => {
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
                            if (ok) setUserShareDraft((/** @type {any} */ draft) => (draft?.id === row.id ? null : draft));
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

        return { LayersView };
      },
    };
  },
});
