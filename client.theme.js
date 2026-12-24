/**
 * AI for Memory — panel theme tokens and shared style objects.
 *
 * A package-local chunk of client.js loaded with require.async() alongside
 * the locale and core chunks. Keeping the shared style table here gives the
 * panel entry a stable data boundary and lets the theme be type-checked/tested
 * without evaluating React.
 */
const colors = {
  label: 'var(--dsw-alias-label-primary, #1f2329)',
  secondary: 'var(--dsw-alias-label-secondary, #646a73)',
  border: 'var(--dsw-alias-border-l2, #dee0e3)',
  bg: 'var(--dsw-alias-bg-layer-1, #ffffff)',
  bg2: 'var(--dsw-alias-bg-layer-2, #f5f6f7)',
  brand: 'var(--dsw-alias-brand-primary, #4d6bfe)',
  accent: '#4d6bfe',
  error: 'var(--dsw-alias-state-error-primary, #d83931)',
  success: 'var(--dsw-alias-state-success-primary, #2ea121)',
  warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
};

const styles = {
  shell: {
    display: 'flex', height: '100%', minHeight: 0, width: '100%',
    background: colors.bg2, color: colors.label, overflow: 'hidden',
    border: `1px solid ${colors.border}`, borderRadius: '10px',
  },
  sidebar: {
    width: '224px', flex: '0 0 224px', minHeight: 0, overflowY: 'auto',
    display: 'flex', flexDirection: 'column', gap: '14px',
    padding: '16px 10px 12px', borderRight: `1px solid ${colors.border}`,
    background: colors.bg, boxSizing: 'border-box',
  },
  brand: { display: 'flex', alignItems: 'center', gap: '9px', padding: '0 6px 14px' },
  brandTitle: { fontSize: '14px', fontWeight: 700, margin: 0, lineHeight: 1.25 },
  brandSub: { fontSize: '10.5px', color: colors.secondary, margin: '2px 0 0' },
  navGroup: { display: 'flex', flexDirection: 'column', gap: '3px' },
  navGroupTitle: {
    fontSize: '10.5px', color: colors.secondary, fontWeight: 600,
    letterSpacing: '.04em', padding: '0 10px 4px',
  },
  navItem: {
    display: 'flex', alignItems: 'center', gap: '9px', width: '100%', boxSizing: 'border-box',
    padding: '6px 9px', borderWidth: '1px', borderStyle: 'solid', borderColor: 'transparent',
    borderRadius: '6px',
    background: 'transparent', color: colors.label, font: 'inherit', fontSize: '12.5px',
    textAlign: 'left', cursor: 'pointer',
  },
  navItemOn: {
    background: 'rgba(77,107,254,.10)', borderColor: 'transparent',
    color: colors.accent, fontWeight: 650, boxShadow: 'inset 3px 0 0 #4d6bfe',
  },
  navBadge: {
    marginLeft: 'auto', fontSize: '10.5px', color: colors.secondary,
    fontVariantNumeric: 'tabular-nums',
  },
  sidebarFooter: { marginTop: 'auto', padding: '10px 10px 0', borderTop: `1px solid ${colors.border}` },
  appMain: { flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' },
  topbar: {
    display: 'flex', flexDirection: 'column', gap: '10px', flex: 'none',
    padding: '11px 22px 10px', borderBottom: `1px solid ${colors.border}`,
    background: colors.bg, boxSizing: 'border-box', zIndex: 5,
  },
  topbarTitleRow: { display: 'flex', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' },
  topbarTitle: { display: 'flex', flexDirection: 'column', gap: '1px', marginRight: '4px' },
  topbarTitleText: { fontSize: '15px', fontWeight: 700, margin: 0, lineHeight: 1.3 },
  topbarSubText: { fontSize: '11.5px', color: colors.secondary, margin: 0 },
  topbarActions: { marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
  topbarContext: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
    gap: '8px 10px', alignItems: 'end',
  },
  main: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '18px 22px 32px', boxSizing: 'border-box' },
  page: {
    display: 'flex', flexDirection: 'column', gap: '16px', color: colors.label,
    fontSize: '13px', lineHeight: '1.6', padding: 0,
    maxWidth: '1400px', margin: '0 auto', width: '100%', boxSizing: 'border-box',
    height: 'auto', overflow: 'visible',
  },
  hero: {
    display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap',
    border: `1px solid ${colors.border}`, borderRadius: '12px', background: colors.bg,
    padding: '16px 18px',
  },
  heroTitle: { fontSize: '20px', fontWeight: 700, margin: 0, lineHeight: 1.25 },
  heroSub: { margin: '3px 0 0', color: colors.secondary, fontSize: '12.5px' },
  overviewToolbar: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
  overviewPill: {
    display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '3px 9px',
    border: `1px solid ${colors.border}`, borderRadius: '999px',
    color: colors.secondary, background: colors.bg, fontSize: '11.5px', whiteSpace: 'nowrap',
  },
  overviewSearch: { flex: '1 1 300px', minWidth: '220px' },
  overviewNote: {
    border: `1px solid ${colors.border}`, borderRadius: '10px', background: colors.bg,
    padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '4px',
  },
  overviewGrid: { display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(260px, .8fr)', gap: '14px' },
  settingsShell: {
    display: 'grid', gridTemplateColumns: '196px minmax(0, 1fr)',
    gap: '20px', alignItems: 'start',
  },
  settingsNav: {
    display: 'flex', flexDirection: 'column', gap: '14px',
    position: 'sticky', top: 0, padding: '12px 10px',
    border: `1px solid ${colors.border}`, borderRadius: '8px',
    background: colors.bg, boxSizing: 'border-box',
  },
  settingsNavGroup: { display: 'flex', flexDirection: 'column', gap: '2px' },
  settingsNavItem: {
    display: 'block', width: '100%', boxSizing: 'border-box', padding: '6px 9px',
    borderWidth: '1px', borderStyle: 'solid', borderColor: 'transparent',
    borderRadius: '6px', background: 'transparent',
    color: colors.label, font: 'inherit', fontSize: '12.5px', textAlign: 'left', cursor: 'pointer',
    outline: 'none',
  },
  settingsNavItemOn: {
    background: 'rgba(77,107,254,.10)', borderColor: 'transparent',
    color: colors.accent, fontWeight: 650, boxShadow: 'inset 3px 0 0 #4d6bfe',
  },
  settingsBody: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '14px' },
  header: {
    display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '10px',
    padding: '2px 0 12px', borderBottom: `1px solid ${colors.border}`,
    background: colors.bg2,
  },
  headerTitleRow: { display: 'flex', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' },
  // Scope / workspace / conversation / root line up as one compact grid
  // instead of stretching the title row into a second toolbar.
  headerFields: {
    display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
    gap: '8px 10px', alignItems: 'end',
  },
  alertBar: {
    border: `1px solid ${colors.border}`, borderRadius: '10px', background: colors.bg,
    padding: '6px 10px', display: 'flex', flexDirection: 'column', gap: '6px',
  },
  alertToggle: {
    display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
    background: 'transparent', border: 'none', padding: 0, margin: 0,
    color: colors.label, font: 'inherit', fontSize: '12px', textAlign: 'left', cursor: 'pointer',
  },
  alertDot: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
    width: '16px', height: '16px', borderRadius: '999px', flex: 'none',
    background: 'rgba(245,158,11,.16)', color: colors.warn, fontSize: '11px', fontWeight: 700,
  },
  saveBar: {
    display: 'flex', alignItems: 'center', gap: '10px', justifyContent: 'flex-end',
    position: 'sticky', top: 0, zIndex: 1, background: colors.bg2,
    padding: '6px 0', borderBottom: `1px solid ${colors.border}`,
  },
  title: { fontSize: '18px', fontWeight: 650, margin: 0 },
  subtitle: { margin: '2px 0 0', color: colors.secondary, fontSize: '12.5px' },
  actions: { marginLeft: 'auto', display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
  card: {
    border: `1px solid ${colors.border}`, borderRadius: '8px', background: colors.bg,
    padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: '8px',
  },
  cardTitle: { fontSize: '13px', fontWeight: 650, margin: 0 },
  hint: { color: colors.secondary, fontSize: '12px', margin: 0 },
  // A declaration people must read once: the token cap is a separate budget
  // aimed at small-window external models, not a share of the local window.
  budgetNote: {
    margin: 0, padding: '6px 10px', borderRadius: '8px',
    background: 'rgba(77,107,254,.07)', border: '1px solid rgba(77,107,254,.26)',
    color: colors.label, fontSize: '12px', lineHeight: 1.55,
  },
  mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
  input: {
    font: 'inherit', fontSize: '13px', color: colors.label, background: colors.bg2,
    border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '6px 9px',
    outline: 'none', minWidth: 0, width: '100%', boxSizing: 'border-box',
  },
  button: {
    font: 'inherit', fontSize: '12.5px', color: colors.label, background: colors.bg2,
    border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '5px 12px',
    cursor: 'pointer', whiteSpace: 'nowrap',
  },
  primary: {
    font: 'inherit', fontSize: '12.5px', fontWeight: 600, color: colors.label,
    background: colors.bg2, border: `1px solid ${colors.accent}`, borderRadius: '6px',
    padding: '5px 14px', cursor: 'pointer', whiteSpace: 'nowrap',
  },
  pathRow: {
    display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
    border: `1px solid ${colors.border}`, borderRadius: '10px', padding: '8px 12px',
    background: colors.bg,
  },
  path: {
    flex: '1 1 320px', minWidth: 0, overflowWrap: 'anywhere',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '12px', color: colors.secondary,
  },
  tiles: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: '10px' },
  tile: {
    border: `1px solid ${colors.border}`, borderRadius: '12px', background: colors.bg,
    padding: '14px 15px', display: 'flex', flexDirection: 'column', gap: '4px',
  },
  tileLabel: { fontSize: '12px', color: colors.secondary },
  tileValue: { fontSize: '26px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
  tabs: { display: 'flex', gap: '4px', flexWrap: 'wrap', borderBottom: `1px solid ${colors.border}` },
  modeRow: {
    display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center',
    padding: '2px 0',
  },
  tab: {
    font: 'inherit', fontSize: '12.5px', color: colors.secondary, background: 'transparent',
    borderWidth: 0, borderStyle: 'solid', borderColor: 'transparent',
    borderBottomWidth: '2px', borderBottomStyle: 'solid', borderBottomColor: 'transparent',
    padding: '7px 10px',
    cursor: 'pointer', display: 'flex', gap: '6px', alignItems: 'center',
  },
  tabOn: { color: colors.label, borderBottomColor: colors.accent, fontWeight: 600 },
  // The six layer tabs draw their own active indicator element instead of
  // relying on a bottom border: a border can be inherited from a host
  // stylesheet and then two tabs look underlined at once.
  tabBar: {
    font: 'inherit', fontSize: '12.5px', color: colors.secondary, background: 'transparent',
    border: 'none', borderBottom: 'none', textDecoration: 'none', boxShadow: 'none',
    padding: '7px 10px 8px', cursor: 'pointer', position: 'relative',
    display: 'flex', gap: '6px', alignItems: 'center',
  },
  tabBarOn: { color: colors.label, fontWeight: 600 },
  // Settings switches: text only, no filled background and no border. The
  // selected option is brand-coloured, bold, and marked with a dot drawn by
  // CSS from aria-checked, so the label can never sit unreadable on top of
  // a background colour (light and dark themes both keep it readable).
  switchOption: {
    fontSize: '12px', lineHeight: '1.4', minHeight: '26px',
    color: colors.secondary, background: colors.bg2,
    borderWidth: '1px', borderStyle: 'solid', borderColor: colors.border,
    borderRadius: '999px', padding: '3px 11px', cursor: 'pointer',
    textDecoration: 'none', boxShadow: 'none', whiteSpace: 'nowrap',
  },
  switchOptionOn: {
    color: colors.accent, fontWeight: 650, background: colors.bg,
    borderColor: colors.accent, boxShadow: 'inset 0 0 0 1px rgba(77,107,254,.18)',
  },
  tabBarIndicator: {
    position: 'absolute', left: '8px', right: '8px', bottom: '-1px', height: '2px',
    borderRadius: '2px', background: colors.accent,
  },
  tabCount: {
    fontSize: '11px', color: colors.secondary, background: colors.bg2,
    border: `1px solid ${colors.border}`, borderRadius: '999px', padding: '0 6px',
    fontVariantNumeric: 'tabular-nums',
  },
  list: { display: 'flex', flexDirection: 'column', gap: '6px' },
  row: {
    border: `1px solid ${colors.border}`, borderRadius: '8px', background: colors.bg,
    padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: '4px',
  },
  rowHead: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
  // Collapsible log rows: header always visible, body rendered on demand.
  logHead: {
    display: 'flex', alignItems: 'flex-start', gap: '6px', width: '100%',
    background: 'transparent', border: 'none', padding: 0, margin: 0,
    color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer',
  },
  logHeadMain: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', flex: 1 },
  logChevron: { color: colors.secondary, fontSize: '11px', lineHeight: '18px', width: '10px', flex: 'none' },
  logBody: { display: 'flex', flexDirection: 'column', gap: '4px' },
  logPreview: {
    margin: 0, color: colors.secondary, fontSize: '12px',
    whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
  },
  logBar: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' },
  groupHead: {
    display: 'flex', alignItems: 'center', gap: '6px', width: '100%',
    background: 'transparent', border: 'none', padding: 0, color: 'inherit',
    font: 'inherit', textAlign: 'left', cursor: 'pointer',
  },
  content: { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: '12.5px' },
  meta: { color: colors.secondary, fontSize: '11.5px', display: 'flex', gap: '10px', flexWrap: 'wrap' },
  badge: {
    fontSize: '11px', borderRadius: '999px', padding: '0 7px', border: '1px solid',
    lineHeight: '17px',
  },
  notice: { borderRadius: '8px', padding: '7px 10px', fontSize: '12px', border: '1px solid' },
  confirmBackdrop: {
    position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,.42)',
    display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px',
  },
  confirmDialog: {
    width: 'min(430px, 100%)', background: colors.bg, border: `1px solid ${colors.border}`,
    borderRadius: '10px', padding: '18px', boxSizing: 'border-box',
    boxShadow: '0 18px 48px rgba(0,0,0,.22)', display: 'flex', flexDirection: 'column', gap: '12px',
  },
  confirmActions: { display: 'flex', justifyContent: 'flex-end', gap: '8px' },
  details: { borderTop: `1px solid ${colors.border}`, paddingTop: '6px' },
  summary: { cursor: 'pointer', fontWeight: 600, fontSize: '12.5px' },
  grid2: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' },
  label: { display: 'flex', flexDirection: 'column', gap: '3px', fontSize: '12px', color: colors.secondary },
  pre: {
    margin: 0, padding: '8px 10px', background: colors.bg2, borderRadius: '8px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: '11.5px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
  },
  empty: { color: colors.secondary, fontSize: '12.5px', margin: '4px 0' },
};

/** @param {string} kind */
function badgeStyle(kind) {
  /** @type {Record<string, string>} */
  const map = {
    low: colors.success,
    medium: colors.warn,
    high: colors.error,
    approved: colors.success,
    rejected: colors.error,
    needs_more_info: colors.warn,
    pending: colors.secondary,
    pass: colors.success,
    fail: colors.error,
    skip: colors.secondary,
  };
  const color = map[kind] ?? colors.secondary;
  return { ...styles.badge, color, borderColor: color };
}

/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.theme.js',
  factory() {
    return { colors, styles, badgeStyle };
  },
});
