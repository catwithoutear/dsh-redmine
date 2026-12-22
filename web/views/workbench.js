import { isImeComposing, OverlayStackController } from '../core/overlay-stack.js';

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function statusBadgeTone(statusObj) {
  if (!statusObj) return 'todo';
  if (statusObj.isOnHold || Number(statusObj.id) === 17) return 'onhold';
  if (statusObj.columnKey === 'doing') return 'doing';
  if (statusObj.columnKey === 'review') return 'review';
  if (statusObj.columnKey === 'done') return 'done';
  return 'todo';
}

const KANBAN_COLUMNS = Object.freeze([
  { key: 'todo', title: '待处理', defaultTargetStatusId: 1 },
  { key: 'doing', title: '进行中', defaultTargetStatusId: 2 },
  { key: 'review', title: '待验证 / 待合入', defaultTargetStatusId: 3 },
  { key: 'done', title: '已关闭', defaultTargetStatusId: 5 },
]);

const COLUMN_SORT_ORDER = Object.freeze({
  todo: 0,
  doing: 1,
  review: 2,
  done: 3,
});

const KANBAN_COL_PAGE_SIZE = 50;
const LIST_PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 120;

const DETAIL_WIDTH_STORAGE_KEY = 'dsh-redmine:detail-width';
const DETAIL_MIN_WIDTH = 360;
const DETAIL_DEFAULT_WIDTH = 520;
const DETAIL_MAX_RATIO = 0.85;
const DETAIL_RESIZE_STEP = 40;
const SAFE_ATTACHMENT_SRC_RE = /^\/api\/redmine\/attachments\/\d+$/;

const SCOPE_LABELS = Object.freeze({
  sole: '仅我独担',
  collab: '含多人协作',
  watched: '我关注的',
  reported: '我报告的',
  all: '全项目',
});

const ACTIVITY_KIND_LABELS = Object.freeze({
  status_and_comment: '状态变更与评论',
  status: '状态变更',
  comment: '新增评论',
  updated: '单据更新',
});

const MR_STATE_LABELS = Object.freeze({
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
});

const MR_CHECKS_LABELS = Object.freeze({
  success: 'Pipeline 通过',
  pending: 'Pipeline 运行中',
  failure: 'Pipeline 失败',
  none: '无流水线',
});

const MR_REVIEW_LABELS = Object.freeze({
  approved: '已批准',
  'changes-requested': '待修改',
  'review-required': '待评审',
});

function mrStateTone(mr) {
  if (mr?.draft) return 'todo';
  if (mr?.state === 'merged') return 'done';
  if (mr?.state === 'closed') return 'onhold';
  return 'doing';
}

function mrChecksTone(checksRollup) {
  if (checksRollup === 'success') return 'done';
  if (checksRollup === 'failure') return 'danger';
  if (checksRollup === 'pending') return 'review';
  return 'todo';
}

function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

const BRANCH_STATE_LABELS = Object.freeze({
  root: '主任务分支',
  aligned: '与父单分支一致',
  subbranch: '派生子分支',
  mismatch: '与父单分支不一致',
  missing: '未填写分支',
  unknown: '父单无权限核对',
});

function createDefaultColumnLimits() {
  return {
    todo: KANBAN_COL_PAGE_SIZE,
    doing: KANBAN_COL_PAGE_SIZE,
    review: KANBAN_COL_PAGE_SIZE,
    done: KANBAN_COL_PAGE_SIZE,
  };
}

function isStatusDone(statusObj) {
  if (!statusObj) return false;
  const id = Number(statusObj.id);
  return id === 3 || id === 5 || Boolean(statusObj.isClosed);
}

