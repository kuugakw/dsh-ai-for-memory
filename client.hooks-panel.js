/**
 * AI for Memory — panel panel-shell hooks.
 *
 * A package-local chunk of client.js. State and callbacks are injected
 * through create(deps); this chunk returns only its own hooks.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.hooks-panel.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelHookDeps} */ deps) {
        const { React } = deps;

function usePanelShellState() {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const [view, setView] = React.useState('overview');
      const [tab, setTab] = React.useState('staging');
      const [scope, setScopeState] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [openRows, setOpenRows] = React.useState(() => new Set());
      const [listLimit, setListLimit] = React.useState(8);
      const [alertsOpen, setAlertsOpen] = React.useState(false);
      const [engineNotice, setEngineNotice] = React.useState('');
      const [settingsSection, setSettingsSection] = React.useState('general');
      const [overviewQuery, setOverviewQuery] = React.useState('');
      const [toolTitle, setToolTitle] = React.useState('');
      const [toolText, setToolText] = React.useState('');
      const [toolBusy, setToolBusy] = React.useState('');
      const [retentionBusy, setRetentionBusy] = React.useState(false);
      const [exportOpen, setExportOpen] = React.useState(false);
      const [exportTypes, setExportTypes] = React.useState(['knowledge']);
      const [exportFormat, setExportFormat] = React.useState('json');
      const [saving, setSaving] = React.useState(false);
      const [sessionSaving, setSessionSaving] = React.useState(false);
    return {
      data,
      setData,
      error,
      setError,
      busy,
      setBusy,
      view,
      setView,
      tab,
      setTab,
      scope,
      setScopeState,
      notice,
      setNotice,
      openRows,
      setOpenRows,
      listLimit,
      setListLimit,
      alertsOpen,
      setAlertsOpen,
      engineNotice,
      setEngineNotice,
      settingsSection,
      setSettingsSection,
      overviewQuery,
      setOverviewQuery,
      toolTitle,
      setToolTitle,
      toolText,
      setToolText,
      toolBusy,
      setToolBusy,
      retentionBusy,
      setRetentionBusy,
      exportOpen,
      setExportOpen,
      exportTypes,
      setExportTypes,
      exportFormat,
      setExportFormat,
      saving,
      setSaving,
      sessionSaving,
      setSessionSaving,
    };
  }

function useSettingsPanelState() {
    const [localPathsBusy, setLocalPathsBusy] = React.useState(false);
    const [engineModeBusy, setEngineModeBusy] = React.useState('');
      const [mcpHasToken, setMcpHasToken] = React.useState(false);
      const [mcpTokenFile, setMcpTokenFile] = React.useState('');
      const [ragIndex, setRagIndex] = React.useState({
        built: false, docs: 0, considered: 0, truncated: 0, deduped: 0, dim: 0, model: '', built_at: '',
      });
      const [ragBusy, setRagBusy] = React.useState(false);
      const [networkStatus, setNetworkStatus] = React.useState(null);
      const [networkBusy, setNetworkBusy] = React.useState(false);
      const [hasExternalKey, setHasExternalKey] = React.useState(false);
      const [hasEmbedKey, setHasEmbedKey] = React.useState(false);
      const [hasRerankKey, setHasRerankKey] = React.useState(false);
      const [externalProbing, setExternalProbing] = React.useState(false);
      const [externalStatus, setExternalStatus] = React.useState('');
      const [localModelBusy, setLocalModelBusy] = React.useState('');
      const [localCtxDrafts, setLocalCtxDrafts] = React.useState({});
      const [llamaModelId, setLlamaModelId] = React.useState('');
      const [llamaCtx, setLlamaCtx] = React.useState(2048);
      const [llamaKind, setLlamaKind] = React.useState('');
      const [llamaModelPath, setLlamaModelPath] = React.useState('');
      const [llamaPort, setLlamaPort] = React.useState(0);
      const [llamaPooling, setLlamaPooling] = React.useState('');
      const [llamaTimeout, setLlamaTimeout] = React.useState(120000);
      const [llamaBinary, setLlamaBinary] = React.useState('');
      const [llamaExtra, setLlamaExtra] = React.useState('');
      const [cloudProviders, setCloudProviders] = React.useState([]);
      const [cloudModels, setCloudModels] = React.useState([]);
      const [cloudCurrent, setCloudCurrent] = React.useState(null);
      const [cloudLimitKey, setCloudLimitKey] = React.useState('');
      const [cloudNotice, setCloudNotice] = React.useState(null);
      const [cloudBusy, setCloudBusy] = React.useState(false);
      const [cloudDraft, setCloudDraft] = React.useState({
        provider: '', display_name: '', base_url: '', api: 'openai-completions', models: '', api_key: '',
      });
    return {
      localPathsBusy,
      setLocalPathsBusy,
      engineModeBusy,
      setEngineModeBusy,
      mcpHasToken,
      setMcpHasToken,
      mcpTokenFile,
      setMcpTokenFile,
      ragIndex,
      setRagIndex,
      ragBusy,
      setRagBusy,
      networkStatus,
      setNetworkStatus,
      networkBusy,
      setNetworkBusy,
      hasExternalKey,
      setHasExternalKey,
      hasEmbedKey,
      setHasEmbedKey,
      hasRerankKey,
      setHasRerankKey,
      externalProbing,
      setExternalProbing,
      externalStatus,
      setExternalStatus,
      localModelBusy,
      setLocalModelBusy,
      localCtxDrafts,
      setLocalCtxDrafts,
      llamaModelId,
      setLlamaModelId,
      llamaCtx,
      setLlamaCtx,
      llamaKind,
      setLlamaKind,
      llamaModelPath,
      setLlamaModelPath,
      llamaPort,
      setLlamaPort,
      llamaPooling,
      setLlamaPooling,
      llamaTimeout,
      setLlamaTimeout,
      llamaBinary,
      setLlamaBinary,
      llamaExtra,
      setLlamaExtra,
      cloudProviders,
      setCloudProviders,
      cloudModels,
      setCloudModels,
      cloudCurrent,
      setCloudCurrent,
      cloudLimitKey,
      setCloudLimitKey,
      cloudNotice,
      setCloudNotice,
      cloudBusy,
      setCloudBusy,
      cloudDraft,
      setCloudDraft,
    };
  }

        return { usePanelShellState, useSettingsPanelState };
      },
    };
  },
});
