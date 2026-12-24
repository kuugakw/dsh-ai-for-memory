/**
 * AI for Memory — panel motion stylesheet.
 *
 * A package-local chunk of client.js. The panel renders with inline styles, so
 * the keyframes and shared transitions live here and are injected once per page
 * by installMotionStyles().
 */
// ---- motion system -----------------------------------------------------
//
// The panel renders with inline styles, which cannot declare keyframes, so
// the shared motion vocabulary lives in one injected stylesheet. Every
// effect is short (<= 260ms), uses the same easing, and is disabled under
// `prefers-reduced-motion`.
const MOTION_STYLE_ID = 'aim-motion-styles';
const MOTION_CSS = `
@keyframes aim-fade-up { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
@keyframes aim-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes aim-slide-down { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes aim-indicator-in { from { opacity: 0; transform: scaleX(.35); } to { opacity: 1; transform: scaleX(1); } }
@keyframes aim-pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }

.aim-page { animation: none; }
.aim-nav-item { transition: background-color .14s ease, color .14s ease, border-color .14s ease; }
.aim-nav-item:focus,
.aim-nav-item:focus-visible,
.aim-nav-item.focus-visible {
  outline: none !important;
  box-shadow: none !important;
}
.aim-nav-item-on:focus,
.aim-nav-item-on:focus-visible,
.aim-nav-item-on.focus-visible {
  box-shadow: inset 3px 0 0 #4d6bfe !important;
}
.aim-nav-item:hover:not(.aim-nav-item-on) { background: rgba(127,127,127,.08); }
.aim-stat-card { transition: border-color .14s ease, box-shadow .14s ease; }
.aim-stat-card:hover { box-shadow: none; border-color: rgba(77,107,254,.35) !important; }
.aim-shell { min-height: 0; }
@media (max-width: 980px) {
  .aim-settings-shell { grid-template-columns: 1fr !important; }
  .aim-settings-nav { position: sticky !important; top: 0 !important; z-index: 2; display: flex !important; flex-direction: row !important; flex-wrap: wrap; gap: 12px !important; }
  .aim-overview-grid { grid-template-columns: 1fr !important; }
}
@media (max-width: 760px) {
  .aim-shell { flex-direction: column !important; overflow: auto !important; height: auto !important; }
  .aim-sidebar {
width: auto !important; flex: none !important; flex-direction: row !important;
flex-wrap: wrap; align-items: center; gap: 8px !important; padding: 10px 12px !important;
border-right: 0 !important; border-bottom: 1px solid rgba(127,127,127,.22);
  }
  .aim-sidebar .aim-brand { padding: 0 8px 0 0 !important; }
  .aim-sidebar .aim-nav-group { flex-direction: row !important; flex-wrap: wrap; }
  .aim-sidebar .aim-nav-item { width: auto !important; flex: 0 0 auto; }
  .aim-sidebar .aim-nav-group-title { display: none; }
  .aim-sidebar .aim-sidebar-footer { display: none; }
  .aim-app-main { min-height: 0; }
}
.aim-fade-up { animation: aim-fade-up .22s cubic-bezier(.2,.7,.3,1) both; }
.aim-content { animation: aim-fade .24s ease-out both; }
.aim-notice { animation: aim-slide-down .2s cubic-bezier(.2,.7,.3,1) both; }
.aim-indicator { animation: aim-indicator-in .18s cubic-bezier(.2,.7,.3,1) both; transform-origin: left center; }
.aim-pulse { animation: aim-pulse 1.4s ease-in-out infinite; }

.aim-btn { transition: background-color .16s ease, border-color .16s ease, color .16s ease, box-shadow .16s ease, transform .09s ease; }
.aim-btn:hover:not(:disabled) { filter: brightness(1.05); }
.aim-btn:active:not(:disabled) { transform: scale(.97); }
.aim-btn:disabled { opacity: .6; cursor: default; }
.aim-btn:focus,
.aim-btn:focus-visible,
.aim-btn.focus-visible {
  outline: none !important;
  box-shadow: none !important;
}

/* Settings sub-navigation rows already have a clear selected state. Host and
   UA focus rings otherwise leave white rectangles behind after switching
   sections; keep only the selected-row bar and suppress all focus outlines. */
.aim-settings-nav .aim-btn,
.aim-settings-nav .aim-btn:hover,
.aim-settings-nav .aim-btn:focus,
.aim-settings-nav .aim-btn:focus-visible,
.aim-settings-nav .aim-btn.focus-visible,
.aim-settings-nav .aim-btn:active {
  outline: none !important;
  box-shadow: none !important;
}
.aim-settings-nav .aim-btn[aria-current="page"],
.aim-settings-nav .aim-btn[aria-current="page"]:focus,
.aim-settings-nav .aim-btn[aria-current="page"]:focus-visible,
.aim-settings-nav .aim-btn[aria-current="page"].focus-visible {
  box-shadow: inset 3px 0 0 #4d6bfe !important;
}

.aim-tab { transition: color .16s ease, opacity .16s ease, transform .09s ease; }
.aim-tab:hover { opacity: .9; }
.aim-tab:active { transform: translateY(1px); }

.aim-row, .aim-tile { transition: border-color .14s ease, background-color .14s ease; }
.aim-row:hover, .aim-tile:hover { box-shadow: none; border-color: rgba(77,107,254,.35); }

.aim-icon { transition: transform .2s cubic-bezier(.2,.7,.3,1); }
.aim-icon:hover { transform: translateY(-1px) scale(1.06); }

@media (prefers-reduced-motion: reduce) {
  .aim-page, .aim-fade-up, .aim-content, .aim-notice, .aim-indicator, .aim-pulse { animation: none !important; }
  .aim-btn, .aim-tab, .aim-row, .aim-tile, .aim-icon { transition: none !important; }
  .aim-row:hover, .aim-tile:hover, .aim-icon:hover, .aim-btn:active, .aim-tab:active { transform: none; }
}

/* Belt and braces for the layer tabs: whatever a host stylesheet does to
   buttons (focus ring underline, inherited border), the tab row never shows
   more than the one indicator element rendered by the selected tab. */
.aim-switch, .aim-switch:hover, .aim-switch:focus, .aim-switch:focus-visible, .aim-switch:active {
  text-decoration: none !important;
  border-bottom: none !important;
  outline: none !important;
}

/* The selected switch is marked by a dot drawn from aria-checked, so the
   label itself stays plain text that no background can swallow. */
.aim-switch[aria-checked="true"]::before {
  content: '●';
  font-size: 9px;
  margin-right: 4px;
  vertical-align: middle;
}

.aim-tabs, .aim-tabs button,
.aim-tabs button:hover, .aim-tabs button:focus, .aim-tabs button:focus-visible,
.aim-tabs button:active {
  text-decoration: none !important;
  border-bottom: none !important;
  outline: none !important;
}
`;

/** Inject the shared motion stylesheet once per page. */
function installMotionStyles() {
  const doc = globalThis.document;
  if (!doc || !doc.head) return () => {};
  if (doc.getElementById(MOTION_STYLE_ID)) return () => {};
  const style = doc.createElement('style');
  style.id = MOTION_STYLE_ID;
  style.textContent = MOTION_CSS;
  doc.head.append(style);
  return () => {
    const installed = doc.getElementById(MOTION_STYLE_ID);
    if (installed) installed.remove();
  };
}

/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.motion.js',
  factory() {
    return { installMotionStyles };
  },
});
