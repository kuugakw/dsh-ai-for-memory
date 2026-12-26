/**
 * AI for Memory — panel skill-library hook.
 *
 * A package-local chunk of client.js. State and callbacks are injected
 * through create(deps); this chunk returns only its own hooks.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks-skills.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelHookDeps} */ deps) {
        const { React, callApi, requestPanelConfirm, t } = deps;

function useSkillLibrary(/** @type {any} */ {
    view,
    tab,
    scope,
    panelSession,
    selectedRoot,
    settingsSection,
    setNotice,
    }) {
    const isSettings = view === 'settings';
    const [skillCatalog, setSkillCatalog] = React.useState(/** @type {any} */ (null));
    const [userLayer, setUserLayer] = React.useState(/** @type {any} */ (null));
    const [userLayerBusy, setUserLayerBusy] = React.useState('');
    const [userLayerView, setUserLayerView] = React.useState('visible');
    const [hitRateDetail, setHitRateDetail] = React.useState(/** @type {any} */ (null));
    const [hitRateBusy, setHitRateBusy] = React.useState(false);
    const [skillBusy, setSkillBusy] = React.useState(false);
    const [skillNotice, setSkillNotice] = React.useState(/** @type {any} */ (null));
    const [skillImportSource, setSkillImportSource] = React.useState('');
    const [skillImportName, setSkillImportName] = React.useState('');
    const [skillRootInput, setSkillRootInput] = React.useState('');
    const [skillRead, setSkillRead] = React.useState(/** @type {any} */ (null));
    const loadSkills = React.useCallback(async () => {
      if (selectedRoot === '') return;
      setSkillBusy(true);
      try {
        const payload = await callApi(`/skills?root=${encodeURIComponent(selectedRoot)}`);
        setSkillCatalog(payload ?? null);
        setSkillNotice(null);
      } catch (skillError) {
        setSkillNotice({ kind: 'error', text: String(/** @type {any} */ (skillError)?.message ?? skillError) });
      } finally {
        setSkillBusy(false);
      }
    }, [selectedRoot]);
    React.useEffect(() => {
      if (!isSettings || settingsSection !== 'skills') return;
      void loadSkills();
    }, [isSettings, settingsSection, loadSkills]);
    const loadHitRate = React.useCallback(async () => {
      if (selectedRoot === '') return;
      setHitRateBusy(true);
      try {
        const params = new URLSearchParams({ root: selectedRoot });
        const scopeKind = typeof scope === 'string' ? scope : scope?.kind;
        if (scopeKind === 'shared') params.set('scope', 'shared');
        else if (scopeKind === 'all') params.set('scope', 'all');
        else if (panelSession) params.set('session', panelSession);
        const payload = await callApi(`/hit-rate?${params.toString()}`);
        setHitRateDetail(payload ?? null);
      } catch {
        setHitRateDetail(null);
      } finally {
        setHitRateBusy(false);
      }
    }, [selectedRoot, scope, panelSession]);
    React.useEffect(() => {
      if (view !== 'diagnostics') return;
      void loadHitRate();
    }, [view, loadHitRate]);
    const loadUserLayer = React.useCallback(async () => {
      if (selectedRoot === '') return;
      try {
        const payload = await callApi(`/user-profile?root=${encodeURIComponent(selectedRoot)}&session=${encodeURIComponent(panelSession)}${userLayerView === 'all' ? '&scope=all' : ''}`);
        setUserLayer(payload ?? null);
      } catch {
        setUserLayer(null);
      }
    }, [selectedRoot, panelSession, userLayerView]);
    React.useEffect(() => {
      if (view !== 'layer' || tab !== 'user') return;
      void loadUserLayer();
    }, [view, tab, loadUserLayer]);
    const actOnUserLayer = async (/** @type {any} */ action, /** @type {any} */ row, /** @type {any} */ extra = {}) => {
      if (action === 'delete' && !(await requestPanelConfirm(t.userLayerDeleteConfirm))) return false;
      setUserLayerBusy(`${action}:${row.id}`);
      try {
        await callApi('/user-profile', {
          method: 'POST',
          body: {
            root: selectedRoot,
            session: panelSession,
            scope: row.storageScope ?? row.scope,
            action,
            doc_id: row.id,
            ...extra,
          },
        });
        await loadUserLayer();
        setNotice({
          kind: 'ok',
          text: action === 'delete'
            ? t.userLayerDeleted
            : action === 'visibility' ? t.userLayerScopeSaved : t.userLayerVerifiedDone,
        });
        return true;
      } catch (error) {
        setNotice({ kind: 'err', text: String(/** @type {any} */ (error)?.message ?? error) });
        return false;
      } finally {
        setUserLayerBusy('');
      }
    };
    const skillOk = (/** @type {any} */ text) => setSkillNotice({ kind: 'ok', text });
    const skillFail = (/** @type {any} */ skillError) => setSkillNotice({ kind: 'error', text: String(/** @type {any} */ (skillError)?.message ?? skillError) });
    const importSkillFromPanel = async () => {
      const source = skillImportSource.trim();
      if (source === '') return;
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/import', {
          method: 'POST',
          body: { root: selectedRoot, source, name: skillImportName.trim() || undefined },
        });
        setSkillImportSource('');
        setSkillImportName('');
        await loadSkills();
        skillOk(`${t.skillsImported}：${result.name}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const readSkillFromPanel = async (/** @type {any} */ name) => {
      if (skillRead?.name === name) {
        setSkillRead(null);
        return;
      }
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/read', {
          method: 'POST',
          body: { root: selectedRoot, name },
        });
        setSkillRead(result.skill ?? null);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const removeSkillFromPanel = async (/** @type {any} */ name) => {
      if (!(await requestPanelConfirm(`${t.skillsRemove} ${name}?`))) return;
      setSkillBusy(true);
      try {
        await callApi('/skills/remove', {
          method: 'POST',
          body: { root: selectedRoot, name, force: true },
        });
        if (skillRead?.name === name) setSkillRead(null);
        await loadSkills();
        skillOk(`${t.skillsRemoved}：${name}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const toggleSkillFromPanel = async (/** @type {any} */ skill) => {
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/toggle', {
          method: 'POST',
          body: { root: selectedRoot, name: skill.name, enabled: skill.enabled === false },
        });
        if (result?.enabled === false && skillRead?.name === skill.name) setSkillRead(null);
        await loadSkills();
        skillOk(result?.enabled === false
          ? `${t.skillsDisabledDone}：${skill.name}`
          : `${t.skillsEnabledDone}：${skill.name}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const mountSkillRoot = async () => {
      const dir = skillRootInput.trim();
      if (dir === '') return;
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/roots', {
          method: 'POST',
          body: { root: selectedRoot, action: 'add', dir },
        });
        setSkillRootInput('');
        setSkillCatalog((/** @type {any} */ previous) => ({
          ...(previous ?? {}),
          skillDirs: result.skillDirs ?? [],
          dirs: [...(previous?.dirs ?? []).filter((/** @type {any} */ item) => item !== dir), dir],
        }));
        await loadSkills();
        skillOk(`${t.skillsRootMounted}：${dir}`);
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    const unmountSkillRoot = async (/** @type {any} */ dir) => {
      setSkillBusy(true);
      try {
        const result = await callApi('/skills/roots', {
          method: 'POST',
          body: { root: selectedRoot, action: 'remove', dir },
        });
        await loadSkills();
        setSkillNotice({ kind: 'ok', text: `${t.skillsRootUnmounted}：${dir}` });
        if (Array.isArray(result.skillDirs)) {
          setSkillCatalog((/** @type {any} */ previous) => ({ ...(previous ?? {}), skillDirs: result.skillDirs }));
        }
      } catch (skillError) {
        skillFail(skillError);
      } finally {
        setSkillBusy(false);
      }
    };
    return {
      skillCatalog,
      userLayer,
      userLayerBusy,
      userLayerView,
      setUserLayerView,
      hitRateDetail,
      hitRateBusy,
      skillBusy,
      skillNotice,
      skillImportSource,
      skillImportName,
      skillRootInput,
      skillRead,
      loadSkills,
      loadHitRate,
      loadUserLayer,
      actOnUserLayer,
      skillOk,
      skillFail,
      importSkillFromPanel,
      readSkillFromPanel,
      removeSkillFromPanel,
      toggleSkillFromPanel,
      mountSkillRoot,
      unmountSkillRoot,
      setHitRateBusy,
      setHitRateDetail,
      setSkillImportName,
      setSkillImportSource,
      setSkillRootInput,
    };
  }

        return { useSkillLibrary };
      },
    };
  },
});
