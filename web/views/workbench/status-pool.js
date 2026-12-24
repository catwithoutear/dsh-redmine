import {
  COLUMN_SORT_ORDER,
  LIST_PAGE_SIZE,
  createDefaultColumnLimits,
} from './helpers.js';
import {
  syncWorkbenchToolbarAndBannerDom,
  renderMainStageDom,
  renderVersionDropdownDom,
  renderBannerDom,
  renderStatusDropdownDom,
  renderTrackerDropdownDom,
  renderFilterResetDom,
} from './shell-dom.js';

export function registerStatuses(wb, statuses) {
  if (!Array.isArray(statuses)) return;
  for (const s of statuses) {
    const sid = Number(s?.id);
    if (!Number.isInteger(sid) || sid <= 0) continue;
    wb._discoveredStatusesById.set(sid, {
      id: sid,
      name: String(s.name || ''),
      displayLabelZh: String(s.displayLabelZh || s.name || ''),
      columnKey: s.columnKey || 'todo',
      isClosed: Boolean(s.isClosed),
      isOnHold: Boolean(s.isOnHold),
    });
  }
}

export function registerStatusesFromIssues(wb, issues) {
  if (!Array.isArray(issues)) return;
  for (const iss of issues) {
    if (iss?.status) {
      const sid = Number(iss.status.id);
      if (Number.isInteger(sid) && sid > 0 && !wb._discoveredStatusesById.has(sid)) {
        wb._discoveredStatusesById.set(sid, {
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

export function getAvailableStatuses(wb) {
  if (Array.isArray(wb.state.bootstrap?.statuses)) {
    for (const s of wb.state.bootstrap.statuses) {
      const sid = Number(s?.id);
      if (Number.isInteger(sid) && sid > 0 && !wb._discoveredStatusesById.has(sid)) {
        registerStatuses(wb, [s]);
      }
    }
  }
  registerStatusesFromIssues(wb, wb.state.issues);
  return [...wb._discoveredStatusesById.values()].sort((a, b) => {
    const colDiff = (COLUMN_SORT_ORDER[a.columnKey] ?? 9) - (COLUMN_SORT_ORDER[b.columnKey] ?? 9);
    if (colDiff !== 0) return colDiff;
    return a.id - b.id;
  });
}

export function needsClosedInPool(wb) {
  const mode = wb.state.statusFilterMode;
  if (mode === 'all') return true;
  if (mode === 'active' || mode === 'review') return false;
  if (mode === 'custom') {
    for (const sid of wb.state.selectedStatusIds) {
      const meta = wb._discoveredStatusesById.get(Number(sid));
      if (meta ? Boolean(meta.isClosed) : Number(sid) === 5) return true;
    }
    return false;
  }
  return false;
}

export function getServerStatusParams(wb, wantHierarchy) {
  if (!wantHierarchy) {
    return { statusIds: [], statusColumn: '', filterKey: '' };
  }
  if (wb.state.statusFilterMode === 'review') {
    return { statusIds: [], statusColumn: 'review', filterKey: 'col:review' };
  }
  if (wb.state.statusFilterMode === 'custom' && wb.state.selectedStatusIds.size > 0) {
    const sorted = [...wb.state.selectedStatusIds]
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => a - b);
    return { statusIds: sorted, statusColumn: '', filterKey: `ids:${sorted.join(',')}` };
  }
  return { statusIds: [], statusColumn: '', filterKey: '' };
}

export function currentHierarchyKey(wb, queryStr = wb.state.searchQuery.trim()) {
  const needClosed = needsClosedInPool(wb);
  const sp = getServerStatusParams(wb, true);
  const projKey = wb.state.activeProjectId || wb.state.bootstrap?.project?.id || 'default';
  return `${projKey}:${wb.state.versionId}:${wb.state.scope}:${needClosed ? '1' : '0'}:${sp.filterKey}:${queryStr}`;
}

export async function loadBootstrapAndIssuesFlow(wb) {
  const reqSeq = ++wb._bootstrapRequestSeq;
  const epoch = wb.state.selectionEpoch;
  if (wb._bootstrapAbortController) {
    try {
      wb._bootstrapAbortController.abort();
    } catch {
      // ignore
    }
    wb._bootstrapAbortController = null;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  wb._bootstrapAbortController = controller;

  let bootstrap;
  try {
    bootstrap = await wb.api.getBootstrap({
      project: wb.state.activeProjectId || undefined,
      includeClosedVersions: wb.state.showArchivedVersions,
      signal: controller ? controller.signal : undefined,
    });
  } catch (err) {
    if (wb._bootstrapAbortController === controller) {
      wb._bootstrapAbortController = null;
    }
    if (err?.name === 'AbortError' || reqSeq !== wb._bootstrapRequestSeq || epoch !== wb.state.selectionEpoch) {
      return;
    }
    throw err;
  }
  if (wb._bootstrapAbortController === controller) {
    wb._bootstrapAbortController = null;
  }
  if (reqSeq !== wb._bootstrapRequestSeq || epoch !== wb.state.selectionEpoch) return;
  wb.state.bootstrap = bootstrap;
  if (typeof wb.onBootstrapLoaded === 'function') {
    wb.onBootstrapLoaded(bootstrap);
  }
  registerStatuses(wb, bootstrap?.statuses);
  if (!wb.themeManagedExternally && bootstrap?.theme) {
    wb.setTheme(bootstrap.theme);
  }
  if (bootstrap && (bootstrap.configured === false || bootstrap.projectConfigured === false)) {
    wb._listRequestSeq += 1;
    if (wb._listAbortController) {
      try {
        wb._listAbortController.abort();
      } catch {
        // ignore
      }
      wb._listAbortController = null;
    }
    wb._clearDetailState();
    wb.state.isLoadingIssues = false;
    wb.state.loadErrorMessage = '';
    wb.state.loadedIncludeClosed = false;
    wb.state.serverStatusFilterKey = '';
    wb.state.issues = [];
    wb.state.trackerCounts = { 0: 0 };
    wb.state.sprintProgress = { doneCount: 0, totalCount: 0 };
    wb.state.hierarchyRoots = [];
    wb.state.loadedHierarchyKey = null;
    wb.render();
    return;
  }
  await wb.reloadIssues();
}

export async function reloadIssuesFlow(wb, { forceServerQuery = false } = {}) {
  const seq = ++wb._listRequestSeq;
  const epoch = wb.state.selectionEpoch;
  if (wb._listAbortController) {
    try {
      wb._listAbortController.abort();
    } catch {
      // ignore
    }
    wb._listAbortController = null;
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  wb._listAbortController = controller;

  const wantHierarchy = wb.state.viewMode === 'hierarchy';
  const trimmedQuery = String(wb.state.searchQuery || '').trim();
  const qParam = wantHierarchy || forceServerQuery ? trimmedQuery : '';
  const requestIncludeClosed = needsClosedInPool(wb);
  wb.state.includeClosed = requestIncludeClosed;
  const statusParams = getServerStatusParams(wb, wantHierarchy);
  const requestHierarchyKey = currentHierarchyKey(wb, qParam);

  wb.state.isLoadingIssues = true;
  wb.state.loadErrorMessage = '';
  syncWorkbenchToolbarAndBannerDom(wb);

  try {
    const listDto = await wb.api.listIssues({
      project: wb.state.activeProjectId || undefined,
      versionId: wb.state.versionId,
      scope: wb.state.scope,
      q: qParam,
      includeHierarchy: wantHierarchy,
      includeClosed: requestIncludeClosed,
      statusIds: statusParams.statusIds,
      statusColumn: statusParams.statusColumn,
      signal: controller ? controller.signal : undefined,
    });

    if (seq !== wb._listRequestSeq || epoch !== wb.state.selectionEpoch) return;
    if (wb._listAbortController === controller) {
      wb._listAbortController = null;
    }

    wb.state.issues = Array.isArray(listDto.issues) ? listDto.issues : [];
    registerStatusesFromIssues(wb, wb.state.issues);
    wb.state.trackerCounts = listDto.trackerCounts || { 0: wb.state.issues.length };
    wb.state.sprintProgress = listDto.sprintProgress || { doneCount: 0, totalCount: wb.state.issues.length };
    wb.state.poolTruncated = Boolean(listDto.poolTruncated);
    wb.state.totalUpstreamCount = Number(listDto.totalUpstreamCount || wb.state.issues.length);
    wb.state.serverSearchQuery = qParam;
    wb.state.loadedIncludeClosed = requestIncludeClosed;
    wb.state.serverStatusFilterKey = statusParams.filterKey;

    if (wantHierarchy) {
      wb.state.hierarchyRoots = listDto.hierarchyRoots || [];
      wb.state.loadedHierarchyKey = requestHierarchyKey;
    } else {
      wb.state.hierarchyRoots = [];
      wb.state.loadedHierarchyKey = null;
    }

    wb.state.columnLimits = createDefaultColumnLimits();
    wb.state.listLimit = LIST_PAGE_SIZE;
    wb.state.isLoadingIssues = false;
    wb.state.loadErrorMessage = '';

    const metrics = wb._deriveDisplayMetrics();
    syncWorkbenchToolbarAndBannerDom(wb, metrics);
    renderMainStageDom(wb, metrics);
  } catch (err) {
    if (wb._listAbortController === controller) {
      wb._listAbortController = null;
    }
    if (err?.name === 'AbortError' || seq !== wb._listRequestSeq || epoch !== wb.state.selectionEpoch) {
      return;
    }
    wb.state.isLoadingIssues = false;
    wb.state.loadErrorMessage = err?.message || '加载单据列表失败';
    syncWorkbenchToolbarAndBannerDom(wb);
  }
}

export async function applyStatusFilterChangeFlow(wb, { refocusStatusId = null } = {}) {
  const needClosed = needsClosedInPool(wb);
  wb.state.includeClosed = needClosed;
  wb.state.columnLimits = createDefaultColumnLimits();
  wb.state.listLimit = LIST_PAGE_SIZE;

  const restoreOptionFocus = () => {
    if (refocusStatusId && wb.state.openMenuId === 'status' && wb.mountEl?.querySelector) {
      const opt = wb.mountEl.querySelector(`[data-action="toggle-status-option"][data-status-id="${refocusStatusId}"]`);
      if (opt && typeof opt.focus === 'function') opt.focus();
    }
  };

  if (wb.state.viewMode === 'hierarchy') {
    const reloadPromise = wb.reloadIssues();
    const reqSeq = wb._listRequestSeq;
    restoreOptionFocus();
    await reloadPromise;
    if (reqSeq === wb._listRequestSeq) {
      restoreOptionFocus();
    }
    return;
  }

  if ((needClosed && !wb.state.loadedIncludeClosed) || wb.state.serverStatusFilterKey !== '') {
    const reloadPromise = wb.reloadIssues({ forceServerQuery: Boolean(wb.state.serverSearchQuery) });
    const reqSeq = wb._listRequestSeq;
    restoreOptionFocus();
    await reloadPromise;
    if (reqSeq === wb._listRequestSeq) {
      restoreOptionFocus();
    }
    return;
  }

  const metrics = wb._deriveDisplayMetrics();
  renderStatusDropdownDom(wb, metrics);
  wb._renderToolbarStats(metrics);
  renderTrackerDropdownDom(wb, metrics);
  renderFilterResetDom(wb);
  renderMainStageDom(wb, metrics);
  restoreOptionFocus();
}

export async function toggleArchivedVersionsFlow(wb) {
  const reqSeq = ++wb._archivedVersionsSeq;
  const epoch = wb.state.selectionEpoch;
  if (wb._archivedVersionsAbortController) {
    try {
      wb._archivedVersionsAbortController.abort();
    } catch {
      // ignore
    }
    wb._archivedVersionsAbortController = null;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  wb._archivedVersionsAbortController = controller;

  wb.state.showArchivedVersions = !wb.state.showArchivedVersions;
  if (wb.state.openMenuId === 'version') {
    renderVersionDropdownDom(wb);
  }
  try {
    const bootstrap = await wb.api.getBootstrap({
      project: wb.state.activeProjectId || undefined,
      includeClosedVersions: wb.state.showArchivedVersions,
      signal: controller ? controller.signal : undefined,
    });
    if (wb._archivedVersionsAbortController === controller) {
      wb._archivedVersionsAbortController = null;
    }
    if (reqSeq !== wb._archivedVersionsSeq || epoch !== wb.state.selectionEpoch) return;
    wb.state.bootstrap = bootstrap;
    registerStatuses(wb, bootstrap?.statuses);
    wb._renderToolbarStats();
    if (wb.state.openMenuId === 'version') {
      renderVersionDropdownDom(wb);
    }
  } catch (err) {
    if (wb._archivedVersionsAbortController === controller) {
      wb._archivedVersionsAbortController = null;
    }
    if (err?.name === 'AbortError' || reqSeq !== wb._archivedVersionsSeq || epoch !== wb.state.selectionEpoch) return;
    wb.state.loadErrorMessage = err?.message || '加载历史版本列表失败';
    renderBannerDom(wb);
  }
}