/**
 * Dual-mode DBackup Redmine Workbench (`web/views/workbench.js`).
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

    this.state = {
      themeMode: initThemeMode,
      theme: initResolvedTheme,
      themeOverride: Boolean(opts.themeOverride || initThemeMode !== 'auto'),
      viewMode: 'kanban', // 'kanban' | 'list' | 'hierarchy'
      versionId: 'all',
      statusFilterMode: 'active', // 'active' | 'all' | 'review' | 'custom'
      selectedStatusIds: new Set(),
      includeClosed: false, // always synced with `_needsClosedInPool()`
      loadedIncludeClosed: false,
      serverStatusFilterKey: '',
      showArchivedVersions: false,
      scope: 'sole', // 'sole' | 'collab' | 'all'
      trackerFilter: 0, // 0 = 全部
      searchQuery: '',
      serverSearchQuery: '',
      openMenuId: null, // 'version' | 'scope' | 'status' | 'tracker' | 'transition' | null

      isLoadingIssues: false,
      poolTruncated: false,
      totalUpstreamCount: 0,
      loadedHierarchyKey: null,
      columnLimits: createDefaultColumnLimits(),
      listLimit: LIST_PAGE_SIZE,

      bootstrap: null,
      issues: [],
      trackerCounts: { 0: 0 },
      sprintProgress: { doneCount: 0, totalCount: 0 },
      hierarchyRoots: [],
      collapsedNodeIds: new Set(),

      selectedIssueId: null,
      detailIssueId: null,
      detailLoading: false,
      detailError: '',
      activeDetail: null,
      linkedMrsLoading: false,
      linkedMrsData: null,
      activeDetailTab: 'overview', // 'overview' | 'relations' | 'wiki' | 'triage' | 'comments'
      detailExpanded: false,
      detailWidthPx: this._readSavedDetailWidth(),

      /** @type {Map<number, string>} Per-issue isolated unsent comment drafts */
      draftCommentsByIssue: new Map(),
      commentPreviewHtml: '',

      activeModal: null,
      stagedTimesheet: [],
      activityItems: [],
      bannerMessage: '',
      loadErrorMessage: '',
    };

    this._onOwnIssueMutation = typeof opts.onOwnIssueMutation === 'function' ? opts.onOwnIssueMutation : null;
    this._onMarkActivityRead = typeof opts.onMarkActivityRead === 'function' ? opts.onMarkActivityRead : null;
    this._onMarkActivityIssueRead = typeof opts.onMarkActivityIssueRead === 'function' ? opts.onMarkActivityIssueRead : null;

    this._discoveredStatusesById = new Map();
    this._listAbortController = null;
    this._listRequestSeq = 0;
    this._detailAbortController = null;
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
    const doc = this.mountEl?.ownerDocument || globalThis.document;
    const win = doc?.defaultView || globalThis.window;
    const root = doc?.documentElement;
    if (root) {
      const attr = String(root.getAttribute('data-theme') || root.getAttribute('data-color-scheme') || '').toLowerCase();
      if (attr === 'light') return 'light';
      if (attr === 'dark') return 'dark';
      if (root.classList?.contains?.('light')) return 'light';
      if (root.classList?.contains?.('dark')) return 'dark';
    }
    if (win?.matchMedia && win.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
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
    try {
      const win = this.mountEl?.ownerDocument?.defaultView || globalThis.window;
      const raw = win?.localStorage?.getItem(DETAIL_WIDTH_STORAGE_KEY);
      const parsed = Number.parseInt(String(raw ?? ''), 10);
      if (Number.isFinite(parsed) && parsed >= DETAIL_MIN_WIDTH && parsed <= 1400) {
        return parsed;
      }
    } catch {
      // ignore storage errors in private/stub environments
    }
    return DETAIL_DEFAULT_WIDTH;
  }

  _saveDetailWidth(px) {
    try {
      const win = this.mountEl?.ownerDocument?.defaultView || globalThis.window;
      win?.localStorage?.setItem(DETAIL_WIDTH_STORAGE_KEY, String(Math.round(px)));
    } catch {
      // ignore storage errors
    }
  }

  _clampedDetailWidth(rawPx) {
    const numeric = Number.isFinite(Number(rawPx)) ? Math.round(Number(rawPx)) : DETAIL_DEFAULT_WIDTH;
    const wsEl = this.mountEl?.querySelector ? this.mountEl.querySelector('.rm-workspace') : null;
    const win = this.mountEl?.ownerDocument?.defaultView || globalThis.window;
    const wsWidth =
      (wsEl && typeof wsEl.getBoundingClientRect === 'function' ? wsEl.getBoundingClientRect().width : 0) ||
      Number(win?.innerWidth || 0);
    const maxW = wsWidth > 0 ? Math.max(DETAIL_MIN_WIDTH, Math.floor(wsWidth * DETAIL_MAX_RATIO)) : 1400;
    return Math.min(maxW, Math.max(DETAIL_MIN_WIDTH, numeric));
  }

  _stopDetailResize() {
    if (typeof this._resizeCleanup === 'function') {
      const fn = this._resizeCleanup;
      this._resizeCleanup = null;
      fn();
    }
  }

  _applyDetailWidth(rawPx, { persist = false } = {}) {
    const next = this._clampedDetailWidth(rawPx);
    this.state.detailWidthPx = next;
    const panelEl = this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="detail-panel"]') : null;
    if (panelEl?.style && typeof panelEl.style.setProperty === 'function') {
      panelEl.style.setProperty('--rm-detail-width', `${next}px`);
    }
    if (persist) {
      this._saveDetailWidth(next);
    }
    return next;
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
    if (!Array.isArray(statuses)) return;
    for (const s of statuses) {
      const sid = Number(s?.id);
      if (!Number.isInteger(sid) || sid <= 0) continue;
      this._discoveredStatusesById.set(sid, {
        id: sid,
        name: String(s.name || ''),
        displayLabelZh: String(s.displayLabelZh || s.name || ''),
        columnKey: s.columnKey || 'todo',
        isClosed: Boolean(s.isClosed),
        isOnHold: Boolean(s.isOnHold),
      });
    }
  }

  _registerStatusesFromIssues(issues) {
    if (!Array.isArray(issues)) return;
    for (const iss of issues) {
      if (iss?.status) {
        const sid = Number(iss.status.id);
        if (Number.isInteger(sid) && sid > 0 && !this._discoveredStatusesById.has(sid)) {
          this._discoveredStatusesById.set(sid, {
            id: sid,
            name: String(iss.status.name || ''),
            displayLabelZh: String(iss.status.displayLabelZh || iss.status.name || ''),
            columnKey: iss.status.columnKey || 'todo',
            isClosed: Boolean(iss.status.isClosed),
            isOnHold: Boolean(iss.status.isOnHold),
          });
        }
      }
    }
  }

  _getAvailableStatuses() {
    if (Array.isArray(this.state.bootstrap?.statuses)) {
      for (const s of this.state.bootstrap.statuses) {
        const sid = Number(s?.id);
        if (Number.isInteger(sid) && sid > 0 && !this._discoveredStatusesById.has(sid)) {
          this._registerStatuses([s]);
        }
      }
    }
    this._registerStatusesFromIssues(this.state.issues);
    return [...this._discoveredStatusesById.values()].sort((a, b) => {
      const colDiff = (COLUMN_SORT_ORDER[a.columnKey] ?? 9) - (COLUMN_SORT_ORDER[b.columnKey] ?? 9);
      if (colDiff !== 0) return colDiff;
      return a.id - b.id;
    });
  }

  _needsClosedInPool() {
    const mode = this.state.statusFilterMode;
    if (mode === 'all') return true;
    if (mode === 'active' || mode === 'review') return false;
    if (mode === 'custom') {
      for (const sid of this.state.selectedStatusIds) {
        const meta = this._discoveredStatusesById.get(Number(sid));
        if (meta?.isClosed || Number(sid) === 5) return true;
      }
      return false;
    }
    return false;
  }

  _getServerStatusParams(wantHierarchy) {
    if (!wantHierarchy) {
      return { statusIds: [], statusColumn: '', filterKey: '' };
    }
    if (this.state.statusFilterMode === 'review') {
      return { statusIds: [], statusColumn: 'review', filterKey: 'col:review' };
    }
    if (this.state.statusFilterMode === 'custom' && this.state.selectedStatusIds.size > 0) {
      const sorted = [...this.state.selectedStatusIds].map(Number).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
      return { statusIds: sorted, statusColumn: '', filterKey: `ids:${sorted.join(',')}` };
    }
    return { statusIds: [], statusColumn: '', filterKey: '' };
  }

  _currentHierarchyKey(queryStr = this.state.searchQuery.trim()) {
    const needClosed = this._needsClosedInPool();
    const sp = this._getServerStatusParams(true);
    return `${this.state.versionId}:${this.state.scope}:${needClosed ? '1' : '0'}:${sp.filterKey}:${queryStr}`;
  }

  async loadBootstrapAndIssues() {
    const reqSeq = ++this._bootstrapRequestSeq;
    const bootstrap = await this.api.getBootstrap({
      includeClosedVersions: this.state.showArchivedVersions,
    });
    if (reqSeq !== this._bootstrapRequestSeq) return;
    this.state.bootstrap = bootstrap;
    this._registerStatuses(bootstrap?.statuses);
    if (!this.themeManagedExternally && bootstrap?.theme) {
      this.setTheme(bootstrap.theme);
    }
    if (bootstrap && bootstrap.configured === false) {
      this._listRequestSeq += 1;
      if (this._listAbortController) {
        try {
          this._listAbortController.abort();
        } catch {
          // ignore
        }
        this._listAbortController = null;
      }
      this._clearDetailState();
      this.state.isLoadingIssues = false;
      this.state.loadErrorMessage = '';
      this.state.loadedIncludeClosed = false;
      this.state.serverStatusFilterKey = '';
      this.state.issues = [];
      this.state.trackerCounts = { 0: 0 };
      this.state.sprintProgress = { doneCount: 0, totalCount: 0 };
      this.state.hierarchyRoots = [];
      this.state.loadedHierarchyKey = null;
      this.render();
      return;
    }
    await this.reloadIssues();
  }

  async reloadIssues({ forceServerQuery = false } = {}) {
    const seq = ++this._listRequestSeq;
    if (this._listAbortController) {
      try {
        this._listAbortController.abort();
      } catch {
        // ignore
      }
      this._listAbortController = null;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._listAbortController = controller;

    const wantHierarchy = this.state.viewMode === 'hierarchy';
    const trimmedQuery = String(this.state.searchQuery || '').trim();
    const qParam = wantHierarchy || forceServerQuery ? trimmedQuery : '';
    const requestIncludeClosed = this._needsClosedInPool();
    this.state.includeClosed = requestIncludeClosed;
    const statusParams = this._getServerStatusParams(wantHierarchy);
    const requestHierarchyKey = this._currentHierarchyKey(qParam);

    this.state.isLoadingIssues = true;
    this.state.loadErrorMessage = '';
    this._syncToolbarAndBanner();

    try {
      const listDto = await this.api.listIssues({
        versionId: this.state.versionId,
        scope: this.state.scope,
        q: qParam,
        includeHierarchy: wantHierarchy,
        includeClosed: requestIncludeClosed,
        statusIds: statusParams.statusIds,
        statusColumn: statusParams.statusColumn,
        signal: controller ? controller.signal : undefined,
      });

      if (seq !== this._listRequestSeq) return;
      if (this._listAbortController === controller) {
        this._listAbortController = null;
      }

      this.state.issues = Array.isArray(listDto.issues) ? listDto.issues : [];
      this._registerStatusesFromIssues(this.state.issues);
      this.state.trackerCounts = listDto.trackerCounts || { 0: this.state.issues.length };
      this.state.sprintProgress = listDto.sprintProgress || { doneCount: 0, totalCount: this.state.issues.length };
      this.state.poolTruncated = Boolean(listDto.poolTruncated);
      this.state.totalUpstreamCount = Number(listDto.totalUpstreamCount || this.state.issues.length);
      this.state.serverSearchQuery = qParam;
      this.state.loadedIncludeClosed = requestIncludeClosed;
      this.state.serverStatusFilterKey = statusParams.filterKey;

      if (wantHierarchy) {
        this.state.hierarchyRoots = listDto.hierarchyRoots || [];
        this.state.loadedHierarchyKey = requestHierarchyKey;
      } else {
        this.state.hierarchyRoots = [];
        this.state.loadedHierarchyKey = null;
      }

      this.state.columnLimits = createDefaultColumnLimits();
      this.state.listLimit = LIST_PAGE_SIZE;
      this.state.isLoadingIssues = false;
      this.state.loadErrorMessage = '';

      const metrics = this._deriveDisplayMetrics();
      this._syncToolbarAndBanner(metrics);
      this._renderMainStage(metrics);
    } catch (err) {
      if (this._listAbortController === controller) {
        this._listAbortController = null;
      }
      if (err?.name === 'AbortError' || seq !== this._listRequestSeq) {
        return;
      }
      this.state.isLoadingIssues = false;
      this.state.loadErrorMessage = err?.message || '加载单据列表失败';
      this._syncToolbarAndBanner();
    }
  }

  _matchesLocalQuery(iss, queryLower) {
    if (!queryLower) return true;
    if (String(iss.id).includes(queryLower) || `#${iss.id}` === queryLower) return true;
    if (String(iss.subject || '').toLowerCase().includes(queryLower)) return true;
    if (String(iss.tracker?.name || '').toLowerCase().includes(queryLower)) return true;
    if (String(iss.status?.name || '').toLowerCase().includes(queryLower)) return true;
    if (String(iss.status?.displayLabelZh || '').toLowerCase().includes(queryLower)) return true;
    if (String(iss.version?.name || '').toLowerCase().includes(queryLower)) return true;
    if (Array.isArray(iss.assignees)) {
      for (const a of iss.assignees) {
        if (String(a?.name || '').toLowerCase().includes(queryLower)) return true;
      }
    }
    const cfs = iss.customFields;
    if (cfs && typeof cfs === 'object') {
      for (const [key, val] of Object.entries(cfs)) {
        if (key === 'extraFields' && val && typeof val === 'object') {
          for (const extraVal of Object.values(val)) {
            const text = Array.isArray(extraVal) ? extraVal.join(' ') : String(extraVal ?? '');
            if (text.toLowerCase().includes(queryLower)) return true;
          }
          continue;
        }
        const text = Array.isArray(val) ? val.join(' ') : String(val ?? '');
        if (text.toLowerCase().includes(queryLower)) return true;
      }
    }
    return false;
  }

  _matchesStatusFilter(iss) {
    const mode = this.state.statusFilterMode;
    if (mode === 'all') return true;
    if (mode === 'active') return !iss.status?.isClosed;
    if (mode === 'review') return iss.status?.columnKey === 'review';
    if (mode === 'custom') {
      if (this.state.selectedStatusIds.size === 0) return !iss.status?.isClosed;
      return this.state.selectedStatusIds.has(Number(iss.status?.id));
    }
    return true;
  }

  /**
   * Derives single-source `searchMatched`, `statusCounts`, `statusMatched`, `visibleIssues`,
   * `trackerCounts`, and `sprintProgress`.
   * Skips redundant local filtering when `viewMode === 'hierarchy'` or when `serverSearchQuery` already
   * matches `searchQuery.trim()` (preserving server-side description matches).
   */
  _deriveDisplayMetrics() {
    const trimmed = String(this.state.searchQuery || '').trim();
    const useLocalSearch =
      this.state.viewMode !== 'hierarchy' &&
      Boolean(trimmed) &&
      !(this.state.serverSearchQuery && this.state.serverSearchQuery === trimmed);

    const searchMatched = useLocalSearch
      ? this.state.issues.filter((iss) => this._matchesLocalQuery(iss, trimmed.toLowerCase()))
      : this.state.issues;

    const statusCounts = {};
    for (const iss of searchMatched) {
      const sid = Number(iss.status?.id || 0);
      if (sid > 0) {
        statusCounts[sid] = (statusCounts[sid] || 0) + 1;
      }
    }

    const statusMatched =
      this.state.viewMode === 'hierarchy'
        ? searchMatched
        : searchMatched.filter((iss) => this._matchesStatusFilter(iss));

    const trackerCounts = { 0: statusMatched.length };
    for (const t of this.state.bootstrap?.trackers || []) {
      trackerCounts[t.id] = 0;
    }
    let doneCount = 0;
    for (const iss of statusMatched) {
      const tid = Number(iss.tracker?.id || 0);
      trackerCounts[tid] = (trackerCounts[tid] || 0) + 1;
      if (isStatusDone(iss.status)) {
        doneCount += 1;
      }
    }

    const visibleIssues =
      this.state.trackerFilter === 0
        ? statusMatched
        : statusMatched.filter((iss) => iss.tracker.id === this.state.trackerFilter);

    return {
      searchMatched,
      statusCounts,
      statusMatched,
      visibleIssues,
      trackerCounts,
      sprintProgress: {
        doneCount,
        totalCount: statusMatched.length,
      },
    };
  }

  getFilteredIssues() {
    return this._deriveDisplayMetrics().visibleIssues;
  }

  _clearDetailState() {
    this._stopDetailResize();
    if (this.state.openMenuId === 'transition') {
      this._closeOpenMenu({ restoreFocus: false });
    }
    this._detailRequestSeq += 1;
    if (this._detailAbortController) {
      try {
        this._detailAbortController.abort();
      } catch {
        // ignore
      }
      this._detailAbortController = null;
    }
    this._detailTriggerEl = null;
    this.state.detailIssueId = null;
    this.state.detailLoading = false;
    this.state.detailError = '';
    this.state.activeDetail = null;
    this.state.linkedMrsLoading = false;
    this.state.linkedMrsData = null;
    this.state.detailExpanded = false;
    this.state.selectedIssueId = null;
    this.state.commentPreviewHtml = '';
    this._syncSelectedCardHighlight();
    this._renderDetailRegion();
  }

  async openIssueDetail(issueId, triggerEl = null, { preserveTrigger = false } = {}) {
    const id = Number(issueId);
    if (!Number.isInteger(id) || id <= 0) return;

    if (this.state.openMenuId === 'transition') {
      this._closeOpenMenu({ restoreFocus: false });
    }

    const seq = ++this._detailRequestSeq;
    if (this._detailAbortController) {
      try {
        this._detailAbortController.abort();
      } catch {
        // ignore
      }
      this._detailAbortController = null;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this._detailAbortController = controller;

    if (!preserveTrigger) {
      const candidate = triggerEl || this.mountEl?.ownerDocument?.activeElement || null;
      const insideDrawer =
        candidate &&
        typeof candidate.closest === 'function' &&
        Boolean(candidate.closest('[data-role="detail-panel"]'));
      if (candidate && !insideDrawer) {
        this._detailTriggerEl = candidate;
      } else if (!triggerEl) {
        this._detailTriggerEl = null;
      }
    }

    const isSameIssue = this.state.activeDetail?.id === id;
    this.state.selectedIssueId = id;
    this.state.detailIssueId = id;
    this.state.detailLoading = true;
    this.state.detailError = '';
    this.state.commentPreviewHtml = '';
    if (!isSameIssue) {
      this.state.activeDetail = null;
      this.state.linkedMrsData = null;
      this.state.activeDetailTab = 'overview';
    }
    this.state.linkedMrsLoading = false;

    this._syncSelectedCardHighlight();
    this._renderDetailRegion();

    const drawerEl = this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="detail-panel"]') : null;
    this.overlayStack.push({
      id: 'detail-drawer',
      containerEl: drawerEl,
      getContainerEl: () => (this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="detail-panel"]') : null),
      triggerEl: this._detailTriggerEl,
      trapFocus: false,
      onClose: () => {
        this._clearDetailState();
      },
    });

    try {
      const { issue } = await this.api.getIssueDetail(id, {
        sessionId: this.sessionId || undefined,
        includeSubtree: false,
        signal: controller ? controller.signal : undefined,
      });
      if (seq !== this._detailRequestSeq) return;
      this.state.activeDetail = issue;
      this.state.detailLoading = false;
      this.state.detailError = '';
      this._renderDetailRegion();

      if (typeof this.api?.getIssueLinkedMrs === 'function') {
        this.state.linkedMrsLoading = true;
        void this.api
          .getIssueLinkedMrs(id, {
            sessionId: this.sessionId || undefined,
            signal: controller ? controller.signal : undefined,
          })
          .then((linked) => {
            if (seq !== this._detailRequestSeq) return;
            this.state.linkedMrsData = linked || null;
            this.state.linkedMrsLoading = false;
            if (this.state.activeDetail?.id === id) {
              this._renderLinkedMrsRegion();
            }
          })
          .catch(() => {
            if (seq !== this._detailRequestSeq) return;
            this.state.linkedMrsLoading = false;
          })
          .finally(() => {
            if (this._detailAbortController === controller) {
              this._detailAbortController = null;
            }
          });
      } else if (this._detailAbortController === controller) {
        this._detailAbortController = null;
      }
    } catch (err) {
      if (this._detailAbortController === controller) {
        this._detailAbortController = null;
      }
      if (err?.name === 'AbortError' || seq !== this._detailRequestSeq) {
        return;
      }
      this.state.detailLoading = false;
      this.state.detailError = err?.message || '加载单据详情失败';
      this.state.activeDetail = null;
      this._renderDetailRegion();
    }
  }

  closeIssueDetail() {
    this.overlayStack.remove('detail-drawer', { restoreFocus: true });
    this._clearDetailState();
  }

  /**
   * Attempts status transition or update; on 422 missing required fields, opens empty-field modal
   * (`values[field.key] = ""` without prefilling fake default values).
   */
  async submitIssueUpdate(issueId, patch, triggerEl = null) {
    if (this.state.openMenuId === 'transition') {
      this._closeOpenMenu({ restoreFocus: false });
    }
    try {
      const { issue } = await this.api.updateIssue(issueId, {
        ...patch,
        sessionId: this.sessionId || undefined,
        expectedUpdatedOnUtc:
          this.state.activeDetail?.id === issueId ? this.state.activeDetail.updatedOnUtc : undefined,
      });

      // Clear per-issue comment draft ONLY when a comment submission succeeded with HTTP 200
      if (patch.commentMd && String(patch.commentMd).trim()) {
        this.state.draftCommentsByIssue.delete(Number(issueId));
        this.state.commentPreviewHtml = '';
      }

      if (this.state.activeDetail?.id === Number(issueId)) {
        this.state.activeDetail = issue;
        this._renderDetailRegion();
      }
      if (this._onOwnIssueMutation) {
        this._onOwnIssueMutation(Number(issueId), issue?.updatedOnUtc || new Date().toISOString());
      }
      this.state.bannerMessage = `单据 #${issueId} 已更新为 ${issue.status.displayLabelZh}`;
      await this.reloadIssues({ forceServerQuery: Boolean(this.state.serverSearchQuery) });
    } catch (err) {
      if (err?.status === 422 && err?.payload?.code === 'MISSING_REQUIRED_FIELDS') {
        const missingFields = err.payload.missingFields || [];
        const emptyValues = {};
        for (const f of missingFields) {
          emptyValues[f.key] = ''; // Strictly empty initial value
        }
        this.state.activeModal = {
          type: 'missing_fields',
          issueId: Number(issueId),
          pendingPatch: patch,
          missingFields,
          values: emptyValues,
        };
        this._renderModalRegion();
        const modalEl = this.mountEl.querySelector('[data-role="active-modal"]');
        this.overlayStack.push({
          id: 'modal-missing-fields',
          containerEl: modalEl,
          getContainerEl: () => this.mountEl.querySelector('[data-role="active-modal"]'),
          triggerEl,
          trapFocus: true,
          onClose: () => {
            this.state.activeModal = null;
            this._renderModalRegion();
          },
        });
        return;
      }

      if (err?.status === 409 && err?.payload?.latestIssue) {
        if (this.state.activeDetail?.id === Number(issueId)) {
          this.state.activeDetail = err.payload.latestIssue;
          this._renderDetailRegion();
        }
        this.state.bannerMessage = err.payload.message || '单据状态发生冲突，已同步最新远端详情（本地未发草稿已保留）';
        await this.reloadIssues({ forceServerQuery: Boolean(this.state.serverSearchQuery) });
        return;
      }

      this.state.bannerMessage = err?.message || '更新单据失败';
      this._renderBanner();
    }
  }

  stageTimesheetEntry({ spentOn, issueId, subject, hours, activityId = 27, comments = '' }) {
    const today =
      this.state.bootstrap?.activeDaySummary?.spentOn ||
      new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const clientEntryId = `ce-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.state.stagedTimesheet.push({
      clientEntryId,
      spentOn: spentOn || today,
      issueId: Number(issueId),
      subject: String(subject || `#${issueId}`),
      hours: Number(hours || 1.0),
      activityId: Number(activityId),
      comments: String(comments || ''),
      forceCreate: false,
    });
    this._renderToolbarStats();
    this.openTimesheetModal();
  }

  openImagePreviewModal({ src, filename = '附件图片', alt = '' }, triggerEl = null) {
    const safeSrc = String(src || '');
    if (!SAFE_ATTACHMENT_SRC_RE.test(safeSrc)) return;
    this.state.activeModal = {
      type: 'image_preview',
      src: safeSrc,
      filename: String(filename || '附件图片'),
      alt: String(alt || filename || '附件图片'),
    };
    this._renderModalRegion();
    const modalEl = this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="active-modal"]') : null;
    this.overlayStack.push({
      id: 'modal-image-preview',
      containerEl: modalEl,
      getContainerEl: () => (this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="active-modal"]') : null),
      triggerEl,
      trapFocus: true,
      onClose: () => {
        this.state.activeModal = null;
        this._renderModalRegion();
      },
    });
  }

  openTimesheetModal(triggerEl = null) {
    const existingBatchKey =
      this.state.activeModal?.type === 'timesheet'
        ? this.state.activeModal.batchIdempotencyKey
        : `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.state.activeModal = {
      type: 'timesheet',
      batchIdempotencyKey: existingBatchKey,
    };
    this._renderModalRegion();
    const modalEl = this.mountEl.querySelector('[data-role="active-modal"]');
    this.overlayStack.push({
      id: 'modal-timesheet',
      containerEl: modalEl,
      getContainerEl: () => this.mountEl.querySelector('[data-role="active-modal"]'),
      triggerEl,
      trapFocus: true,
      onClose: () => {
        this.state.activeModal = null;
        this._renderModalRegion();
      },
    });
  }

  /**
   * Submits staged timesheet entries and removes ONLY committed clientEntryIds,
   * leaving potentialDuplicates (with opt-in forceCreate) and failed entries intact in the staging queue.
   */
  async commitStagedTimesheet({ allowOverQuota = false } = {}) {
    if (this.state.stagedTimesheet.length === 0) return;
    const batchKey = this.state.activeModal?.batchIdempotencyKey || `batch-${Date.now()}`;

    try {
      const res = await this.api.commitTimesheet({
        batchIdempotencyKey: batchKey,
        allowOverQuota,
        entries: this.state.stagedTimesheet.map((item) => ({
          clientEntryId: item.clientEntryId,
          spentOn: item.spentOn,
          issueId: item.issueId,
          hours: item.hours,
          activityId: item.activityId,
          comments: item.comments,
          forceCreate: item.forceCreate,
        })),
      });

      const committedIds = new Set(res.committed.map((c) => c.clientEntryId));
      const dupMap = new Map(res.potentialDuplicates.map((d) => [d.clientEntryId, d]));
      const failMap = new Map(res.failed.map((f) => [f.clientEntryId, f]));

      this.state.stagedTimesheet = this.state.stagedTimesheet
        .filter((item) => !committedIds.has(item.clientEntryId))
        .map((item) => {
          const dup = dupMap.get(item.clientEntryId);
          if (dup) {
            return {
              ...item,
              duplicateHint: `当日已有同额工时 (#${dup.existingTimeEntryId})，若确为分段工时请勾选“确认新增分段工时”后重提`,
            };
          }
          const fail = failMap.get(item.clientEntryId);
          if (fail) {
            return {
              ...item,
              duplicateHint: `提交失败：${fail.message}`,
            };
          }
          return item;
        });

      this.state.bannerMessage = `已成功提交 ${res.committed.length} 笔工时${
        this.state.stagedTimesheet.length > 0 ? `，剩余 ${this.state.stagedTimesheet.length} 笔待核对` : ''
      }`;
      this._renderModalRegion();
      this._renderToolbarStats();
      await this.loadBootstrapAndIssues();
    } catch (err) {
      this.state.bannerMessage = err?.payload?.message || err?.message || '工时提交未通过预检';
      this._renderBanner();
    }
  }

  _syncSelectedCardHighlight() {
    if (!this.mountEl || typeof this.mountEl.querySelectorAll !== 'function') return;
    const mainEl = this.mountEl.querySelector('[data-region="main"]') || this.mountEl;
    const prevSelected = mainEl.querySelectorAll('[data-issue-card][data-selected="true"]');
    for (const el of prevSelected) {
      if (Number(el.getAttribute('data-issue-card')) !== this.state.selectedIssueId) {
        el.setAttribute('data-selected', 'false');
      }
    }
    if (this.state.selectedIssueId !== null) {
      const targetEl = mainEl.querySelector(`[data-issue-card="${this.state.selectedIssueId}"]`);
      if (targetEl) {
        targetEl.setAttribute('data-selected', 'true');
      }
    }
  }

  _handleShortcuts(event) {
    if (isImeComposing(event)) return;
    const tag = String(event.target?.tagName || '').toLowerCase();
    const isInputFocused = tag === 'input' || tag === 'textarea' || event.target?.isContentEditable;
    if (isInputFocused) return;

    if (event.key === '/') {
      const searchInput = this.mountEl?.querySelector('[data-role="search-input"]');
      if (searchInput) {
        event.preventDefault();
        searchInput.focus();
      }
      return;
    }

    if (event.key === 'j' || event.key === 'k') {
      const mainEl = this.mountEl?.querySelector('[data-region="main"]');
      const renderedEls =
        mainEl && typeof mainEl.querySelectorAll === 'function'
          ? [...mainEl.querySelectorAll('[data-issue-card]')]
          : [];
      if (renderedEls.length === 0) return;

      const renderedIds = renderedEls.map((el) => Number(el.getAttribute('data-issue-card')));
      const curIdx = renderedIds.indexOf(this.state.selectedIssueId);
      const nextIdx =
        event.key === 'j'
          ? Math.min(renderedEls.length - 1, curIdx + 1)
          : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      const targetEl = renderedEls[nextIdx];
      const targetId = renderedIds[nextIdx];
      if (targetEl && Number.isFinite(targetId)) {
        this.state.selectedIssueId = targetId;
        this._syncSelectedCardHighlight();
        if (typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }

  _closeOpenMenu({ restoreFocus = false } = {}) {
    const activeMenu = this.state.openMenuId;
    if (!activeMenu) return;
    this.overlayStack.remove(`menu-${activeMenu}`, { restoreFocus });
    this.state.openMenuId = null;
    this._renderDropdownById(activeMenu);
  }

  _renderDropdownById(menuId, metrics = null) {
    if (menuId === 'version') {
      this._renderVersionDropdown();
    } else if (menuId === 'scope') {
      this._renderScopeDropdown();
    } else if (menuId === 'status') {
      this._renderStatusDropdown(metrics);
    } else if (menuId === 'tracker') {
      this._renderTrackerDropdown(metrics);
    } else if (menuId === 'transition') {
      this._renderTransitionDropdown();
    } else if (menuId === 'activity') {
      this._renderActivityDropdown();
    }
  }

  _handleDocumentClick(event) {
    const activeMenu = this.state.openMenuId;
    if (!activeMenu) return;
    const activeBox = this.mountEl?.querySelector
      ? this.mountEl.querySelector(`[data-dropdown="${activeMenu}"]`)
      : null;
    if (!activeBox) {
      this._closeOpenMenu({ restoreFocus: false });
      return;
    }
    const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
    const clickedInside = path
      ? path.includes(activeBox)
      : Boolean(event.target && typeof activeBox.contains === 'function' && activeBox.contains(event.target));
    if (clickedInside) return;

    this._closeOpenMenu({ restoreFocus: false });
  }

  _toggleDropdownMenu(menuId, triggerEl) {
    if (!menuId) return;
    if (menuId === 'activity' && this.state.activityItems.length === 0) return;
    if (this.state.openMenuId === menuId) {
      this.overlayStack.remove(`menu-${menuId}`, { restoreFocus: true });
      this.state.openMenuId = null;
      this._renderDropdownById(menuId);
      return;
    }
    const prevMenuId = this.state.openMenuId;
    if (prevMenuId) {
      this.overlayStack.remove(`menu-${prevMenuId}`, { restoreFocus: false });
      this.state.openMenuId = null;
      this._renderDropdownById(prevMenuId);
    }
    this.state.openMenuId = menuId;
    this._renderDropdownById(menuId);
    const menuEl = this.mountEl?.querySelector ? this.mountEl.querySelector(`[data-menu-box="${menuId}"]`) : null;
    const stableTrigger =
      triggerEl ||
      (this.mountEl?.querySelector ? this.mountEl.querySelector(`[data-region="${menuId}-trigger"]`) : null);
    this.overlayStack.push({
      id: `menu-${menuId}`,
      containerEl: menuEl,
      getContainerEl: () =>
        this.mountEl?.querySelector ? this.mountEl.querySelector(`[data-menu-box="${menuId}"]`) : null,
      triggerEl: stableTrigger,
      trapFocus: false,
      dismissOnViewportChange: true,
      onClose: () => {
        if (this.state.openMenuId === menuId) {
          this.state.openMenuId = null;
          this._renderDropdownById(menuId);
        }
      },
    });
  }

  _getSelectedVersionLabel() {
    const boot = this.state.bootstrap;
    const versions =
      this.state.showArchivedVersions && boot?.allVersions ? boot.allVersions : boot?.openVersions || [];
    if (this.state.versionId === 'all') return '全部活跃迭代';
    return (
      versions.find((v) => String(v.id) === String(this.state.versionId))?.name ||
      `迭代 #${this.state.versionId}`
    );
  }

  _getSelectedStatusLabel() {
    const mode = this.state.statusFilterMode;
    if (mode === 'active') return '活跃未关闭';
    if (mode === 'all') return '全部状态';
    if (mode === 'review') return '待验证 / 待合入';
    const ids = [...this.state.selectedStatusIds];
    if (ids.length === 0) return '活跃未关闭';
    if (ids.length === 1) {
      const meta = this._discoveredStatusesById.get(Number(ids[0]));
      return meta ? meta.name || meta.displayLabelZh : `状态 #${ids[0]}`;
    }
    return `已选 ${ids.length} 项`;
  }

  _getSelectedScopeLabel() {
    return SCOPE_LABELS[this.state.scope] || '仅我独担';
  }

  _getSelectedTrackerLabel(metrics = null) {
    const derived = metrics || this._deriveDisplayMetrics();
    if (this.state.trackerFilter === 0) {
      return `全部 (${derived.trackerCounts[0] || 0})`;
    }
    const tracker = (this.state.bootstrap?.trackers || []).find((t) => Number(t.id) === Number(this.state.trackerFilter));
    const name = tracker?.name || `类型 #${this.state.trackerFilter}`;
    return `${name} (${derived.trackerCounts[this.state.trackerFilter] || 0})`;
  }

  _hasActiveFilters() {
    return (
      this.state.versionId !== 'all' ||
      this.state.scope !== 'sole' ||
      this.state.statusFilterMode !== 'active' ||
      this.state.trackerFilter !== 0 ||
      String(this.state.searchQuery || '').trim() !== ''
    );
  }

  _renderScopeListboxMarkup() {
    if (this.state.openMenuId !== 'scope') return '';
    const renderOpts = (pairs) =>
      pairs
        .map(
          ([sc, label]) => `
        <button type="button" role="option" class="rm-listbox-option" aria-selected="${this.state.scope === sc}" data-action="set-scope" data-scope="${sc}">
          <span>${label}</span>
        </button>`
        )
        .join('');

    return `
      <div class="rm-listbox" role="listbox" data-menu-box="scope" aria-label="选择经办范围">
        ${renderOpts([
          ['sole', '仅我独担'],
          ['collab', '含多人协作'],
        ])}
        <div class="rm-listbox-divider" role="separator"></div>
        ${renderOpts([
          ['watched', '我关注的'],
          ['reported', '我报告的'],
        ])}
        <div class="rm-listbox-divider" role="separator"></div>
        ${renderOpts([['all', '全项目']])}
      </div>
    `;
  }

  _renderActivityListboxMarkup() {
    if (this.state.openMenuId !== 'activity' || this.state.activityItems.length === 0) return '';
    return `
      <div class="rm-listbox rm-listbox-right" role="listbox" data-menu-box="activity" aria-label="未读工单动态">
        ${this.state.activityItems
          .map((item) => {
            const kindLabel = ACTIVITY_KIND_LABELS[item.summaryKind] || '单据更新';
            const actorText = item.actorName ? `${item.actorName} ` : '';
            return `
              <button type="button" role="option" class="rm-listbox-option" aria-selected="false" data-action="open-activity-issue" data-issue-id="${Number(item.id)}">
                <span style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">#${Number(item.id)} ${escapeHtml(item.subject)}</span>
                  <span class="rm-status-sub">${escapeHtml(actorText + kindLabel)}</span>
                </span>
                ${item.status ? `<span class="rm-badge" data-tone="${statusBadgeTone(item.status)}">${escapeHtml(item.status.displayLabelZh || item.status.name)}</span>` : ''}
              </button>`;
          })
          .join('')}
        <div class="rm-listbox-divider" role="separator"></div>
        <button type="button" role="option" aria-selected="false" class="rm-listbox-option" data-action="mark-activity-read">
          <span>全部标为已读</span>
        </button>
      </div>
    `;
  }

  _renderTrackerListboxMarkup(metrics = null) {
    if (this.state.openMenuId !== 'tracker') return '';
    const derived = metrics || this._deriveDisplayMetrics();
    return `
      <div class="rm-listbox" role="listbox" data-menu-box="tracker" aria-label="选择任务类型">
        <button type="button" role="option" class="rm-listbox-option" aria-selected="${this.state.trackerFilter === 0}" data-action="set-tracker" data-tracker="0">
          <span>全部</span>
          <span class="rm-code">${derived.trackerCounts[0] || 0}</span>
        </button>
        ${(this.state.bootstrap?.trackers || [])
          .map(
            (t) => `
          <button type="button" role="option" class="rm-listbox-option" aria-selected="${this.state.trackerFilter === t.id}" data-action="set-tracker" data-tracker="${t.id}">
            <span>${escapeHtml(t.name)}</span>
            <span class="rm-code">${derived.trackerCounts[t.id] || 0}</span>
          </button>`
          )
          .join('')}
      </div>
    `;
  }

  _renderTransitionListboxMarkup() {
    const d = this.state.activeDetail;
    if (this.state.openMenuId !== 'transition' || !d) return '';
    const targets = (d.allowedStatuses || []).filter((st) => st.id !== d.status.id);
    if (targets.length === 0) return '';
    return `
      <div class="rm-listbox" role="listbox" data-menu-box="transition" aria-label="选择流转目标状态">
        ${targets
          .map((st) => {
            const meta = this._discoveredStatusesById.get(Number(st.id)) || st;
            const showSub = st.name && st.name.toLowerCase() !== String(st.displayLabelZh || '').toLowerCase();
            return `
              <button type="button" role="option" class="rm-listbox-option" aria-selected="false" data-action="transition-status" data-issue-id="${d.id}" data-status-id="${st.id}">
                <span class="rm-listbox-label">
                  <span class="rm-badge" data-tone="${statusBadgeTone(meta)}">${escapeHtml(st.displayLabelZh)}</span>
                  ${showSub ? `<span class="rm-status-sub">${escapeHtml(st.name)}</span>` : ''}
                </span>
              </button>`;
          })
          .join('')}
      </div>
    `;
  }

  _renderTransitionDropdown() {
    if (!this._ensureShell()) return;
    const trigger = this.mountEl.querySelector('[data-region="transition-trigger"]');
    if (trigger) {
      trigger.setAttribute('aria-expanded', String(this.state.openMenuId === 'transition'));
    }
    const host = this.mountEl.querySelector('[data-region="transition-listbox-host"]');
    if (host) {
      host.innerHTML = this._renderTransitionListboxMarkup();
    }
  }

  _renderVersionListboxMarkup() {
    if (this.state.openMenuId !== 'version') return '';
    const boot = this.state.bootstrap;
    const versions =
      this.state.showArchivedVersions && boot?.allVersions ? boot.allVersions : boot?.openVersions || [];

    return `
      <div class="rm-listbox" role="listbox" data-menu-box="version" aria-label="选择目标版本">
        <button type="button" role="option" class="rm-listbox-option" aria-selected="${this.state.versionId === 'all'}" data-action="pick-version" data-version-id="all">
          <span>全部活跃迭代</span>
        </button>
        ${versions
          .map(
            (v) => `
          <button type="button" role="option" class="rm-listbox-option" aria-selected="${String(this.state.versionId) === String(v.id)}" data-action="pick-version" data-version-id="${Number(v.id)}">
            <span>${escapeHtml(v.name)}</span>
            ${v.status !== 'open' ? `<span class="rm-badge" data-tone="todo">${v.status === 'locked' ? '已锁定' : '已归档'}</span>` : ''}
          </button>`
          )
          .join('')}
        <button type="button" class="rm-listbox-option" data-action="toggle-archived-versions">
          <span>${this.state.showArchivedVersions ? '仅显示活跃版本' : `显示历史归档版本 (${Number(boot?.archivedVersionsCount || 0)})`}</span>
        </button>
      </div>
    `;
  }

  _renderStatusListboxMarkup(metrics = null) {
    if (this.state.openMenuId !== 'status') return '';
    const derived = metrics || this._deriveDisplayMetrics();
    const statuses = this._getAvailableStatuses();
    const mode = this.state.statusFilterMode;
    const isNarrowedHierarchy = this.state.viewMode === 'hierarchy' && this.state.serverStatusFilterKey !== '';

    const isSelectedInCurrentHierarchy = (s) => {
      if (mode === 'review') return s.columnKey === 'review';
      if (mode === 'custom') return this.state.selectedStatusIds.has(s.id);
      return true;
    };

    return `
      <div class="rm-listbox" role="listbox" aria-multiselectable="true" data-menu-box="status" aria-label="筛选单据状态">
        ${[
          ['active', '活跃未关闭'],
          ['all', '全部状态（含已关闭）'],
          ['review', '待验证 / 待合入'],
        ]
          .map(
            ([presetKey, label]) => `
          <button type="button" role="option" class="rm-listbox-option" aria-selected="${mode === presetKey}" data-action="set-status-preset" data-preset="${presetKey}">
            <span>${escapeHtml(label)}</span>
          </button>`
          )
          .join('')}
        <div class="rm-listbox-divider" role="separator"></div>
        ${statuses
          .map((s) => {
            const isSelected = mode === 'custom' && this.state.selectedStatusIds.has(s.id);
            const hideCount =
              (s.isClosed && !this.state.loadedIncludeClosed) ||
              (isNarrowedHierarchy && !isSelectedInCurrentHierarchy(s));
            const countLabel = hideCount ? '-' : String(derived.statusCounts[s.id] || 0);
            const showZhSub = s.displayLabelZh && s.displayLabelZh.toLowerCase() !== s.name.toLowerCase();
            return `
              <button type="button" role="option" class="rm-listbox-option" aria-selected="${isSelected}" data-action="toggle-status-option" data-status-id="${s.id}">
                <span class="rm-listbox-label">
                  <span class="rm-status-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>
                  <span>${escapeHtml(s.name)}</span>
                  ${showZhSub ? `<span class="rm-status-sub">${escapeHtml(s.displayLabelZh)}</span>` : ''}
                </span>
                <span class="rm-code">${countLabel}</span>
              </button>
            `;
          })
          .join('')}
      </div>
    `;
  }

  _renderKanban(filteredIssues) {
    return `
      <div class="rm-kanban-grid" role="region" aria-label="单行四列任务看板">
        ${KANBAN_COLUMNS.map((col) => {
          const cards = filteredIssues.filter((iss) => iss.status.columnKey === col.key);
          const limit = this.state.columnLimits[col.key] || KANBAN_COL_PAGE_SIZE;
          const visibleCards = cards.slice(0, limit);
          const remaining = cards.length - visibleCards.length;
          return `
            <section class="rm-kanban-col" data-column-key="${col.key}">
              <div class="rm-kanban-col-header">
                <span>${escapeHtml(col.title)}</span>
                <span class="rm-badge" data-tone="${col.key}">${cards.length}</span>
              </div>
              ${
                cards.length === 0
                  ? `<div class="rm-code">暂无单据</div>`
                  : visibleCards
                      .map((iss) => {
                        const collabCount = Math.max(0, iss.assignees.length - 1);
                        return `
                          <article class="rm-card" data-issue-card="${iss.id}" data-action="open-detail" data-issue-id="${iss.id}" data-selected="${this.state.selectedIssueId === iss.id}">
                            <div class="rm-group">
                              <span class="rm-code">#${iss.id}</span>
                              <span class="rm-badge" data-tone="${statusBadgeTone(iss.status)}">${escapeHtml(iss.status.displayLabelZh)}</span>
                              <span class="rm-badge" data-tone="todo">${escapeHtml(iss.tracker.name)}</span>
                            </div>
                            <button type="button" class="rm-card-title-btn" data-action="open-detail" data-issue-id="${iss.id}">
                              ${escapeHtml(iss.subject)}
                            </button>
                            <div class="rm-group" style="flex-wrap: wrap">
                              ${iss.customFields.cf_56 ? `<span class="rm-code">${escapeHtml(iss.customFields.cf_56)}</span>` : ''}
                              ${collabCount > 0 ? `<span class="rm-badge" data-tone="doing">+${collabCount} 人协作</span>` : ''}
                              ${
                                (this.state.scope === 'watched' || this.state.scope === 'reported') &&
                                !iss.assignees.some((a) => a.isMe)
                                  ? `<span class="rm-badge" data-tone="review">${iss.author?.isMe ? '我报告' : '关注中'}</span>${
                                      iss.assignees[0]?.name ? `<span class="rm-code">经办 ${escapeHtml(iss.assignees[0].name)}</span>` : ''
                                    }`
                                  : ''
                              }
                              <span class="rm-code">本人 ${iss.mySprintSpentHours}h / 总计 ${iss.issueTotalSpentHours}h</span>
                            </div>
                          </article>
                        `;
                      })
                      .join('')
              }
              ${
                remaining > 0
                  ? `<button type="button" class="rm-btn rm-load-more-btn" data-action="load-more-column" data-column-key="${col.key}">
                      加载更多（剩余 ${remaining} 条）
                    </button>`
                  : ''
              }
            </section>
          `;
        }).join('')}
      </div>
    `;
  }

  _renderListTable(filteredIssues) {
    const limit = this.state.listLimit || LIST_PAGE_SIZE;
    const visibleRows = filteredIssues.slice(0, limit);
    const remaining = filteredIssues.length - visibleRows.length;

    return `
      <table class="rm-table" aria-label="任务列表">
        <thead>
          <tr>
            <th>单号</th>
            <th>类型</th>
            <th>状态</th>
            <th>标题</th>
            <th>开发分支</th>
            <th>经办与协作</th>
            <th>工时（本人 / 总计）</th>
          </tr>
        </thead>
        <tbody>
          ${visibleRows
            .map(
              (iss) => `
            <tr data-issue-card="${iss.id}" data-action="open-detail" data-issue-id="${iss.id}" data-selected="${this.state.selectedIssueId === iss.id}">
              <td class="rm-code">#${iss.id}</td>
              <td>${escapeHtml(iss.tracker.name)}</td>
              <td><span class="rm-badge" data-tone="${statusBadgeTone(iss.status)}">${escapeHtml(iss.status.displayLabelZh)}</span></td>
              <td>
                <button type="button" class="rm-card-title-btn" data-action="open-detail" data-issue-id="${iss.id}">
                  ${escapeHtml(iss.subject)}
                </button>
              </td>
              <td class="rm-code">${escapeHtml(iss.customFields.cf_56 || '-')}</td>
              <td>${escapeHtml(iss.assignees.map((a) => a.name).join('、') || '-')}</td>
              <td class="rm-code">${iss.mySprintSpentHours}h / ${iss.issueTotalSpentHours}h</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
      ${
        remaining > 0
          ? `<div style="margin-top: 10px">
              <button type="button" class="rm-btn rm-load-more-btn" data-action="load-more-list">
                加载更多（剩余 ${remaining} 条）
              </button>
            </div>`
          : ''
      }
    `;
  }

  _renderHierarchyTreegrid() {
    const rows = [];
    const walk = (node) => {
      const id = node.issue.id;
      const hasChildren = node.children && node.children.length > 0;
      const collapsed = this.state.collapsedNodeIds.has(id);
      rows.push({ node, hasChildren, collapsed });
      if (hasChildren && !collapsed) {
        for (const ch of node.children) walk(ch);
      }
    };
    for (const root of this.state.hierarchyRoots) walk(root);

    return `
      <table class="rm-table" role="treegrid" aria-label="父子任务层级">
        <thead>
          <tr>
            <th>父子任务层级</th>
            <th>状态</th>
            <th>分支检查</th>
            <th>阻塞依赖</th>
            <th>子树完成度</th>
            <th>子树本人累计工时</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map(({ node, hasChildren, collapsed }) => {
              const iss = node.issue;
              const indentPx = node.depth * 20;
              const branchLabel = BRANCH_STATE_LABELS[node.branchCheck.state] || node.branchCheck.state;
              const branchTone =
                node.branchCheck.state === 'mismatch'
                  ? 'danger'
                  : node.branchCheck.state === 'missing'
                    ? 'warning'
                    : 'done';
              return `
                <tr role="row" aria-level="${node.depth + 1}" ${hasChildren ? `aria-expanded="${!collapsed}"` : ''} tabindex="0" data-tree-issue-id="${iss.id}">
                  <td style="padding-left: ${12 + indentPx}px">
                    ${
                      hasChildren
                        ? `<button type="button" class="rm-btn" data-action="toggle-tree-node" data-issue-id="${iss.id}" aria-label="${collapsed ? '展开子任务' : '折叠子任务'}">${collapsed ? '+' : '-'}</button>`
                        : ''
                    }
                    <span class="rm-code">#${iss.id}</span>
                    ${
                      iss.isAccessible
                        ? `<button type="button" class="rm-card-title-btn" data-action="open-detail" data-issue-id="${iss.id}">${escapeHtml(iss.subject)}</button>`
                        : `<span>${escapeHtml(iss.subject)}</span>`
                    }
                  </td>
                  <td><span class="rm-badge" data-tone="${statusBadgeTone(iss.status)}">${escapeHtml(iss.status.displayLabelZh)}</span></td>
                  <td>
                    <span class="rm-badge" data-tone="${branchTone}">${escapeHtml(branchLabel)}</span>
                    ${iss.customFields.cf_56 ? `<span class="rm-code">${escapeHtml(iss.customFields.cf_56)}</span>` : ''}
                  </td>
                  <td>
                    ${
                      node.activeBlockerIds.length > 0
                        ? `<span class="rm-badge" data-tone="danger">被 #${node.activeBlockerIds.join(', #')} 阻塞</span>`
                        : `<span class="rm-code">无未解除阻塞</span>`
                    }
                  </td>
                  <td class="rm-code">${node.subtreeProgress.done} / ${node.subtreeProgress.totalAccessible}</td>
                  <td class="rm-code">${node.mySubtreeHours}h</td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    `;
  }

  _renderLinkedMrsSection() {
    const data = this.state.linkedMrsData;
    const items = Array.isArray(data?.items) ? data.items : [];
    const showHint =
      Boolean(data?.forgeHint) &&
      (data.forgeState === 'unauthenticated' || data.forgeState === 'tool-missing' || data.forgeState === 'degraded');
    if (items.length === 0 && !showHint) return '';

    const canSplit = Boolean(this.onOpenForgeMr);
    return `
      <div class="rm-mr-section" data-role="linked-mrs-section">
        <div class="rm-mr-section-head">
          <span>关联 GitLab MR (${items.length})</span>
          ${data?.cf_56 ? `<span class="rm-code">${escapeHtml(data.cf_56)}</span>` : ''}
        </div>
        ${showHint ? `<div class="rm-mr-hint">${escapeHtml(data.forgeHint)}</div>` : ''}
        ${items
          .map((mr) => {
            const safeUrl = isSafeHttpUrl(mr.url) ? mr.url : '';
            const stateText = mr.draft ? 'Draft' : MR_STATE_LABELS[mr.state] || '';
            const checksText = mr.checksRollup && mr.checksRollup !== 'none' ? MR_CHECKS_LABELS[mr.checksRollup] || '' : '';
            const reviewText = mr.reviewDecision ? MR_REVIEW_LABELS[mr.reviewDecision] || '' : '';
            return `
              <div class="rm-mr-card" data-mr-iid="${Number(mr.iid || 0)}">
                <div class="rm-group" style="flex-wrap: wrap">
                  ${mr.iid ? `<span class="rm-code">!${Number(mr.iid)}</span>` : ''}
                  ${stateText ? `<span class="rm-badge" data-tone="${mrStateTone(mr)}">${escapeHtml(stateText)}</span>` : ''}
                  ${checksText ? `<span class="rm-badge" data-tone="${mrChecksTone(mr.checksRollup)}">${escapeHtml(checksText)}</span>` : ''}
                  ${reviewText ? `<span class="rm-badge" data-tone="${mr.reviewDecision === 'approved' ? 'done' : 'review'}">${escapeHtml(reviewText)}</span>` : ''}
                  ${mr.unresolvedThreads > 0 ? `<span class="rm-badge" data-tone="danger">${Number(mr.unresolvedThreads)} 条未决讨论</span>` : ''}
                  ${mr.trackedInSession ? `<span class="rm-badge" data-tone="doing">已关联当前会话</span>` : ''}
                </div>
                <div class="rm-mr-title">${escapeHtml(mr.title || mr.url)}</div>
                ${
                  safeUrl
                    ? `<div class="rm-mr-actions">
                        <button type="button" class="rm-btn rm-btn-primary" data-action="open-forge-mr" data-mr-url="${escapeHtml(safeUrl)}" data-can-open-in-forge="${mr.canOpenInForge ? '1' : '0'}">
                          ${mr.canOpenInForge && this.onOpenForgeMr ? '在变更请求中打开' : '在浏览器打开 MR'}
                        </button>
                        ${
                          canSplit && mr.canOpenInForge
                            ? `<button type="button" class="rm-btn" data-action="open-forge-mr-split" data-mr-url="${escapeHtml(safeUrl)}" data-can-open-in-forge="1">分屏查看</button>`
                            : ''
                        }
                        ${
                          this.sessionId && !mr.trackedInSession && data?.forgeState === 'ready'
                            ? `<button type="button" class="rm-btn" data-action="track-forge-mr" data-mr-url="${escapeHtml(safeUrl)}">关联到会话</button>`
                            : ''
                        }
                      </div>`
                    : ''
                }
              </div>`;
          })
          .join('')}
      </div>
    `;
  }

  _renderDetailPanel() {
    const d = this.state.activeDetail;
    const expandedAttr = String(Boolean(this.state.detailExpanded));
    const widthPx = this._clampedDetailWidth(this.state.detailWidthPx);
    const resizerMarkup = this.state.detailExpanded
      ? ''
      : '<div class="rm-detail-resizer" data-role="detail-resizer" role="separator" aria-orientation="vertical" aria-label="拖拽或使用左右方向键调整详情面板宽度" tabindex="0"></div>';
    const expandBtnMarkup = `<button type="button" class="rm-btn" data-action="toggle-detail-expand" aria-pressed="${expandedAttr}">${this.state.detailExpanded ? '还原' : '展开'}</button>`;

    if (d) {
      const draftComment = this.state.draftCommentsByIssue.get(d.id) || '';
      const tab = this.state.activeDetailTab;
      const transitionTargets = (d.allowedStatuses || []).filter((st) => st.id !== d.status.id);

      return `
        <div class="rm-detail-backdrop" data-action="close-detail" aria-hidden="true"></div>
        <aside class="rm-detail-panel" data-role="detail-panel" data-expanded="${expandedAttr}" style="--rm-detail-width: ${widthPx}px" aria-label="单据 #${d.id} 详情面板">
          ${resizerMarkup}
          <div class="rm-toolbar-row" style="flex-shrink: 0; padding: 12px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
            <div class="rm-group">
              <span class="rm-code">#${d.id}</span>
              <span class="rm-badge" data-tone="${statusBadgeTone(d.status)}">${escapeHtml(d.status.displayLabelZh)} (${escapeHtml(d.status.name)})</span>
              ${this.state.detailLoading ? `<span class="rm-loading-badge" role="status">刷新中...</span>` : ''}
            </div>
            <div class="rm-group">
              ${expandBtnMarkup}
              <button type="button" class="rm-btn" data-action="stage-issue-hour" data-issue-id="${d.id}">加入待提交工时</button>
              <button type="button" class="rm-btn" data-action="close-detail">关闭</button>
            </div>
          </div>

          <div style="flex-shrink: 0; padding: 10px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
            <div style="font-size: 15px; font-weight: 600; margin-bottom: 8px">${escapeHtml(d.subject)}</div>
            <div class="rm-group" style="flex-wrap: wrap">
              ${
                transitionTargets.length > 0
                  ? `<div class="rm-dropdown" data-dropdown="transition">
                      <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="transition" data-region="transition-trigger" aria-haspopup="listbox" aria-expanded="${this.state.openMenuId === 'transition'}">
                        状态流转
                      </button>
                      <div data-region="transition-listbox-host">${this._renderTransitionListboxMarkup()}</div>
                    </div>`
                  : `<span class="rm-code">当前无可用流转状态</span>`
              }
            </div>
          </div>

          <nav class="rm-tabs" role="tablist" aria-label="单据详情分栏">
            ${[
              ['overview', '详情'],
              ['relations', '关联任务'],
              ['wiki', '设计文档'],
              ['triage', '排查笔记'],
              ['comments', `评论 (${d.journals.length})`],
            ]
              .map(
                ([key, label]) => `
              <button type="button" role="tab" class="rm-tab-btn" aria-selected="${tab === key}" data-action="switch-detail-tab" data-tab="${key}">
                ${escapeHtml(label)}
              </button>`
              )
              .join('')}
          </nav>

          <div style="flex: 1; min-height: 0; overflow-y: auto; padding: 14px">
            ${
              tab === 'overview'
                ? `
              <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 14px; font-size: 12px">
                <div>经办与协作：${escapeHtml(d.assignees.map((a) => a.name).join('、') || '未指派')}</div>
                <div>开发分支：<span class="rm-code">${escapeHtml(d.customFields.cf_56 || '未填写')}</span></div>
                <div>实际完成日期：<span class="rm-code">${escapeHtml(d.customFields.cf_90 || '-')}</span></div>
                <div>累计工时：<span class="rm-code">本人 ${d.mySprintSpentHours}h / 全员 ${d.issueTotalSpentHours}h</span></div>
                ${d.customFields.cf_137 ? `<div style="grid-column: 1 / -1">进度说明：${escapeHtml(d.customFields.cf_137)}</div>` : ''}
                ${d.customFields.cf_146 ? `<div style="grid-column: 1 / -1">Reopened 原因：${escapeHtml(d.customFields.cf_146)}</div>` : ''}
              </div>
              <div data-region="linked-mrs">${this._renderLinkedMrsSection()}</div>
              <div class="rm-prose">${d.renderedDescriptionHtml || '<p>暂无任务描述</p>'}</div>
              ${
                d.attachments.length > 0
                  ? `<div style="margin-top: 14px">
                      <div style="font-weight: 600; font-size: 13px; margin-bottom: 6px">附件列表 (${d.attachments.length})</div>
                      ${d.attachments
                        .map(
                          (att) => `
                        <div style="margin-bottom: 4px">
                          <a href="${escapeHtml(att.proxyDownloadUrl)}" download="${escapeHtml(att.filename)}" class="rm-btn">
                            下载 ${escapeHtml(att.filename)}
                          </a>
                        </div>`
                        )
                        .join('')}
                    </div>`
                  : ''
              }`
                : ''
            }

            ${
              tab === 'relations'
                ? `
              <div>
                ${
                  d.relations.length === 0
                    ? '<p>当前单据暂无阻塞或前后置关联关系</p>'
                    : d.relations
                        .map(
                          (r) => `
                      <div class="rm-card" style="margin-bottom: 8px">
                        <div class="rm-group">
                          <span class="rm-badge" data-tone="${r.type === 'blocked_by' && !r.isResolved ? 'danger' : 'doing'}">${escapeHtml(r.type)}</span>
                          <span class="rm-code">#${r.targetId}</span>
                          <span>${escapeHtml(r.targetSubject || '无访问权限单据')}</span>
                        </div>
                      </div>`
                        )
                        .join('')
                }
              </div>`
                : ''
            }

            ${
              tab === 'wiki'
                ? d.linkedWiki
                  ? `<div>
                      <div style="font-weight: 600; margin-bottom: 8px">${escapeHtml(d.linkedWiki.pageTitle)} (v${d.linkedWiki.version})</div>
                      <div class="rm-prose">${d.linkedWiki.renderedHtml}</div>
                    </div>`
                  : '<p>任务描述未引用关联 Wiki 页面</p>'
                : ''
            }

            ${
              tab === 'triage'
                ? `
              <div style="display: flex; flex-direction: column; gap: 10px">
                <div class="rm-code">存储位置：${d.triageNote.storageMode === 'workspace' ? `.changes/${d.id}/research.md` : '工作台内存暂存区'}</div>
                <textarea class="rm-textarea" data-role="triage-note-input" placeholder="记录根因分析、影响模块与待确认问题">${escapeHtml(d.triageNote.contentMd)}</textarea>
                <div>
                  <button type="button" class="rm-btn rm-btn-primary" data-action="save-triage-note" data-issue-id="${d.id}">保存排查笔记</button>
                </div>
              </div>`
                : ''
            }

            ${
              tab === 'comments'
                ? `
              <div style="display: flex; flex-direction: column; gap: 12px">
                <div>
                  <label for="rm-comment-draft-${d.id}" style="display:block; font-size: 12px; margin-bottom: 4px">撰写评论（支持 Markdown 自动转 Redmine 格式，草稿按单号独立保留）</label>
                  <textarea id="rm-comment-draft-${d.id}" class="rm-textarea" data-role="comment-draft-input" data-issue-id="${d.id}" placeholder="输入排查结论或处理进展...">${escapeHtml(draftComment)}</textarea>
                  <div class="rm-group" style="margin-top: 8px">
                    <button type="button" class="rm-btn" data-action="preview-comment" data-issue-id="${d.id}">预览格式</button>
                    <button type="button" class="rm-btn rm-btn-primary" data-action="submit-comment" data-issue-id="${d.id}">发表评论</button>
                  </div>
                  ${this.state.commentPreviewHtml ? `<div class="rm-card" style="margin-top: 8px"><div class="rm-prose">${this.state.commentPreviewHtml}</div></div>` : ''}
                </div>
                <div>
                  ${d.journals
                    .filter((j) => j.renderedNotesHtml || j.propertyChanges.length > 0)
                    .map(
                      (j) => `
                    <div class="rm-card" style="margin-bottom: 8px">
                      <div class="rm-code">${escapeHtml(j.user.name)} / ${escapeHtml(j.createdOnUtc)}</div>
                      ${j.renderedNotesHtml ? `<div class="rm-prose">${j.renderedNotesHtml}</div>` : ''}
                    </div>`
                    )
                    .join('')}
                </div>
              </div>`
                : ''
            }
          </div>
        </aside>
      `;
    }

    if (this.state.detailLoading && this.state.detailIssueId) {
      const id = this.state.detailIssueId;
      const preview = this.state.issues.find((x) => x.id === id);
      return `
        <div class="rm-detail-backdrop" data-action="close-detail" aria-hidden="true"></div>
        <aside class="rm-detail-panel" data-role="detail-panel" data-expanded="${expandedAttr}" style="--rm-detail-width: ${widthPx}px" aria-label="正在加载单据 #${id} 详情">
          ${resizerMarkup}
          <div class="rm-toolbar-row" style="flex-shrink: 0; padding: 12px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
            <div class="rm-group">
              <span class="rm-code">#${id}</span>
              ${preview?.status ? `<span class="rm-badge" data-tone="${statusBadgeTone(preview.status)}">${escapeHtml(preview.status.displayLabelZh)}</span>` : ''}
              <span class="rm-loading-badge" role="status" aria-live="polite">正在加载详情...</span>
            </div>
            <div class="rm-group">
              ${expandBtnMarkup}
              <button type="button" class="rm-btn" data-action="close-detail">关闭</button>
            </div>
          </div>
          <div style="flex: 1; min-height: 0; overflow-y: auto; padding: 16px">
            ${preview?.subject ? `<div style="font-size: 15px; font-weight: 600; margin-bottom: 10px">${escapeHtml(preview.subject)}</div>` : ''}
            <p style="margin: 0; color: var(--rm-text-secondary); font-size: 13px">正在从 Redmine 获取单据描述、关联任务与评论...</p>
          </div>
        </aside>
      `;
    }

    if (this.state.detailError && this.state.detailIssueId) {
      const id = this.state.detailIssueId;
      return `
        <div class="rm-detail-backdrop" data-action="close-detail" aria-hidden="true"></div>
        <aside class="rm-detail-panel" data-role="detail-panel" data-expanded="${expandedAttr}" style="--rm-detail-width: ${widthPx}px" aria-label="单据 #${id} 详情加载失败">
          ${resizerMarkup}
          <div class="rm-toolbar-row" style="flex-shrink: 0; padding: 12px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
            <div class="rm-group">
              <span class="rm-code">#${id}</span>
              <span class="rm-badge" data-tone="danger">加载失败</span>
            </div>
            <div class="rm-group">
              ${expandBtnMarkup}
              <button type="button" class="rm-btn" data-action="close-detail">关闭</button>
            </div>
          </div>
          <div style="flex: 1; min-height: 0; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 12px">
            <div class="rm-banner-bar" data-tone="danger" role="alert">${escapeHtml(this.state.detailError)}</div>
            <div class="rm-group">
              <button type="button" class="rm-btn rm-btn-primary" data-action="retry-detail" data-issue-id="${id}">重试</button>
              <button type="button" class="rm-btn" data-action="close-detail">关闭</button>
            </div>
          </div>
        </aside>
      `;
    }

    return '';
  }

  _renderActiveModal() {
    const m = this.state.activeModal;
    if (!m) return '';

    if (m.type === 'missing_fields') {
      return `
        <div class="rm-modal-backdrop" role="presentation">
          <div class="rm-modal" role="dialog" aria-modal="true" aria-labelledby="rm-modal-title" data-role="active-modal">
            <h2 id="rm-modal-title" style="margin: 0; font-size: 16px">补充必填字段</h2>
            <p style="margin: 0; font-size: 13px; color: var(--rm-text-secondary)">
              当前状态流转需补充以下字段。输入框保持空白，可点击建议按钮快速带入或手动填写：
            </p>
            ${m.missingFields
              .map(
                (f) => `
              <div style="display: flex; flex-direction: column; gap: 6px">
                <label for="rm-missing-${escapeHtml(f.key)}" style="font-size: 13px; font-weight: 600">${escapeHtml(f.label)}</label>
                <input id="rm-missing-${escapeHtml(f.key)}" type="text" class="rm-input" data-missing-key="${escapeHtml(f.key)}" value="${escapeHtml(m.values[f.key] ?? '')}" />
                ${
                  f.suggestion
                    ? `<div>
                        <button type="button" class="rm-btn" data-action="apply-field-suggestion" data-missing-key="${escapeHtml(f.key)}" data-suggestion="${escapeHtml(f.suggestion)}">
                          填入建议值：${escapeHtml(f.suggestion)}
                        </button>
                      </div>`
                    : ''
                }
              </div>`
              )
              .join('')}
            <div class="rm-group" style="justify-content: flex-end">
              <button type="button" class="rm-btn" data-action="close-modal">取消</button>
              <button type="button" class="rm-btn rm-btn-primary" data-action="confirm-missing-fields">确认并提交</button>
            </div>
          </div>
        </div>
      `;
    }

    if (m.type === 'timesheet') {
      const activities = this.state.bootstrap?.activities || [];
      const presets = this.state.bootstrap?.containerIssues || [];
      return `
        <div class="rm-modal-backdrop" role="presentation">
          <div class="rm-modal" role="dialog" aria-modal="true" aria-labelledby="rm-ts-title" data-role="active-modal">
            <h2 id="rm-ts-title" style="margin: 0; font-size: 16px">待提交工时确认（创建后不可修改或删除）</h2>
            <div>
              <div style="font-size: 12px; color: var(--rm-text-secondary); margin-bottom: 6px">常用公共事项快捷添加：</div>
              <div class="rm-group" style="flex-wrap: wrap">
                ${presets
                  .map(
                    (p) => `
                  <button type="button" class="rm-btn" data-action="add-preset-entry" data-issue-id="${p.issueId}" data-title="${escapeHtml(p.title)}" data-activity-id="${p.activityId}" data-hours="${p.defaultHours}">
                    #${p.issueId} ${escapeHtml(p.title)} (${p.defaultHours}h)
                  </button>`
                  )
                  .join('')}
              </div>
            </div>

            <div style="display: flex; flex-direction: column; gap: 8px">
              ${
                this.state.stagedTimesheet.length === 0
                  ? '<div class="rm-code">当前待提交列表为空</div>'
                  : this.state.stagedTimesheet
                      .map((entry, idx) => {
                        const actName =
                          activities.find((a) => a.id === entry.activityId)?.name || `活动 #${entry.activityId}`;
                        return `
                          <div class="rm-card" data-staged-id="${escapeHtml(entry.clientEntryId)}">
                            <div class="rm-toolbar-row">
                              <span class="rm-code">${escapeHtml(entry.spentOn)} / #${entry.issueId} ${escapeHtml(entry.subject)}</span>
                              <button type="button" class="rm-btn" data-action="remove-staged-entry" data-index="${idx}">移除</button>
                            </div>
                            <div class="rm-group" style="flex-wrap: wrap">
                              <input type="number" step="0.5" min="0.5" max="24" class="rm-input" style="width: 84px" data-action="edit-staged-hours" data-index="${idx}" value="${entry.hours}" aria-label="工时小时数" />
                              <span class="rm-badge" data-tone="doing">${escapeHtml(actName)} (#${entry.activityId})</span>
                              <input type="text" class="rm-input" style="flex: 1" data-action="edit-staged-comment" data-index="${idx}" value="${escapeHtml(entry.comments)}" placeholder="工作说明（可选）" aria-label="工时说明" />
                            </div>
                            ${
                              entry.duplicateHint
                                ? `<div class="rm-badge" data-tone="warning">${escapeHtml(entry.duplicateHint)}</div>
                                   <label style="font-size: 12px; display: inline-flex; align-items: center; gap: 6px">
                                     <input type="checkbox" data-action="toggle-force-create" data-index="${idx}" ${entry.forceCreate ? 'checked' : ''} />
                                     确认新增分段工时
                                   </label>`
                                : ''
                            }
                          </div>
                        `;
                      })
                      .join('')
              }
            </div>

            <div class="rm-group" style="justify-content: flex-end">
              <button type="button" class="rm-btn" data-action="close-modal">暂不提交</button>
              <button type="button" class="rm-btn rm-btn-primary" data-action="commit-staged-timesheet" ${this.state.stagedTimesheet.length === 0 ? 'disabled' : ''}>
                确认写入 Redmine (${this.state.stagedTimesheet.length} 笔)
              </button>
            </div>
          </div>
        </div>
      `;
    }

    if (m.type === 'image_preview') {
      return `
        <div class="rm-modal-backdrop" role="presentation" data-action="close-modal">
          <div class="rm-modal rm-modal-lightbox" role="dialog" aria-modal="true" aria-labelledby="rm-lightbox-title" data-role="active-modal">
            <div class="rm-toolbar-row">
              <h2 id="rm-lightbox-title" style="margin: 0; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1">
                ${escapeHtml(m.filename || m.alt)}
              </h2>
              <div class="rm-group">
                <a class="rm-btn" href="${escapeHtml(m.src)}" download="${escapeHtml(m.filename || 'image')}">下载原图</a>
                <button type="button" class="rm-btn rm-btn-primary" data-action="close-modal">关闭</button>
              </div>
            </div>
            <div class="rm-lightbox-stage">
              <img class="rm-lightbox-img" src="${escapeHtml(m.src)}" alt="${escapeHtml(m.alt || m.filename)}" />
            </div>
          </div>
        </div>
      `;
    }

    return '';
  }

  _ensureShell() {
    if (!this.mountEl) return false;
    this._ensureDelegatedListeners();
    if (typeof this.mountEl.querySelector === 'function' && this.mountEl.querySelector('[data-region="main"]')) {
      return true;
    }

    const overrideAttr = this.state.themeOverride ? ' data-theme-override="true"' : '';
    this.mountEl.innerHTML = `
      <div class="rm-root" data-theme="${escapeHtml(this.state.theme)}"${overrideAttr}>
        <div class="rm-toolbar" role="navigation" aria-label="Redmine 工作台顶栏">
          <div class="rm-toolbar-row">
            <div class="rm-group">
              <strong>DBackup 任务工作台</strong>
              <div class="rm-group" role="tablist" aria-label="视图模式" data-region="view-tabs"></div>
            </div>
            <div class="rm-group">
              <div class="rm-dropdown" data-dropdown="activity" hidden>
                <button type="button" class="rm-btn rm-btn-active" data-action="toggle-menu" data-menu="activity" data-region="activity-trigger" aria-haspopup="listbox" aria-expanded="false"></button>
                <div data-region="activity-listbox-host"></div>
              </div>
              <div class="rm-group" data-region="toolbar-stats"></div>
            </div>
          </div>
          <div class="rm-toolbar-row rm-filter-bar" role="search" aria-label="任务筛选器">
            <div class="rm-dropdown" data-dropdown="version">
              <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="version" data-region="version-trigger" aria-haspopup="listbox" aria-expanded="false"></button>
              <div data-region="version-listbox-host"></div>
            </div>
            <div class="rm-dropdown" data-dropdown="scope">
              <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="scope" data-region="scope-trigger" aria-haspopup="listbox" aria-expanded="false"></button>
              <div data-region="scope-listbox-host"></div>
            </div>
            <div class="rm-dropdown" data-dropdown="status">
              <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="status" data-region="status-trigger" aria-haspopup="listbox" aria-expanded="false"></button>
              <div data-region="status-listbox-host"></div>
            </div>
            <div class="rm-dropdown" data-dropdown="tracker">
              <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="tracker" data-region="tracker-trigger" aria-haspopup="listbox" aria-expanded="false"></button>
              <div data-region="tracker-listbox-host"></div>
            </div>
            <input type="search" class="rm-input rm-filter-search" data-role="search-input" placeholder="搜索单号、标题、分支名称..." aria-label="搜索单据" />
            <div data-region="filter-reset-host" style="display: contents"></div>
          </div>
        </div>
        <div data-region="banner"></div>
        <div class="rm-workspace">
          <main class="rm-main-stage" data-region="main"></main>
          <div data-region="detail" style="display: contents"></div>
        </div>
        <div data-region="modal"></div>
      </div>
    `;

    return Boolean(typeof this.mountEl.querySelector === 'function' && this.mountEl.querySelector('[data-region="main"]'));
  }

  _renderVersionDropdown() {
    if (!this._ensureShell()) return;
    const trigger = this.mountEl.querySelector('[data-region="version-trigger"]');
    if (trigger) {
      trigger.textContent = `版本：${this._getSelectedVersionLabel()}`;
      trigger.setAttribute('aria-expanded', String(this.state.openMenuId === 'version'));
      if (this.state.versionId !== 'all') {
        trigger.classList?.add('rm-btn-active');
      } else {
        trigger.classList?.remove('rm-btn-active');
      }
    }
    const host = this.mountEl.querySelector('[data-region="version-listbox-host"]');
    if (host) {
      host.innerHTML = this._renderVersionListboxMarkup();
    }
  }

  _renderStatusDropdown(metrics = null) {
    if (!this._ensureShell()) return;
    const trigger = this.mountEl.querySelector('[data-region="status-trigger"]');
    if (trigger) {
      trigger.textContent = `状态：${this._getSelectedStatusLabel()}`;
      trigger.setAttribute('aria-expanded', String(this.state.openMenuId === 'status'));
      const isCustomActive = this.state.statusFilterMode !== 'active';
      if (isCustomActive) {
        trigger.classList?.add('rm-btn-active');
      } else {
        trigger.classList?.remove('rm-btn-active');
      }
    }
    const host = this.mountEl.querySelector('[data-region="status-listbox-host"]');
    if (host) {
      host.innerHTML = this._renderStatusListboxMarkup(metrics);
    }
  }

  _renderScopeDropdown() {
    if (!this._ensureShell()) return;
    const trigger = this.mountEl.querySelector('[data-region="scope-trigger"]');
    if (trigger) {
      trigger.textContent = `范围：${this._getSelectedScopeLabel()}`;
      trigger.setAttribute('aria-expanded', String(this.state.openMenuId === 'scope'));
      if (this.state.scope !== 'sole') {
        trigger.classList?.add('rm-btn-active');
      } else {
        trigger.classList?.remove('rm-btn-active');
      }
    }
    const host = this.mountEl.querySelector('[data-region="scope-listbox-host"]');
    if (host) {
      host.innerHTML = this._renderScopeListboxMarkup();
    }
  }

  _renderTrackerDropdown(metrics = null) {
    if (!this._ensureShell()) return;
    const derived = metrics || this._deriveDisplayMetrics();
    const trigger = this.mountEl.querySelector('[data-region="tracker-trigger"]');
    if (trigger) {
      trigger.textContent = `类型：${this._getSelectedTrackerLabel(derived)}`;
      trigger.setAttribute('aria-expanded', String(this.state.openMenuId === 'tracker'));
      if (this.state.trackerFilter !== 0) {
        trigger.classList?.add('rm-btn-active');
      } else {
        trigger.classList?.remove('rm-btn-active');
      }
    }
    const host = this.mountEl.querySelector('[data-region="tracker-listbox-host"]');
    if (host) {
      host.innerHTML = this._renderTrackerListboxMarkup(derived);
    }
  }

  _renderFilterReset() {
    if (!this._ensureShell()) return;
    const host = this.mountEl.querySelector('[data-region="filter-reset-host"]');
    if (!host) return;
    host.innerHTML = this._hasActiveFilters()
      ? '<button type="button" class="rm-btn" data-action="reset-filters">重置筛选</button>'
      : '';
  }

  _renderActivityDropdown() {
    if (!this._ensureShell()) return;
    const unreadCount = this.state.activityItems.length;
    const wrap = this.mountEl.querySelector('[data-dropdown="activity"]');
    if (wrap) {
      wrap.hidden = unreadCount === 0;
    }
    const trigger = this.mountEl.querySelector('[data-region="activity-trigger"]');
    if (trigger) {
      trigger.textContent = unreadCount > 0 ? `新动态 (${unreadCount > 99 ? '99+' : unreadCount})` : '';
      trigger.setAttribute('aria-expanded', String(unreadCount > 0 && this.state.openMenuId === 'activity'));
    }
    const host = this.mountEl.querySelector('[data-region="activity-listbox-host"]');
    if (host) {
      host.innerHTML = this._renderActivityListboxMarkup();
    }
  }

  _renderToolbarStats(metrics = null) {
    if (!this._ensureShell()) return;
    const statsEl = this.mountEl.querySelector('[data-region="toolbar-stats"]');
    if (!statsEl) return;
    const derived = metrics || this._deriveDisplayMetrics();
    const daySummary = this.state.bootstrap?.activeDaySummary;
    const progressLabel =
      this.state.scope === 'sole' || this.state.scope === 'collab' ? '完成进度' : '当前范围已结单';
    statsEl.innerHTML = `
      ${this.state.isLoadingIssues ? `<span class="rm-loading-badge" role="status" aria-live="polite">加载中...</span>` : ''}
      <span class="rm-code">${progressLabel} ${derived.sprintProgress.doneCount}/${derived.sprintProgress.totalCount}</span>
      ${daySummary ? `<span class="rm-code">今日工时 ${daySummary.loggedHours}h / ${daySummary.quotaHours}h</span>` : ''}
      <button type="button" class="rm-btn" data-action="open-timesheet-modal">
        待提交工时 (${this.state.stagedTimesheet.length})
      </button>
    `;
  }

  _renderViewTabs() {
    if (!this._ensureShell()) return;
    const viewEl = this.mountEl.querySelector('[data-region="view-tabs"]');
    if (!viewEl) return;
    viewEl.innerHTML = [
      ['kanban', '看板'],
      ['list', '列表'],
      ['hierarchy', '层级'],
    ]
      .map(
        ([vm, label]) => `
      <button type="button" role="tab" class="rm-btn ${this.state.viewMode === vm ? 'rm-btn-active' : ''}" aria-selected="${this.state.viewMode === vm}" data-action="set-view" data-view="${vm}">
        ${label}
      </button>`
      )
      .join('');
  }

  _renderBanner() {
    if (!this._ensureShell()) return;
    const bannerEl = this.mountEl.querySelector('[data-region="banner"]');
    if (!bannerEl) return;
    const parts = [];
    if (this.state.loadErrorMessage) {
      parts.push(`<div class="rm-banner-bar" data-tone="danger" role="alert">${escapeHtml(this.state.loadErrorMessage)}</div>`);
    }
    if (this.state.bannerMessage) {
      parts.push(`<div class="rm-banner-bar" role="status">${escapeHtml(this.state.bannerMessage)}</div>`);
    }
    bannerEl.innerHTML = parts.join('');
  }

  _syncToolbarAndBanner(metrics = null) {
    if (!this._ensureShell()) return;
    const derived = metrics || this._deriveDisplayMetrics();
    this._renderVersionDropdown();
    this._renderScopeDropdown();
    this._renderStatusDropdown(derived);
    this._renderTrackerDropdown(derived);
    this._renderFilterReset();
    this._renderActivityDropdown();
    this._renderToolbarStats(derived);
    this._renderViewTabs();
    this._renderBanner();

    const mainEl = this.mountEl.querySelector('[data-region="main"]');
    if (mainEl) {
      mainEl.setAttribute('data-loading', String(Boolean(this.state.isLoadingIssues)));
    }
  }

  _renderMainStage(metrics = null) {
    if (!this._ensureShell()) return;
    const mainEl = this.mountEl.querySelector('[data-region="main"]');
    if (!mainEl) return;
    mainEl.setAttribute('data-loading', String(Boolean(this.state.isLoadingIssues)));

    if (this.state.bootstrap?.configured === false) {
      mainEl.innerHTML = `
        <div class="rm-card" style="max-width: 560px; margin: 48px auto; padding: 24px;" role="status">
          <h2 style="margin: 0 0 8px 0; font-size: 16px;">尚未配置 Redmine 连接</h2>
          <p style="margin: 0 0 16px 0; color: var(--rm-text-secondary); line-height: 1.6;">
            ${escapeHtml(this.state.bootstrap.configMessage || '请先在 DSH「设置 → Redmine」中填写 API 密钥（或设置 REDMINE_API_KEY 环境变量）。')}
          </p>
          <div class="rm-group">
            ${this.onOpenSettings ? '<button type="button" class="rm-btn rm-btn-primary" data-action="open-redmine-settings">前往 Redmine 设置</button>' : ''}
            <button type="button" class="rm-btn" data-action="retry-bootstrap">重新检测连接</button>
          </div>
        </div>
      `;
      return;
    }

    const derived = metrics || this._deriveDisplayMetrics();
    if (
      (this.state.scope === 'watched' || this.state.scope === 'reported') &&
      this.state.versionId !== 'all' &&
      this.state.issues.length === 0 &&
      !this.state.isLoadingIssues
    ) {
      const scopeLabel = SCOPE_LABELS[this.state.scope] || '当前范围';
      mainEl.innerHTML = `
        <div class="rm-card" style="max-width: 520px; margin: 40px auto; padding: 20px;" role="status">
          <div style="font-size: 14px; font-weight: 600; margin-bottom: 6px">当前版本下暂无「${escapeHtml(scopeLabel)}」单据</div>
          <p style="margin: 0 0 12px 0; font-size: 13px; color: var(--rm-text-secondary); line-height: 1.55;">
            部分提报或跨组关注的缺陷尚未排入特定目标版本，可切换至「全部活跃迭代」查看完整列表。
          </p>
          <div>
            <button type="button" class="rm-btn rm-btn-primary" data-action="pick-version" data-version-id="all">切换至全部版本查看</button>
          </div>
        </div>
      `;
      return;
    }

    if (this.state.viewMode === 'kanban') {
      mainEl.innerHTML = this._renderKanban(derived.visibleIssues);
    } else if (this.state.viewMode === 'list') {
      mainEl.innerHTML = this._renderListTable(derived.visibleIssues);
    } else {
      mainEl.innerHTML = this._renderHierarchyTreegrid();
    }
  }

  _renderLinkedMrsRegion() {
    if (!this._ensureShell()) return;
    const el = this.mountEl.querySelector('[data-region="linked-mrs"]');
    if (el) {
      el.innerHTML = this._renderLinkedMrsSection();
    }
  }

  _renderDetailRegion() {
    if (!this._ensureShell()) return;
    const detailEl = this.mountEl.querySelector('[data-region="detail"]');
    if (detailEl) {
      detailEl.innerHTML = this._renderDetailPanel();
    }
  }

  _renderModalRegion() {
    if (!this._ensureShell()) return;
    const modalEl = this.mountEl.querySelector('[data-region="modal"]');
    if (modalEl) {
      modalEl.innerHTML = this._renderActiveModal();
    }
  }

  _syncThemeDom() {
    if (!this._ensureShell()) return;
    const rootEl = this.mountEl.querySelector('.rm-root');
    if (rootEl) {
      rootEl.setAttribute('data-theme', this.state.theme);
      if (this.state.themeOverride) {
        rootEl.setAttribute('data-theme-override', 'true');
      } else if (typeof rootEl.removeAttribute === 'function') {
        rootEl.removeAttribute('data-theme-override');
      }
    }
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

  async _applyStatusFilterChange({ refocusStatusId = null } = {}) {
    const needClosed = this._needsClosedInPool();
    this.state.includeClosed = needClosed;
    this.state.columnLimits = createDefaultColumnLimits();
    this.state.listLimit = LIST_PAGE_SIZE;

    const restoreOptionFocus = () => {
      if (refocusStatusId && this.state.openMenuId === 'status' && this.mountEl?.querySelector) {
        const opt = this.mountEl.querySelector(`[data-action="toggle-status-option"][data-status-id="${refocusStatusId}"]`);
        if (opt && typeof opt.focus === 'function') opt.focus();
      }
    };

    if (this.state.viewMode === 'hierarchy') {
      const reloadPromise = this.reloadIssues();
      const reqSeq = this._listRequestSeq;
      restoreOptionFocus();
      await reloadPromise;
      if (reqSeq === this._listRequestSeq) {
        restoreOptionFocus();
      }
      return;
    }

    if ((needClosed && !this.state.loadedIncludeClosed) || this.state.serverStatusFilterKey !== '') {
      const reloadPromise = this.reloadIssues({ forceServerQuery: Boolean(this.state.serverSearchQuery) });
      const reqSeq = this._listRequestSeq;
      restoreOptionFocus();
      await reloadPromise;
      if (reqSeq === this._listRequestSeq) {
        restoreOptionFocus();
      }
      return;
    }

    const metrics = this._deriveDisplayMetrics();
    this._renderStatusDropdown(metrics);
    this._renderToolbarStats(metrics);
    this._renderTrackerDropdown(metrics);
    this._renderFilterReset();
    this._renderMainStage(metrics);
    restoreOptionFocus();
  }

  async _handleToggleArchivedVersions() {
    const reqSeq = ++this._bootstrapRequestSeq;
    this.state.showArchivedVersions = !this.state.showArchivedVersions;
    if (this.state.openMenuId === 'version') {
      this._renderVersionDropdown();
    }
    try {
      const bootstrap = await this.api.getBootstrap({
        includeClosedVersions: this.state.showArchivedVersions,
      });
      if (reqSeq !== this._bootstrapRequestSeq) return;
      this.state.bootstrap = bootstrap;
      this._registerStatuses(bootstrap?.statuses);
      this._renderToolbarStats();
      if (this.state.openMenuId === 'version') {
        this._renderVersionDropdown();
      }
    } catch (err) {
      if (reqSeq !== this._bootstrapRequestSeq) return;
      this.state.loadErrorMessage = err?.message || '加载历史版本列表失败';
      this._renderBanner();
    }
  }

  async _handleDelegatedClick(event) {
    const targetEl = event.target?.closest ? event.target.closest('[data-action]') : null;
    if (!targetEl || (this.mountEl.contains && !this.mountEl.contains(targetEl))) return;
    const action = targetEl.getAttribute('data-action');
    if (!action) return;

    switch (action) {
      case 'edit-staged-hours':
      case 'edit-staged-comment':
      case 'toggle-force-create':
        // Handled exclusively via input/change listeners
        return;

      case 'toggle-menu':
        this._toggleDropdownMenu(targetEl.getAttribute('data-menu'), targetEl);
        return;

      case 'pick-version': {
        const nextVersionId = targetEl.getAttribute('data-version-id') || 'all';
        const prevVersionId = this.state.versionId;
        this.state.versionId = nextVersionId;
        if ((prevVersionId === 'all') !== (nextVersionId === 'all')) {
          if (this.state.statusFilterMode === 'active' || this.state.statusFilterMode === 'all') {
            this.state.statusFilterMode = nextVersionId !== 'all' ? 'all' : 'active';
          }
        }
        this.overlayStack.remove('menu-version', { restoreFocus: true });
        this.state.openMenuId = null;
        await this.reloadIssues({ forceServerQuery: Boolean(this.state.serverSearchQuery) });
        return;
      }

      case 'set-status-preset': {
        const preset = targetEl.getAttribute('data-preset');
        if (preset === 'active' || preset === 'all' || preset === 'review') {
          this.state.statusFilterMode = preset;
          this.state.selectedStatusIds.clear();
          this.overlayStack.remove('menu-status', { restoreFocus: true });
          this.state.openMenuId = null;
          await this._applyStatusFilterChange();
        }
        return;
      }

      case 'toggle-status-option': {
        const sid = Number(targetEl.getAttribute('data-status-id'));
        if (!Number.isInteger(sid) || sid <= 0) return;
        if (this.state.statusFilterMode !== 'custom') {
          this.state.statusFilterMode = 'custom';
          this.state.selectedStatusIds = new Set([sid]);
        } else if (this.state.selectedStatusIds.has(sid)) {
          this.state.selectedStatusIds.delete(sid);
          if (this.state.selectedStatusIds.size === 0) {
            this.state.statusFilterMode = 'active';
          }
        } else {
          this.state.selectedStatusIds.add(sid);
        }
        await this._applyStatusFilterChange({ refocusStatusId: sid });
        return;
      }

      case 'toggle-archived-versions':
        await this._handleToggleArchivedVersions();
        return;

      case 'set-scope': {
        this.state.scope = targetEl.getAttribute('data-scope') || 'sole';
        this.overlayStack.remove('menu-scope', { restoreFocus: true });
        this.state.openMenuId = null;
        await this.reloadIssues({ forceServerQuery: Boolean(this.state.serverSearchQuery) });
        return;
      }

      case 'set-view': {
        const nextView = targetEl.getAttribute('data-view') || 'kanban';
        const prevView = this.state.viewMode;
        if (nextView === prevView) return;
        this.state.viewMode = nextView;

        if (nextView === 'hierarchy') {
          const expectedKey = this._currentHierarchyKey(this.state.searchQuery.trim());
          if (this.state.loadedHierarchyKey === expectedKey) {
            const metrics = this._deriveDisplayMetrics();
            this._renderViewTabs();
            this._renderStatusDropdown(metrics);
            this._renderToolbarStats(metrics);
            this._renderTrackerDropdown(metrics);
            this._renderFilterReset();
            this._renderMainStage(metrics);
          } else {
            await this.reloadIssues();
          }
          return;
        }

        // Switching out of hierarchy: reload un-narrowed pool if server narrowed by status or search mismatch
        const needPoolRestore =
          prevView === 'hierarchy' &&
          (this.state.serverStatusFilterKey !== '' ||
            this.state.serverSearchQuery !== this.state.searchQuery.trim());
        if (needPoolRestore) {
          await this.reloadIssues({ forceServerQuery: Boolean(this.state.searchQuery.trim()) });
          return;
        }
        const metrics = this._deriveDisplayMetrics();
        this._renderViewTabs();
        this._renderStatusDropdown(metrics);
        this._renderToolbarStats(metrics);
        this._renderTrackerDropdown(metrics);
        this._renderFilterReset();
        this._renderMainStage(metrics);
        return;
      }

      case 'set-tracker': {
        this.state.trackerFilter = Number(targetEl.getAttribute('data-tracker') || 0);
        this.overlayStack.remove('menu-tracker', { restoreFocus: true });
        this.state.openMenuId = null;
        this.state.columnLimits = createDefaultColumnLimits();
        this.state.listLimit = LIST_PAGE_SIZE;
        const metrics = this._deriveDisplayMetrics();
        this._renderTrackerDropdown(metrics);
        this._renderFilterReset();
        this._renderMainStage(metrics);
        return;
      }

      case 'reset-filters': {
        this._closeOpenMenu({ restoreFocus: false });
        if (this._searchDebounceTimer) {
          clearTimeout(this._searchDebounceTimer);
          this._searchDebounceTimer = null;
        }
        const prevVersionId = this.state.versionId;
        const prevScope = this.state.scope;
        const prevServerSearch = this.state.serverSearchQuery;
        const prevServerStatusKey = this.state.serverStatusFilterKey;

        this.state.versionId = 'all';
        this.state.scope = 'sole';
        this.state.statusFilterMode = 'active';
        this.state.selectedStatusIds.clear();
        this.state.includeClosed = false;
        this.state.trackerFilter = 0;
        this.state.searchQuery = '';
        this.state.columnLimits = createDefaultColumnLimits();
        this.state.listLimit = LIST_PAGE_SIZE;

        const searchInput = this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="search-input"]') : null;
        if (searchInput) {
          searchInput.value = '';
        }

        const needServerReload =
          prevVersionId !== 'all' ||
          prevScope !== 'sole' ||
          prevServerSearch !== '' ||
          prevServerStatusKey !== '' ||
          (this.state.viewMode === 'hierarchy' &&
            (this.state.loadedIncludeClosed !== false ||
              this.state.loadedHierarchyKey !== this._currentHierarchyKey('')));

        if (needServerReload) {
          await this.reloadIssues({ forceServerQuery: false });
        } else {
          const metrics = this._deriveDisplayMetrics();
          this._syncToolbarAndBanner(metrics);
          this._renderMainStage(metrics);
        }
        return;
      }

      case 'load-more-column': {
        const colKey = targetEl.getAttribute('data-column-key');
        if (colKey) {
          this.state.columnLimits[colKey] =
            (this.state.columnLimits[colKey] || KANBAN_COL_PAGE_SIZE) + KANBAN_COL_PAGE_SIZE;
          this._renderMainStage();
        }
        return;
      }

      case 'load-more-list':
        this.state.listLimit = (this.state.listLimit || LIST_PAGE_SIZE) + LIST_PAGE_SIZE;
        this._renderMainStage();
        return;

      case 'retry-bootstrap':
        this.loadBootstrapAndIssues().catch((err) => {
          this.state.loadErrorMessage = err?.message || '连接检测失败';
          this._renderBanner();
        });
        return;

      case 'open-redmine-settings':
        if (this.onOpenSettings) this.onOpenSettings();
        return;

      case 'toggle-detail-expand': {
        this._stopDetailResize();
        if (this.state.openMenuId === 'transition') {
          this._closeOpenMenu({ restoreFocus: false });
        }
        this.state.detailExpanded = !this.state.detailExpanded;
        const panelEl = this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="detail-panel"]') : null;
        if (panelEl) {
          const expandedStr = String(this.state.detailExpanded);
          panelEl.setAttribute('data-expanded', expandedStr);
          const expandBtn =
            (panelEl.querySelector ? panelEl.querySelector('[data-action="toggle-detail-expand"]') : null) || targetEl;
          if (expandBtn) {
            expandBtn.setAttribute('aria-pressed', expandedStr);
            expandBtn.textContent = this.state.detailExpanded ? '还原' : '展开';
          }
          const existingResizer = panelEl.querySelector ? panelEl.querySelector('[data-role="detail-resizer"]') : null;
          if (this.state.detailExpanded) {
            if (existingResizer && typeof existingResizer.remove === 'function') {
              existingResizer.remove();
            }
          } else if (!existingResizer) {
            const doc = this.mountEl?.ownerDocument || globalThis.document;
            if (doc && typeof doc.createElement === 'function' && typeof panelEl.insertBefore === 'function') {
              const resizer = doc.createElement('div');
              resizer.className = 'rm-detail-resizer';
              resizer.setAttribute('data-role', 'detail-resizer');
              resizer.setAttribute('role', 'separator');
              resizer.setAttribute('aria-orientation', 'vertical');
              resizer.setAttribute('aria-label', '拖拽或使用左右方向键调整详情面板宽度');
              resizer.setAttribute('tabindex', '0');
              panelEl.insertBefore(resizer, panelEl.firstChild || null);
            }
          }
          expandBtn?.focus?.();
        } else {
          this._renderDetailRegion();
          const nextBtn = this.mountEl?.querySelector
            ? this.mountEl.querySelector('[data-action="toggle-detail-expand"]')
            : null;
          nextBtn?.focus?.();
        }
        return;
      }

      case 'preview-image': {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        const imgSrc = String(targetEl.getAttribute('data-image-src') || '');
        if (!SAFE_ATTACHMENT_SRC_RE.test(imgSrc)) {
          return;
        }
        event.preventDefault();
        const filename = targetEl.getAttribute('data-image-name') || '附件图片';
        const alt = targetEl.getAttribute('data-image-alt') || filename;
        this.openImagePreviewModal({ src: imgSrc, filename, alt }, targetEl);
        return;
      }

      case 'open-detail': {
        if (event.target?.closest && event.target.closest('a, input, textarea')) {
          return;
        }
        const isButtonClick = Boolean(event.target?.closest && event.target.closest('button'));
        if (!isButtonClick) {
          const win = this.mountEl?.ownerDocument?.defaultView || globalThis.window;
          const selectedText = win?.getSelection?.()?.toString?.().trim();
          if (selectedText) return;
        }
        const id = Number(targetEl.getAttribute('data-issue-id'));
        const focusTrigger =
          typeof targetEl.matches === 'function' && targetEl.matches('button')
            ? targetEl
            : targetEl.querySelector?.('.rm-card-title-btn') || targetEl;
        await this.openIssueDetail(id, focusTrigger);
        return;
      }

      case 'retry-detail': {
        const id = Number(targetEl.getAttribute('data-issue-id') || this.state.detailIssueId);
        await this.openIssueDetail(id, null, { preserveTrigger: true });
        return;
      }

      case 'close-detail':
        this.closeIssueDetail();
        return;

      case 'switch-detail-tab':
        this.state.activeDetailTab = targetEl.getAttribute('data-tab') || 'overview';
        this._renderDetailRegion();
        return;

      case 'transition-status': {
        const issueId = Number(targetEl.getAttribute('data-issue-id'));
        const statusId = Number(targetEl.getAttribute('data-status-id'));
        const triggerBtn =
          (this.mountEl?.querySelector ? this.mountEl.querySelector('[data-region="transition-trigger"]') : null) ||
          targetEl;
        if (this.state.openMenuId === 'transition') {
          this._closeOpenMenu({ restoreFocus: false });
        }
        await this.submitIssueUpdate(issueId, { statusId }, triggerBtn);
        return;
      }

      case 'preview-comment': {
        const id = Number(targetEl.getAttribute('data-issue-id'));
        const md = this.state.draftCommentsByIssue.get(id) || '';
        if (!md.trim()) return;
        const res = await this.api.previewMarkdown(md, { appendAiNote: false });
        this.state.commentPreviewHtml = res.renderedHtml;
        this._renderDetailRegion();
        return;
      }

      case 'submit-comment': {
        const id = Number(targetEl.getAttribute('data-issue-id'));
        const md = this.state.draftCommentsByIssue.get(id) || '';
        if (!md.trim()) return;
        await this.submitIssueUpdate(id, { commentMd: md, appendAiNote: false }, targetEl);
        return;
      }

      case 'save-triage-note': {
        const id = Number(targetEl.getAttribute('data-issue-id'));
        const ta = this.mountEl.querySelector('[data-role="triage-note-input"]');
        const contentMd = ta ? ta.value : '';
        const { triageNote } = await this.api.saveTriageNote(id, {
          sessionId: this.sessionId || undefined,
          readiness: this.state.activeDetail?.triageNote?.readiness || 'diagnose-first',
          changeProposal: this.state.activeDetail?.triageNote?.changeProposal || 'unknown',
          contentMd,
        });
        if (this.state.activeDetail?.id === id) {
          this.state.activeDetail.triageNote = triageNote;
        }
        this.state.bannerMessage = `单据 #${id} 排查笔记已保存`;
        this._renderBanner();
        this._renderDetailRegion();
        return;
      }

      case 'toggle-tree-node': {
        const id = Number(targetEl.getAttribute('data-issue-id'));
        if (this.state.collapsedNodeIds.has(id)) this.state.collapsedNodeIds.delete(id);
        else this.state.collapsedNodeIds.add(id);
        this._renderMainStage();
        return;
      }

      case 'apply-field-suggestion': {
        const k = targetEl.getAttribute('data-missing-key');
        const sug = targetEl.getAttribute('data-suggestion') || '';
        if (this.state.activeModal?.values && k) {
          this.state.activeModal.values[k] = sug;
          this._renderModalRegion();
        }
        return;
      }

      case 'confirm-missing-fields': {
        const m = this.state.activeModal;
        if (!m || m.type !== 'missing_fields') return;
        const customFields = { ...(m.pendingPatch?.customFields || {}), ...m.values };
        this.overlayStack.remove('modal-missing-fields', { restoreFocus: false });
        this.state.activeModal = null;
        this._renderModalRegion();
        await this.submitIssueUpdate(m.issueId, { ...m.pendingPatch, customFields });
        return;
      }

      case 'open-timesheet-modal':
        this.openTimesheetModal(targetEl);
        return;

      case 'stage-issue-hour': {
        const d = this.state.activeDetail;
        if (!d) return;
        this.stageTimesheetEntry({
          issueId: d.id,
          subject: d.subject,
          hours: 2.0,
          activityId: d.tracker.id === 5 ? 17 : 27,
        });
        return;
      }

      case 'add-preset-entry':
        this.stageTimesheetEntry({
          issueId: Number(targetEl.getAttribute('data-issue-id')),
          subject: targetEl.getAttribute('data-title') || '',
          hours: Number(targetEl.getAttribute('data-hours') || 1.0),
          activityId: Number(targetEl.getAttribute('data-activity-id') || 34),
        });
        return;

      case 'remove-staged-entry': {
        const idx = Number(targetEl.getAttribute('data-index'));
        this.state.stagedTimesheet.splice(idx, 1);
        this._renderToolbarStats();
        this._renderModalRegion();
        return;
      }

      case 'commit-staged-timesheet':
        await this.commitStagedTimesheet();
        return;

      case 'open-activity-issue': {
        const id = Number(targetEl.getAttribute('data-issue-id'));
        this._closeOpenMenu({ restoreFocus: false });
        if (Number.isInteger(id) && id > 0) {
          this.state.activityItems = this.state.activityItems.filter((x) => Number(x.id) !== id);
          if (this._onMarkActivityIssueRead) this._onMarkActivityIssueRead(id);
          this._renderActivityDropdown();
          await this.openIssueDetail(id, null);
        }
        return;
      }

      case 'mark-activity-read': {
        this._closeOpenMenu({ restoreFocus: false });
        this.state.activityItems = [];
        if (this._onMarkActivityRead) this._onMarkActivityRead();
        this._renderActivityDropdown();
        return;
      }

      case 'open-forge-mr':
      case 'open-forge-mr-split': {
        const mrUrl = targetEl.getAttribute('data-mr-url') || '';
        if (!isSafeHttpUrl(mrUrl)) return;
        const preferNewPane = action === 'open-forge-mr-split';
        const canOpenInForge = targetEl.getAttribute('data-can-open-in-forge') !== '0';
        if (this.onOpenForgeMr) {
          this.onOpenForgeMr(mrUrl, { preferNewPane, sessionId: this.sessionId, canOpenInForge });
        } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(mrUrl, '_blank', 'noopener,noreferrer');
        }
        return;
      }

      case 'track-forge-mr': {
        const mrUrl = targetEl.getAttribute('data-mr-url') || '';
        if (!isSafeHttpUrl(mrUrl) || !this.sessionId || typeof this.api?.trackSessionMr !== 'function') return;
        try {
          await this.api.trackSessionMr(this.sessionId, mrUrl);
          if (Array.isArray(this.state.linkedMrsData?.items)) {
            this.state.linkedMrsData = {
              ...this.state.linkedMrsData,
              items: this.state.linkedMrsData.items.map((item) =>
                item.url === mrUrl ? { ...item, trackedInSession: true } : item
              ),
            };
          }
          this.state.bannerMessage = '已将该 GitLab MR 关联到当前 DSH 会话';
          this._renderBanner();
          this._renderLinkedMrsRegion();
        } catch (err) {
          this.state.bannerMessage = err?.message || '关联 MR 到会话失败';
          this._renderBanner();
        }
        return;
      }

      case 'close-modal':
        if (targetEl.classList?.contains('rm-modal-backdrop') && event.target !== targetEl) {
          return;
        }
        this.overlayStack.popTop();
        return;

      default:
        return;
    }
  }

  _handleDelegatedInput(event) {
    const el = event.target;
    if (!el || typeof el.getAttribute !== 'function') return;

    const role = el.getAttribute('data-role');
    if (role === 'search-input') {
      this.state.searchQuery = el.value;
      this._renderFilterReset();
      if (this._searchDebounceTimer) {
        clearTimeout(this._searchDebounceTimer);
        this._searchDebounceTimer = null;
      }
      this._searchDebounceTimer = setTimeout(() => {
        this._searchDebounceTimer = null;
        this._applyDebouncedSearch();
      }, SEARCH_DEBOUNCE_MS);
      return;
    }

    if (role === 'comment-draft-input') {
      const id = Number(el.getAttribute('data-issue-id'));
      this.state.draftCommentsByIssue.set(id, el.value);
      return;
    }

    const missingKey = el.getAttribute('data-missing-key');
    if (missingKey && String(el.tagName || '').toLowerCase() === 'input') {
      if (this.state.activeModal?.values) {
        this.state.activeModal.values[missingKey] = el.value;
      }
      return;
    }

    const action = el.getAttribute('data-action');
    if (action === 'edit-staged-comment') {
      const idx = Number(el.getAttribute('data-index'));
      if (this.state.stagedTimesheet[idx]) {
        this.state.stagedTimesheet[idx].comments = el.value;
      }
    }
  }

  _applyDebouncedSearch() {
    const trimmed = String(this.state.searchQuery || '').trim();
    if (this.state.viewMode === 'hierarchy') {
      this._renderFilterReset();
      if (trimmed === '' && this.state.serverSearchQuery !== '') {
        void this.reloadIssues();
      }
      return;
    }

    // In kanban/list: if a prior Enter server search narrowed `this.state.issues`, restore or refresh from cached server pool
    if (this.state.serverSearchQuery) {
      if (trimmed === '') {
        void this.reloadIssues({ forceServerQuery: false });
      } else if (trimmed !== this.state.serverSearchQuery) {
        void this.reloadIssues({ forceServerQuery: true });
      }
      return;
    }

    // Normal fast path: zero-network instant local filter without touching search-input
    this.state.columnLimits = createDefaultColumnLimits();
    this.state.listLimit = LIST_PAGE_SIZE;
    const metrics = this._deriveDisplayMetrics();
    this._renderStatusDropdown(metrics);
    this._renderToolbarStats(metrics);
    this._renderTrackerDropdown(metrics);
    this._renderFilterReset();
    this._renderMainStage(metrics);
  }

  _handleDelegatedPointerDown(event) {
    if (event.button !== 0 || this.state.detailExpanded) return;
    const resizerEl = event.target?.closest ? event.target.closest('[data-role="detail-resizer"]') : null;
    if (!resizerEl || (this.mountEl.contains && !this.mountEl.contains(resizerEl))) return;
    const panelEl = this.mountEl?.querySelector ? this.mountEl.querySelector('[data-role="detail-panel"]') : null;
    if (!panelEl) return;

    event.preventDefault();
    this._stopDetailResize();
    if (this.state.openMenuId === 'transition') {
      this._closeOpenMenu({ restoreFocus: false });
    }

    const win = this.mountEl?.ownerDocument?.defaultView || globalThis.window;
    if (!win || typeof win.addEventListener !== 'function') return;

    const startX = Number(event.clientX || 0);
    const startWidth =
      (typeof panelEl.getBoundingClientRect === 'function' ? panelEl.getBoundingClientRect().width : 0) ||
      this._clampedDetailWidth(this.state.detailWidthPx);

    panelEl.setAttribute('data-resizing', 'true');
    let latestWidth = startWidth;

    const onMove = (moveEvent) => {
      const deltaX = startX - Number(moveEvent.clientX || 0);
      latestWidth = this._applyDetailWidth(startWidth + deltaX, { persist: false });
    };

    const finish = () => {
      this._stopDetailResize();
      this._applyDetailWidth(latestWidth, { persist: true });
    };

    win.addEventListener('pointermove', onMove);
    win.addEventListener('pointerup', finish);
    win.addEventListener('pointercancel', finish);
    win.addEventListener('blur', finish);

    this._resizeCleanup = () => {
      win.removeEventListener('pointermove', onMove);
      win.removeEventListener('pointerup', finish);
      win.removeEventListener('pointercancel', finish);
      win.removeEventListener('blur', finish);
      if (typeof panelEl.removeAttribute === 'function') {
        panelEl.removeAttribute('data-resizing');
      }
    };
  }

  _handleDelegatedChange(event) {
    const el = event.target;
    if (!el || typeof el.getAttribute !== 'function') return;
    const action = el.getAttribute('data-action');
    if (action === 'edit-staged-hours') {
      const idx = Number(el.getAttribute('data-index'));
      if (this.state.stagedTimesheet[idx]) {
        this.state.stagedTimesheet[idx].hours = Number(el.value) || 0.5;
      }
      return;
    }
    if (action === 'toggle-force-create') {
      const idx = Number(el.getAttribute('data-index'));
      if (this.state.stagedTimesheet[idx]) {
        this.state.stagedTimesheet[idx].forceCreate = Boolean(el.checked);
      }
    }
  }

  _handleDelegatedKeyDown(event) {
    if (isImeComposing(event)) return;
    const target = event.target;
    if (!target || typeof target.getAttribute !== 'function') return;

    if (target.getAttribute('data-role') === 'detail-resizer' && !this.state.detailExpanded) {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home') {
        event.preventDefault();
        if (this.state.openMenuId === 'transition') {
          this._closeOpenMenu({ restoreFocus: false });
        }
        const currentWidth = this._clampedDetailWidth(this.state.detailWidthPx);
        if (event.key === 'ArrowLeft') {
          this._applyDetailWidth(currentWidth + DETAIL_RESIZE_STEP, { persist: true });
        } else if (event.key === 'ArrowRight') {
          this._applyDetailWidth(currentWidth - DETAIL_RESIZE_STEP, { persist: true });
        } else {
          this._applyDetailWidth(DETAIL_DEFAULT_WIDTH, { persist: true });
        }
      }
      return;
    }

    if (target.getAttribute('data-role') === 'search-input' && event.key === 'Enter') {
      if (this._searchDebounceTimer) {
        clearTimeout(this._searchDebounceTimer);
        this._searchDebounceTimer = null;
      }
      this.state.searchQuery = target.value;
      const trimmed = String(this.state.searchQuery || '').trim();
      if (this.state.viewMode === 'hierarchy') {
        void this.reloadIssues();
      } else if (trimmed) {
        void this.reloadIssues({ forceServerQuery: true });
      } else if (this.state.serverSearchQuery) {
        void this.reloadIssues({ forceServerQuery: false });
      } else {
        this._applyDebouncedSearch();
      }
      return;
    }

    const menuBox = target.closest ? target.closest('[data-menu-box]') : null;
    if (
      menuBox &&
      (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End')
    ) {
      const options = Array.from(menuBox.querySelectorAll('[role="option"]:not([disabled])'));
      if (options.length > 0) {
        event.preventDefault();
        const idx = options.indexOf(target);
        let nextIdx = 0;
        if (event.key === 'ArrowDown') nextIdx = idx >= 0 ? (idx + 1) % options.length : 0;
        else if (event.key === 'ArrowUp') nextIdx = idx >= 0 ? (idx - 1 + options.length) % options.length : options.length - 1;
        else if (event.key === 'End') nextIdx = options.length - 1;
        options[nextIdx]?.focus?.();
      }
      return;
    }

    const rowEl = target.closest ? target.closest('[data-tree-issue-id]') : null;
    if (rowEl) {
      const id = Number(rowEl.getAttribute('data-tree-issue-id'));
      if (event.key === 'ArrowLeft' && !this.state.collapsedNodeIds.has(id)) {
        event.preventDefault();
        this.state.collapsedNodeIds.add(id);
        this._renderMainStage();
      } else if (event.key === 'ArrowRight' && this.state.collapsedNodeIds.has(id)) {
        event.preventDefault();
        this.state.collapsedNodeIds.delete(id);
        this._renderMainStage();
      } else if (event.key === 'Enter') {
        if (target.closest && target.closest('button')) return;
        event.preventDefault();
        const focusBtn = rowEl.querySelector?.('.rm-card-title-btn') || rowEl;
        void this.openIssueDetail(id, focusBtn);
      }
    }
  }
}
