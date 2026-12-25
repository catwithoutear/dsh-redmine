import { OverlayStackController } from '../core/overlay-stack.js';
import {
  createInitialWorkbenchState,
  detectWorkbenchHostTheme,
  matchesLocalIssueQuery,
  matchesIssueStatusFilter,
  deriveWorkbenchMetrics,
  clampWorkbenchDetailWidth,
} from './workbench/helpers.js';
import {
  getSelectedVersionLabel,
  getSelectedStatusLabel,
  getSelectedScopeLabel,
  getSelectedTrackerLabel,
  hasActiveWorkbenchFilters,
  renderScopeListboxMarkup,
  renderActivityListboxMarkup,
  renderTrackerListboxMarkup,
  renderTransitionListboxMarkup,
  renderVersionListboxMarkup,
  renderStatusListboxMarkup,
} from './workbench/filter-menus.js';
import {
  renderKanbanMarkup,
  renderListTableMarkup,
  renderHierarchyTreegridMarkup,
} from './workbench/board-views.js';
import {
  readSavedDetailWidth,
  saveDetailWidth,
  renderLinkedMrsMarkup,
  renderDetailPanelMarkup,
} from './workbench/detail-drawer.js';
import { renderWorkbenchModalMarkup } from './workbench/modals.js';
import {
  ensureWorkbenchShell,
  renderVersionDropdownDom,
  renderStatusDropdownDom,
  renderScopeDropdownDom,
  renderTrackerDropdownDom,
  renderFilterResetDom,
  renderActivityDropdownDom,
  renderTransitionDropdownDom,
  renderDropdownByIdDom,
  renderToolbarStatsDom,
  renderViewTabsDom,
  renderBannerDom,
  syncWorkbenchToolbarAndBannerDom,
  syncWorkbenchThemeDom,
  renderMainStageDom,
  renderLinkedMrsRegionDom,
  renderDetailRegionDom,
  renderModalRegionDom,
  applyWorkbenchDetailWidthDom,
} from './workbench/shell-dom.js';
import {
  registerStatuses,
  registerStatusesFromIssues,
  getAvailableStatuses,
  needsClosedInPool,
  getServerStatusParams,
  currentHierarchyKey,
  loadBootstrapAndIssuesFlow,
  reloadIssuesFlow,
  applyStatusFilterChangeFlow,
  toggleArchivedVersionsFlow,
} from './workbench/status-pool.js';
import {
  stopDetailResize,
  closeOpenMenu,
  toggleDropdownMenu,
  syncSelectedCardHighlight,
  clearDetailState,
  openIssueDetailFlow,
  closeIssueDetailFlow,
  submitIssueUpdateFlow,
  stageTimesheetEntryFlow,
  openImagePreviewModalFlow,
  openTimesheetModalFlow,
  commitStagedTimesheetFlow,
} from './workbench/issue-lifecycle.js';
import {
  abortPendingReconcileRequest,
  openReconcileModalFlow,
} from './workbench/reconcile-modal.js';
import { handleWorkbenchDelegatedClick } from './workbench/click-actions.js';
import {
  handleWorkbenchShortcuts,
  handleWorkbenchDocumentClick,
  handleWorkbenchDelegatedInput,
  applyWorkbenchDebouncedSearch,
  handleWorkbenchDelegatedPointerDown,
  handleWorkbenchDelegatedChange,
  handleWorkbenchDelegatedKeyDown,
} from './workbench/interactions.js';

/**
 * Dual-mode Redmine Workbench (`web/views/workbench.js`).
 * Zero native HTML select controls, zero emojis, zero `U+00B7` glyphs, zero hardcoded hex/rgb colors.
 * Uses a persistent partitioned DOM shell, single delegated listeners, AbortController request cancellation,
 * local debounced search, multi-select status filter, viewport-locked detail drawer, and progressive rendering.
 */
