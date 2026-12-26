/**
 * AI for Memory — panel confirm dialog.
 *
 * A package-local chunk of client.js owning the confirmation queue, the
 * requestPanelConfirm() listener, the focus trap and the modal markup.
 * Dashboard only consumes the current request for inert/aria-hidden state,
 * the rendered dialog element, and the activate() callback for input events.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.dashboard-confirm.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelConfirmDeps} */ deps) {
        const { React, h, panelConfirmState, styles, t } = deps;

function usePanelConfirm() {
  const [request, setRequest] = React.useState(null);
  const queueRef = React.useRef([]);
  const currentRef = React.useRef(null);
  const listenerRef = React.useRef(null);
  const dialogRef = React.useRef(null);
  const showNext = React.useCallback(() => {
    const next = queueRef.current.shift() ?? null;
    currentRef.current = next;
    setRequest(next);
  }, []);
  const settle = React.useCallback((/** @type {boolean} */ confirmed) => {
    const current = currentRef.current;
    currentRef.current = null;
    if (current && typeof current.resolve === 'function') current.resolve(confirmed === true);
    showNext();
  }, [showNext]);
  React.useEffect(() => {
    const listener = {
      enqueue(/** @type {any} */ next) {
        queueRef.current.push(next);
        if (currentRef.current === null) showNext();
      },
      dispose() {
        const current = currentRef.current;
        currentRef.current = null;
        if (current && typeof current.resolve === 'function') current.resolve(false);
        for (const queued of queueRef.current.splice(0)) {
          if (queued && typeof queued.resolve === 'function') queued.resolve(false);
        }
        setRequest(null);
        if (panelConfirmState.active === listener) panelConfirmState.active = null;
      },
    };
    listenerRef.current = listener;
    panelConfirmState.listeners.add(listener);
    if (panelConfirmState.active === null) panelConfirmState.active = listener;
    return () => {
      panelConfirmState.listeners.delete(listener);
      listener.dispose();
      if (listenerRef.current === listener) listenerRef.current = null;
    };
  }, [showNext]);
  React.useEffect(() => {
    if (request === null) return undefined;
    const doc = globalThis.document;
    const dialog = /** @type {any} */ (dialogRef.current);
    const previous = /** @type {any} */ (doc?.activeElement ?? null);
    const focusables = () => (dialog && typeof dialog.querySelectorAll === 'function'
      ? [...dialog.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((element) => element.disabled !== true && element.tabIndex !== -1)
      : []);
    const first = focusables()[0] ?? dialog;
    if (first && typeof first.focus === 'function') first.focus();
    const onKeyDown = (/** @type {any} */ event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        settle(false);
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        event.preventDefault();
        if (dialog && typeof dialog.focus === 'function') dialog.focus();
        return;
      }
      const index = items.indexOf(doc?.activeElement);
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault();
          items[items.length - 1].focus();
        }
      } else if (index === -1 || index === items.length - 1) {
        event.preventDefault();
        items[0].focus();
      }
    };
    doc?.addEventListener?.('keydown', onKeyDown, true);
    return () => {
      doc?.removeEventListener?.('keydown', onKeyDown, true);
      if (previous && previous.isConnected && typeof previous.focus === 'function') {
        try { previous.focus(); } catch { /* focus restoration is best effort */ }
      }
    };
  }, [request, settle]);
  const activate = React.useCallback(() => {
    if (listenerRef.current !== null) panelConfirmState.active = listenerRef.current;
  }, []);
  const dialog = request !== null
    ? h('div', {
      className: 'aim-confirm-backdrop',
      style: styles.confirmBackdrop,
      role: 'presentation',
      onClick: () => settle(false),
    },
    h('div', {
      className: 'aim-confirm-dialog',
      style: styles.confirmDialog,
      ref: dialogRef,
      role: 'dialog',
      tabIndex: -1,
      'aria-modal': 'true',
      'aria-label': request.title || t.confirmTitle,
      onClick: (/** @type {any} */ event) => event.stopPropagation(),
    },
    h('h3', { style: { ...styles.cardTitle, margin: 0 } }, request.title || t.confirmTitle),
    h('p', { style: { ...styles.hint, lineHeight: 1.6 } }, request.message),
    h('div', { style: styles.confirmActions },
      h('button', {
        type: 'button',
        className: 'aim-btn',
        style: styles.button,
        autoFocus: true,
        onClick: () => settle(false),
      }, t.cancel),
      h('button', {
        type: 'button',
        className: 'aim-btn',
        style: styles.primary,
        onClick: () => settle(true),
      }, request.confirmLabel || t.confirmAction))))
    : null;
  return { request, dialog, activate };
}

        return { usePanelConfirm };
      },
    };
  },
});
