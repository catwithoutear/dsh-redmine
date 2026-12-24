export const KANBAN_COLUMNS = Object.freeze([
  { key: 'todo', title: '待处理', defaultTargetStatusId: 1 },
  { key: 'doing', title: '进行中', defaultTargetStatusId: 2 },
  { key: 'review', title: '待验证 / 待合入', defaultTargetStatusId: 3 },
  { key: 'done', title: '已关闭', defaultTargetStatusId: 5 },
]);

export const COLUMN_SORT_ORDER = Object.freeze({
  todo: 0,
  doing: 1,
  review: 2,
  done: 3,
});

export const KANBAN_COL_PAGE_SIZE = 50;
export const LIST_PAGE_SIZE = 100;
export const SEARCH_DEBOUNCE_MS = 120;

export const DETAIL_WIDTH_STORAGE_KEY = 'dsh-redmine:detail-width';
export const DETAIL_MIN_WIDTH = 360;
export const DETAIL_DEFAULT_WIDTH = 520;
export const DETAIL_MAX_RATIO = 0.85;
export const DETAIL_RESIZE_STEP = 40;
export const SAFE_ATTACHMENT_SRC_RE = /^\/api\/redmine\/attachments\/\d+$/;

export const SCOPE_LABELS = Object.freeze({
  sole: '仅我独担',
  collab: '含多人协作',
  watched: '我关注的',
  reported: '我报告的',
  all: '全项目',
});

export const ACTIVITY_KIND_LABELS = Object.freeze({
  status_and_comment: '状态变更与评论',
  status: '状态变更',
  comment: '新增评论',
  updated: '单据更新',
});

export const MR_STATE_LABELS = Object.freeze({
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
});

export const MR_CHECKS_LABELS = Object.freeze({
  success: 'Pipeline 通过',
  pending: 'Pipeline 运行中',
  failure: 'Pipeline 失败',
  none: '无流水线',
});

export const MR_REVIEW_LABELS = Object.freeze({
  approved: '已批准',
  'changes-requested': '待修改',
  'review-required': '待评审',
});

export const BRANCH_STATE_LABELS = Object.freeze({
  root: '主任务分支',
  aligned: '与父单分支一致',
  subbranch: '派生子分支',
  mismatch: '与父单分支不一致',
  missing: '未填写分支',
  unknown: '父单无权限核对',
});

export function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function statusBadgeTone(statusObj) {
  if (!statusObj) return 'todo';
  if (statusObj.isOnHold) return 'onhold';
  if (statusObj.columnKey === 'doing') return 'doing';
  if (statusObj.columnKey === 'review') return 'review';
  if (statusObj.columnKey === 'done') return 'done';
  return 'todo';
}

export function mrStateTone(mr) {
  if (mr?.draft) return 'todo';
  if (mr?.state === 'merged') return 'done';
  if (mr?.state === 'closed') return 'onhold';
  return 'doing';
}

export function mrChecksTone(checksRollup) {
  if (checksRollup === 'success') return 'done';
  if (checksRollup === 'failure') return 'danger';
  if (checksRollup === 'pending') return 'review';
  return 'todo';
}

export function isSafeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function createDefaultColumnLimits() {
  return {
    todo: KANBAN_COL_PAGE_SIZE,
    doing: KANBAN_COL_PAGE_SIZE,
    review: KANBAN_COL_PAGE_SIZE,
    done: KANBAN_COL_PAGE_SIZE,
  };
}

export function createInitialWorkbenchState({ initThemeMode, initResolvedTheme, themeOverride, detailWidthPx }) {
  return {
    themeMode: initThemeMode,
    theme: initResolvedTheme,
    themeOverride: Boolean(themeOverride),
    viewMode: 'kanban', // 'kanban' | 'list' | 'hierarchy'
    activeProjectId: null, // null = plugin default project; number = explicit workbench view project
    activeProjectKey: '',
    selectionEpoch: 0,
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
    detailWidthPx,

    /** @type {Map<number, string>} Per-issue isolated unsent comment drafts */
    draftCommentsByIssue: new Map(),
    commentPreviewHtml: '',

    activeModal: null,
    stagedTimesheet: [],
    activityItems: [],
    bannerMessage: '',
    loadErrorMessage: '',
    onboardingDismissed: false,
  };
}