export class RedmineWorkbenchView {
  /**
   * @param {{
   *   mountEl: HTMLElement,
   *   apiClient: import('../core/api-client.js').RedmineWorkbenchApiClient,
   *   sessionId?: string | null,
   *   themeMode?: 'auto' | 'light' | 'dark',
   *   initialTheme?: 'light' | 'dark',
   *   themeOverride?: boolean,
   *   themeManagedExternally?: boolean,
   *   onOpenSettings?: (() => void) | null,
   * }} opts
   */
  constructor(opts) {
    this.mountEl = opts.mountEl;
    this.api = opts.apiClient;
    this.sessionId = opts.sessionId || null;
    this.themeManagedExternally = Boolean(opts.themeManagedExternally);
    this.onOpenSettings = typeof opts.onOpenSettings === 'function' ? opts.onOpenSettings : null;
    this.onSelectProject = typeof opts.onSelectProject === 'function' ? opts.onSelectProject : null;
    this.onBootstrapLoaded = typeof opts.onBootstrapLoaded === 'function' ? opts.onBootstrapLoaded : null;
    this.onOpenForgeMr = typeof opts.onOpenForgeMr === 'function' ? opts.onOpenForgeMr : null;
    this.overlayStack = new OverlayStackController(
      this.mountEl?.ownerDocument || globalThis.document,
      this.mountEl?.ownerDocument?.defaultView || globalThis.window
    );

    const initThemeMode =
      opts.themeMode === 'light' || opts.themeMode === 'dark' || opts.themeMode === 'auto'
        ? opts.themeMode
        : opts.themeOverride
          ? opts.initialTheme === 'light'
            ? 'light'
            : 'dark'
          : 'auto';
    const initResolvedTheme =
      initThemeMode === 'light' || initThemeMode === 'dark'
        ? initThemeMode
        : opts.initialTheme === 'light'
          ? 'light'
          : opts.initialTheme === 'dark'
            ? 'dark'
            : this._detectHostTheme();

    this.state = createInitialWorkbenchState({
      initThemeMode,
      initResolvedTheme,
      themeOverride: opts.themeOverride || initThemeMode !== 'auto',
      detailWidthPx: this._readSavedDetailWidth(),
    });

    this._onOwnIssueMutation = typeof opts.onOwnIssueMutation === 'function' ? opts.onOwnIssueMutation : null;
    this._onMarkActivityRead = typeof opts.onMarkActivityRead === 'function' ? opts.onMarkActivityRead : null;
    this._onMarkActivityIssueRead = typeof opts.onMarkActivityIssueRead === 'function' ? opts.onMarkActivityIssueRead : null;

    this._discoveredStatusesById = new Map();
    this._bootstrapAbortController = null;
    this._archivedVersionsAbortController = null;
    this._archivedVersionsSeq = 0;
    this._listAbortController = null;
    this._listRequestSeq = 0;
    this._detailAbortController = null;
    this._reconcileAbortController = null;
    this._reconcileSeq = 0;
    this._detailRequestSeq = 0;
    this._detailTriggerEl = null;
    this._bootstrapRequestSeq = 0;
    this._searchDebounceTimer = null;
    this._resizeCleanup = null;
    this._delegatedBound = false;
    this._docListenersBound = false;

    this._onGlobalKeyDown = this._handleShortcuts.bind(this);
    this._onDocumentClick = this._handleDocumentClick.bind(this);
    this._onDelegatedClick = this._handleDelegatedClick.bind(this);
    this._onDelegatedInput = this._handleDelegatedInput.bind(this);
    this._onDelegatedChange = this._handleDelegatedChange.bind(this);
    this._onDelegatedKeyDown = this._handleDelegatedKeyDown.bind(this);
    this._onDelegatedPointerDown = this._handleDelegatedPointerDown.bind(this);
  }

  _detectHostTheme() {
    return detectWorkbenchHostTheme(this.mountEl);
  }

  setTheme(mode) {
    const raw = typeof mode === 'string' ? mode.trim().toLowerCase() : 'auto';
    const normalized = raw === 'light' || raw === 'dark' ? raw : 'auto';
    this.state.themeMode = normalized;
    this.state.themeOverride = normalized !== 'auto';
    this.state.theme = normalized === 'auto' ? this._detectHostTheme() : normalized;
    this._syncThemeDom();
  }

  setActivityItems(items) {
    this.state.activityItems = Array.isArray(items) ? items : [];
    if (this.state.activityItems.length === 0 && this.state.openMenuId === 'activity') {
      this._closeOpenMenu({ restoreFocus: false });
    }
    this._renderActivityDropdown();
  }

  _readSavedDetailWidth() {
    return readSavedDetailWidth(this.mountEl);
  }

