/**
 * AI for Memory — panel base components.
 *
 * A package-local chunk of client.js. UI state and callbacks are injected
 * through create(deps) so this file never reads the entry factory scope
 * directly; the entry builds it only after every sibling chunk has arrived.
 */
/** @type {any} */ (window).__ModuleLoader__.load({
  id: 'dsh-ai-for-memory',
  chunk: 'client.components.js',
  factory() {
    return {
      create(/** @type {import('./client.types').PanelComponentDeps} */ deps) {
        const { h, styles, t, colors, badgeStyle, formatTime, clipPreview } = deps;

function PanelIcon(/** @type {any} */ props) {
      const size = typeof props?.size === 'number' ? props.size : 18;
      return h('svg', {
        viewBox: '0 0 24 24',
        width: size,
        height: size,
        'aria-hidden': true,
        className: 'aim-icon',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        style: { display: 'block' },
      },
      h('path', { d: 'M12 3 21 7.5 12 12 3 7.5 12 3Z' }),
      h('path', { d: 'M3 12.5 12 17l9-4.5' }),
      h('path', { d: 'M3 17.5 12 22l9-4.5' }));
    }

function Empty(/** @type {any} */ props) {
      return h('p', { style: styles.empty }, props.text);
    }

function LogRow(/** @type {any} */ props) {
      const open = props.open === true;
      return h('div', { className: 'aim-log', style: { ...styles.row, gap: '6px' } },
        props.leading
          ? h('span', { key: 'leading', style: { display: 'flex', alignItems: 'center', paddingLeft: '2px' } }, props.leading)
          : null,
        h('button', {
          type: 'button',
          className: 'aim-log-head',
          'aria-expanded': open,
          title: open ? t.collapseRow : t.expandRow,
          onClick: () => props.onToggle(props.rowKey),
          style: styles.logHead,
        },
          h('span', { style: styles.logChevron, 'aria-hidden': true }, open ? '▾' : '▸'),
          h('span', { style: styles.logHeadMain }, props.head)),
        props.actions
          ? h('span', { key: 'row-actions', style: { display: 'flex', alignItems: 'center', gap: '4px' } }, props.actions)
          : null,
        open
          ? h('div', { style: styles.logBody }, props.children)
          : (props.preview ? h('p', { style: styles.logPreview }, clipPreview(props.preview)) : null));
    }

function EntryRow(/** @type {any} */ props) {
      const row = props.row;
      return h(LogRow, {
        rowKey: props.rowKey,
        open: props.open,
        onToggle: props.onToggle,
        head: [
          row.kind ? h('span', { key: 'kind', style: badgeStyle('pending') }, row.kind) : null,
          row.risk ? h('span', { key: 'risk', style: badgeStyle(row.risk) }, `${t.risk}: ${row.risk}`) : null,
          row.verify ? h('span', { key: 'verify', style: badgeStyle(row.verify) }, `verify: ${row.verify}`) : null,
          row.category ? h('span', { key: 'category', style: badgeStyle('pending') }, row.category) : null,
          props.showSession && row.session_label
            ? h('span', { key: 'session', style: badgeStyle('pending') }, row.session_label)
            : null,
          h('span', { key: 'time', style: { marginLeft: 'auto', color: colors.secondary, fontSize: '11.5px' } }, formatTime(row.timestamp)),
        ],
        preview: row.content,
        children: [
          h('p', { key: 'content', style: styles.content }, row.content ?? ''),
          row.source || row.dedup_id ? h('div', { key: 'meta', style: styles.meta },
            row.source ? h('span', null, `${t.source}: ${row.source}`) : null,
            row.dedup_id ? h('span', { style: styles.mono }, row.dedup_id.slice(0, 10)) : null,
            Number.isInteger(row.entry_index)
              ? h('span', { style: styles.mono }, `#${row.entry_index}`)
              : null) : null,
        ],
      });
    }

        return { PanelIcon, Empty, LogRow, EntryRow };
      },
    };
  },
});