export function isStatusDone(statusObj) {
  if (!statusObj) return false;
  if (Boolean(statusObj.isClosed) || statusObj.columnKey === 'done') return true;
  const lower = String(statusObj.name || '').trim().toLowerCase();
  if (lower) {
    return (
      /\b(?:resolved|closed|rejected|done)\b/.test(lower) ||
      lower.includes('已解决') ||
      lower.includes('已关闭')
    );
  }
  const id = Number(statusObj.id);
  return id === 3 || id === 5;
}

export function detectWorkbenchHostTheme(mountEl) {
  const doc = mountEl?.ownerDocument || globalThis.document;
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

export function matchesLocalIssueQuery(iss, queryLower) {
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

export function matchesIssueStatusFilter(iss, statusFilterMode, selectedStatusIds) {
  if (statusFilterMode === 'all') return true;
  if (statusFilterMode === 'active') return !iss.status?.isClosed;
  if (statusFilterMode === 'review') return iss.status?.columnKey === 'review';
  if (statusFilterMode === 'custom') {
    if (selectedStatusIds.size === 0) return !iss.status?.isClosed;
    return selectedStatusIds.has(Number(iss.status?.id));
  }
  return true;
}

/**
 * Derives single-source `searchMatched`, `statusCounts`, `statusMatched`, `visibleIssues`,
 * `trackerCounts`, and `sprintProgress`.
 * Skips redundant local filtering when `viewMode === 'hierarchy'` or when `serverSearchQuery` already
 * matches `searchQuery.trim()` (preserving server-side description matches).
 */
export function deriveWorkbenchMetrics(state) {
  const trimmed = String(state.searchQuery || '').trim();
  const useLocalSearch =
    state.viewMode !== 'hierarchy' &&
    Boolean(trimmed) &&
    !(state.serverSearchQuery && state.serverSearchQuery === trimmed);

  const searchMatched = useLocalSearch
    ? state.issues.filter((iss) => matchesLocalIssueQuery(iss, trimmed.toLowerCase()))
    : state.issues;

  const statusCounts = {};
  for (const iss of searchMatched) {
    const sid = Number(iss.status?.id || 0);
    if (sid > 0) {
      statusCounts[sid] = (statusCounts[sid] || 0) + 1;
    }
  }

  const statusMatched =
    state.viewMode === 'hierarchy'
      ? searchMatched
      : searchMatched.filter((iss) => matchesIssueStatusFilter(iss, state.statusFilterMode, state.selectedStatusIds));

  const trackerCounts = { 0: statusMatched.length };
  for (const t of state.bootstrap?.trackers || []) {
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
    state.trackerFilter === 0
      ? statusMatched
      : statusMatched.filter((iss) => iss.tracker.id === state.trackerFilter);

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

export function clampWorkbenchDetailWidth(mountEl, rawPx) {
  const numeric = Number.isFinite(Number(rawPx)) ? Math.round(Number(rawPx)) : DETAIL_DEFAULT_WIDTH;
  const wsEl = mountEl?.querySelector ? mountEl.querySelector('.rm-workspace') : null;
  const win = mountEl?.ownerDocument?.defaultView || globalThis.window;
  const wsWidth =
    (wsEl && typeof wsEl.getBoundingClientRect === 'function' ? wsEl.getBoundingClientRect().width : 0) ||
    Number(win?.innerWidth || 0);
  const maxW = wsWidth > 0 ? Math.max(DETAIL_MIN_WIDTH, Math.floor(wsWidth * DETAIL_MAX_RATIO)) : 1400;
  return Math.min(maxW, Math.max(DETAIL_MIN_WIDTH, numeric));
}
