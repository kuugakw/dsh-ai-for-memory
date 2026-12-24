/**
 * AI for Memory — panel core helpers.
 *
 * A package-local chunk of client.js, loaded with require.async() alongside
 * client.locales.js. Keeping the pure formatting helpers and the same-origin
 * API wrapper here gives them a unit-testable boundary and keeps the panel
 * entry from growing. The chunk has no React or DOM dependency.
 */
/** @param {any} data @param {any} id */
function engineSkipFor(data, id) {
  /** @type {any[]} */
  const rows = Array.isArray(data?.localEngineSkips) ? data.localEngineSkips : [];
  return rows.find((row) => row.id === id) || null;
}

/** @param {string} value */
function formatTime(value) {
  const text = String(value ?? '');
  return text === '' ? '' : text.replace('T', ' ').slice(0, 19);
}

/** @param {any} doc @param {any} t */
function provenanceLabel(doc, t) {
  if (doc?.provenance === 'user') return t.provUser;
  if (doc?.provenance === 'model') return doc.verified === true ? t.provModelConfirmed : t.provModel;
  return t.provAuthored;
}

/** @param {any} value */
function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** @param {any} text @param {number} [max] */
function clipPreview(text, max = 120) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Build the same-origin panel API wrapper for one client generation.
 *
 * @param {{ getSessionId?: () => string, prefix?: string }} [options]
 */
function createClientApi(options = {}) {
  const prefix = typeof options.prefix === 'string' && options.prefix !== ''
    ? options.prefix
    : '/ai-for-memory/api';
  const getSessionId = typeof options.getSessionId === 'function'
    ? options.getSessionId
    : () => '';

  // Every panel request stays same-origin. In an ordinary browser the page is
  // the Host's own origin already. In the Desktop shell the page is served
  // from `dsh-app://app`, and the shell forwards each application request to
  // the loopback Host while attaching its private credential; that forward
  // only happens for same-origin URLs. Writing the Host's absolute
  // `http://127.0.0.1:<port>` origin instead produces a cross-site request
  // that the Host's own browser-trust fence refuses (and downloads would be a
  // cross-site navigation), so there is exactly one spelling.
  function apiBase() {
    return '';
  }

  /** @param {string} url @param {any} [options] */
  async function callApiAt(url, options) {
    const method = options?.method ?? 'GET';
    /** @type {Record<string, string>} */
    const headers = options?.body === undefined ? {} : { 'content-type': 'application/json' };
    const panelSessionId = String(getSessionId() ?? '');
    if (panelSessionId !== '') headers['x-ai-for-memory-session'] = panelSessionId;
    const response = await fetch(url, {
      method,
      headers,
      body: options?.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text === '' ? null : JSON.parse(text);
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message = payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
      throw new Error(message);
    }
    return payload ?? {};
  }

  /** @param {string} path @param {any} [options] */
  async function callApi(path, options) {
    return callApiAt(apiBase() + prefix + path, options);
  }

  return { apiBase, callApiAt, callApi };
}

/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.core.js',
  factory() {
    return {
      engineSkipFor,
      formatTime,
      provenanceLabel,
      formatBytes,
      clipPreview,
      createClientApi,
    };
  },
});