  _saveDetailWidth(px) {
    saveDetailWidth(this.mountEl, px);
  }

  _clampedDetailWidth(rawPx) {
    return clampWorkbenchDetailWidth(this.mountEl, rawPx);
  }

  _stopDetailResize() {
    stopDetailResize(this);
  }

  _applyDetailWidth(rawPx, { persist = false } = {}) {
    return applyWorkbenchDetailWidthDom(this, rawPx, { persist });
  }

  resetActiveProject() {
    this.state.selectionEpoch += 1;
    this.state.activeProjectId = null;
    this.state.activeProjectKey = '';
    this.state.versionId = 'all';
    this.state.showArchivedVersions = false;
    this.state.trackerFilter = 0;
    this.state.loadedHierarchyKey = null;
    if (this._bootstrapAbortController) {
      try {
        this._bootstrapAbortController.abort();
      } catch {
        // ignore
      }
      this._bootstrapAbortController = null;
    }
    if (this._archivedVersionsAbortController) {
      try {
        this._archivedVersionsAbortController.abort();
      } catch {
        // ignore
      }
      this._archivedVersionsAbortController = null;
    }
    if (this._listAbortController) {
      try {
        this._listAbortController.abort();
      } catch {
        // ignore
      }
      this._listAbortController = null;
    }
  }

  async init() {
    this._ensureDocumentListeners();
    this._ensureDelegatedListeners();
    await this.loadBootstrapAndIssues();
  }

  dispose() {
    this._listRequestSeq += 1;
    this._detailRequestSeq += 1;
    this._bootstrapRequestSeq += 1;
    this._archivedVersionsSeq += 1;
    this._reconcileSeq += 1;
    abortPendingReconcileRequest(this);
    if (this._bootstrapAbortController) {
      try {
        this._bootstrapAbortController.abort();
      } catch {
        // ignore abort failure
      }
      this._bootstrapAbortController = null;
    }
    if (this._archivedVersionsAbortController) {
      try {
        this._archivedVersionsAbortController.abort();
      } catch {
        // ignore abort failure
      }
      this._archivedVersionsAbortController = null;
    }
    if (this._listAbortController) {
      try {
        this._listAbortController.abort();
      } catch {
        // ignore abort failure
      }
      this._listAbortController = null;
    }
    if (this._detailAbortController) {
      try {
        this._detailAbortController.abort();
      } catch {
        // ignore abort failure
      }
      this._detailAbortController = null;
    }
    this._stopDetailResize();
    this._detailTriggerEl = null;
    if (this._searchDebounceTimer) {
      clearTimeout(this._searchDebounceTimer);
      this._searchDebounceTimer = null;
    }
    const doc = this.mountEl?.ownerDocument || globalThis.document;
    if (this._docListenersBound && doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('keydown', this._onGlobalKeyDown);
      doc.removeEventListener('click', this._onDocumentClick);
      this._docListenersBound = false;
    }
    if (this._delegatedBound && this.mountEl && typeof this.mountEl.removeEventListener === 'function') {
      this.mountEl.removeEventListener('click', this._onDelegatedClick);
      this.mountEl.removeEventListener('input', this._onDelegatedInput);
      this.mountEl.removeEventListener('change', this._onDelegatedChange);
      this.mountEl.removeEventListener('keydown', this._onDelegatedKeyDown);
      this.mountEl.removeEventListener('pointerdown', this._onDelegatedPointerDown);
      this._delegatedBound = false;
    }
    if (this.overlayStack && typeof this.overlayStack.dispose === 'function') {
      this.overlayStack.dispose();
    }
  }

  _ensureDocumentListeners() {
    if (this._docListenersBound) return;
    const doc = this.mountEl?.ownerDocument || globalThis.document;
    if (!doc || typeof doc.addEventListener !== 'function') return;
    doc.addEventListener('keydown', this._onGlobalKeyDown);
    doc.addEventListener('click', this._onDocumentClick);
    this._docListenersBound = true;
  }

