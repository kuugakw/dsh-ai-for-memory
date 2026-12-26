/**
 * Shared contracts for the package-local panel chunks.
 *
 * Runtime values are supplied by client.js through create(deps). These types
 * describe only the injection boundary; individual chunks still own the shape
 * of their own hooks and components.
 */

export interface PanelBase {
  React: any;
  h: any;
  t: any;
  styles: any;
  colors: any;
  badgeStyle: any;
  apiBase: any;
  callApi: any;
  formatTime: any;
  provenanceLabel: any;
  formatBytes: any;
  clipPreview: any;
  engineSkipFor: any;
  settingsPayload: any;
  hydrateSettings: any;
  settingsMatch: any;
  currentPanelSessionId: any;
  requestPanelConfirm: any;
  panelConfirmState: any;
}

export interface PanelComponents {
  PanelIcon: any;
  Empty: any;
  LogRow: any;
  EntryRow: any;
}

export interface PanelViews {
  LayersView: any;
  OverviewView: any;
  DiagnosticsView: any;
  SettingsView: any;
}

export interface PanelRenderCards {
  renderSessionLogCard: any;
  renderHitRateCard: any;
}

export interface PanelHooks {
  useSettingsFormState: any;
  useSettingsActions: any;
  useDiagnosticsState: any;
  useSkillLibrary: any;
  useMemoryActions: any;
  usePanelShellState: any;
  useSettingsPanelState: any;
  useKnowledgeState: any;
}

export interface PanelConfirm {
  usePanelConfirm: any;
}

export interface DashboardProps {
  useSessions?: any;
}

export type PanelComponentDeps = PanelBase;
export type PanelViewDeps = PanelBase & PanelComponents;
export type PanelRenderCardDeps = PanelBase & PanelComponents;
export type PanelHookDeps = PanelBase & PanelComponents;
export type PanelConfirmDeps = PanelBase;
export type PanelDashboardDeps = PanelBase
  & PanelComponents
  & PanelViews
  & PanelRenderCards
  & PanelHooks
  & PanelConfirm;

export type PanelChunk<D, E> = { create(deps: D): E };
export type ComponentsChunk = PanelChunk<PanelComponentDeps, PanelComponents>;
export type LayersChunk = PanelChunk<PanelViewDeps, { LayersView: any }>;
export type OverviewChunk = PanelChunk<PanelViewDeps, { OverviewView: any }>;
export type DiagnosticsChunk = PanelChunk<PanelViewDeps, { DiagnosticsView: any }>;
export type SettingsChunk = PanelChunk<PanelViewDeps, { SettingsView: any }>;
export type RenderCardsChunk = PanelChunk<PanelRenderCardDeps, PanelRenderCards>;
export type HookSettingsChunk = PanelChunk<PanelHookDeps, { useSettingsFormState: any; useSettingsActions: any }>;
export type HookDiagnosticsChunk = PanelChunk<PanelHookDeps, { useDiagnosticsState: any }>;
export type HookSkillsChunk = PanelChunk<PanelHookDeps, { useSkillLibrary: any }>;
export type HookMemoryChunk = PanelChunk<PanelHookDeps, { useMemoryActions: any }>;
export type HookPanelChunk = PanelChunk<PanelHookDeps, { usePanelShellState: any; useSettingsPanelState: any }>;
export type HookKnowledgeChunk = PanelChunk<PanelHookDeps, { useKnowledgeState: any }>;
export type DashboardConfirmChunk = PanelChunk<PanelConfirmDeps, PanelConfirm>;
export type DashboardChunk = PanelChunk<PanelDashboardDeps, { Dashboard: any }>;