  _ensureDelegatedListeners() {
    this._ensureDocumentListeners();
    if (this._delegatedBound) return;
    if (!this.mountEl || typeof this.mountEl.addEventListener !== 'function') return;
    this.mountEl.addEventListener('click', this._onDelegatedClick);
    this.mountEl.addEventListener('input', this._onDelegatedInput);
    this.mountEl.addEventListener('change', this._onDelegatedChange);
    this.mountEl.addEventListener('keydown', this._onDelegatedKeyDown);
    this.mountEl.addEventListener('pointerdown', this._onDelegatedPointerDown);
    this._delegatedBound = true;
  }

  _registerStatuses(statuses) {
    registerStatuses(this, statuses);
  }

  _registerStatusesFromIssues(issues) {
    registerStatusesFromIssues(this, issues);
  }

  _getAvailableStatuses() {
    return getAvailableStatuses(this);
  }

  _needsClosedInPool() {
    return needsClosedInPool(this);
  }

  _getServerStatusParams(wantHierarchy) {
    return getServerStatusParams(this, wantHierarchy);
  }

  _currentHierarchyKey(queryStr = this.state.searchQuery.trim()) {
    return currentHierarchyKey(this, queryStr);
  }

  async loadBootstrapAndIssues() {
    await loadBootstrapAndIssuesFlow(this);
  }

  async reloadIssues(opts = {}) {
    await reloadIssuesFlow(this, opts);
  }

  _matchesLocalQuery(iss, queryLower) {
    return matchesLocalIssueQuery(iss, queryLower);
  }

  _matchesStatusFilter(iss) {
    return matchesIssueStatusFilter(iss, this.state.statusFilterMode, this.state.selectedStatusIds);
  }

  _deriveDisplayMetrics() {
    return deriveWorkbenchMetrics(this.state);
  }

  getFilteredIssues() {
    return this._deriveDisplayMetrics().visibleIssues;
  }

  _clearDetailState() {
    clearDetailState(this);
  }

  async openIssueDetail(issueId, triggerEl = null, opts = {}) {
    await openIssueDetailFlow(this, issueId, triggerEl, opts);
  }

  closeIssueDetail() {
    closeIssueDetailFlow(this);
  }

  async submitIssueUpdate(issueId, patch, triggerEl = null) {
    await submitIssueUpdateFlow(this, issueId, patch, triggerEl);
  }

  stageTimesheetEntry(entry) {
    stageTimesheetEntryFlow(this, entry);
  }

  openImagePreviewModal(payload, triggerEl = null) {
    openImagePreviewModalFlow(this, payload, triggerEl);
  }

  openTimesheetModal(triggerEl = null) {
    openTimesheetModalFlow(this, triggerEl);
  }

  openReconcileModal(triggerEl = null) {
    openReconcileModalFlow(this, triggerEl);
  }

  async commitStagedTimesheet(opts = {}) {
    await commitStagedTimesheetFlow(this, opts);
  }

  _syncSelectedCardHighlight() {
    syncSelectedCardHighlight(this);
  }

  _handleShortcuts(event) {
    handleWorkbenchShortcuts(this, event);
  }

  _closeOpenMenu(opts = {}) {
    closeOpenMenu(this, opts);
  }

  _renderDropdownById(menuId, metrics = null) {
    renderDropdownByIdDom(this, menuId, metrics);
  }

  _handleDocumentClick(event) {
    handleWorkbenchDocumentClick(this, event);
  }

  _toggleDropdownMenu(menuId, triggerEl) {
    toggleDropdownMenu(this, menuId, triggerEl);
  }

  _getSelectedVersionLabel() {
    return getSelectedVersionLabel(this.state);
  }

  _getSelectedStatusLabel() {
    return getSelectedStatusLabel(this.state, this._discoveredStatusesById);
  }

  _getSelectedScopeLabel() {
    return getSelectedScopeLabel(this.state);
  }

  _getSelectedTrackerLabel(metrics = null) {
    return getSelectedTrackerLabel(this.state, metrics || this._deriveDisplayMetrics());
  }

  _hasActiveFilters() {
    return hasActiveWorkbenchFilters(this.state);
  }

  _renderScopeListboxMarkup() {
    return renderScopeListboxMarkup(this.state);
  }

  _renderActivityListboxMarkup() {
    return renderActivityListboxMarkup(this.state);
  }

  _renderTrackerListboxMarkup(metrics = null) {
    return renderTrackerListboxMarkup(this.state, metrics || this._deriveDisplayMetrics());
  }

  _renderTransitionListboxMarkup() {
    return renderTransitionListboxMarkup(this.state, this._discoveredStatusesById);
  }

  _renderTransitionDropdown() {
    renderTransitionDropdownDom(this);
  }

  _renderVersionListboxMarkup() {
    return renderVersionListboxMarkup(this.state);
  }

  _renderStatusListboxMarkup(metrics = null) {
    return renderStatusListboxMarkup(this.state, metrics || this._deriveDisplayMetrics(), this._getAvailableStatuses());
  }

  _renderKanban(filteredIssues) {
    return renderKanbanMarkup(this.state, filteredIssues);
  }

  _renderListTable(filteredIssues) {
    return renderListTableMarkup(this.state, filteredIssues);
  }

  _renderHierarchyTreegrid() {
    return renderHierarchyTreegridMarkup(this.state);
  }

  _renderLinkedMrsSection() {
    return renderLinkedMrsMarkup(this);
  }

  _renderDetailPanel() {
    return renderDetailPanelMarkup(this);
  }

  _renderActiveModal() {
    return renderWorkbenchModalMarkup(this.state);
  }

  _ensureShell() {
    return ensureWorkbenchShell(this);
  }

  _renderVersionDropdown() {
    renderVersionDropdownDom(this);
  }

  _renderStatusDropdown(metrics = null) {
    renderStatusDropdownDom(this, metrics);
  }

  _renderScopeDropdown() {
    renderScopeDropdownDom(this);
  }

  _renderTrackerDropdown(metrics = null) {
    renderTrackerDropdownDom(this, metrics);
  }

  _renderFilterReset() {
    renderFilterResetDom(this);
  }

  _renderActivityDropdown() {
    renderActivityDropdownDom(this);
  }

  _renderToolbarStats(metrics = null) {
    renderToolbarStatsDom(this, metrics);
  }

  _renderViewTabs() {
    renderViewTabsDom(this);
  }

  _renderBanner() {
    renderBannerDom(this);
  }

  _syncToolbarAndBanner(metrics = null) {
    syncWorkbenchToolbarAndBannerDom(this, metrics);
  }

  _renderMainStage(metrics = null) {
    renderMainStageDom(this, metrics);
  }

  _renderLinkedMrsRegion() {
    renderLinkedMrsRegionDom(this);
  }

  _renderDetailRegion() {
    renderDetailRegionDom(this);
  }

  _renderModalRegion() {
    renderModalRegionDom(this);
  }

  _syncThemeDom() {
    syncWorkbenchThemeDom(this);
  }

  /**
   * Non-destructively synchronizes all partitioned regions while preserving persistent shell elements
   * (`search-input`, `version-trigger`, and `status-trigger`). Safe on minimal stub `mountEl` objects.
   */
  render() {
    if (!this.mountEl) return;
    if (!this._ensureShell()) return;
    this._syncThemeDom();

    const searchInput = this.mountEl.querySelector('[data-role="search-input"]');
    const doc = this.mountEl.ownerDocument || globalThis.document;
    if (searchInput && doc?.activeElement !== searchInput && searchInput.value !== this.state.searchQuery) {
      searchInput.value = this.state.searchQuery;
    }

    const metrics = this._deriveDisplayMetrics();
    this._syncToolbarAndBanner(metrics);
    this._renderMainStage(metrics);
    this._renderDetailRegion();
    this._renderModalRegion();
  }

  async _applyStatusFilterChange(opts = {}) {
    await applyStatusFilterChangeFlow(this, opts);
  }

  async _handleToggleArchivedVersions() {
    await toggleArchivedVersionsFlow(this);
  }

  async _handleDelegatedClick(event) {
    await handleWorkbenchDelegatedClick(this, event);
  }

  _handleDelegatedInput(event) {
    handleWorkbenchDelegatedInput(this, event);
  }

  _applyDebouncedSearch() {
    applyWorkbenchDebouncedSearch(this);
  }

  _handleDelegatedPointerDown(event) {
    handleWorkbenchDelegatedPointerDown(this, event);
  }

  _handleDelegatedChange(event) {
    handleWorkbenchDelegatedChange(this, event);
  }

  _handleDelegatedKeyDown(event) {
    handleWorkbenchDelegatedKeyDown(this, event);
  }
}
