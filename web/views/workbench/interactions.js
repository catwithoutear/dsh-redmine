import { isImeComposing } from '../../core/overlay-stack.js';
import {
  LIST_PAGE_SIZE,
  SEARCH_DEBOUNCE_MS,
  DETAIL_DEFAULT_WIDTH,
  DETAIL_RESIZE_STEP,
  createDefaultColumnLimits,
} from './helpers.js';
import {
  renderFilterResetDom,
  renderStatusDropdownDom,
  renderTrackerDropdownDom,
  renderMainStageDom,
  applyWorkbenchDetailWidthDom,
} from './shell-dom.js';
import {
  closeOpenMenu,
  stopDetailResize,
  syncSelectedCardHighlight,
} from './issue-lifecycle.js';

export function handleWorkbenchShortcuts(wb, event) {
  if (isImeComposing(event)) return;
  const tag = String(event.target?.tagName || '').toLowerCase();
  const isInputFocused = tag === 'input' || tag === 'textarea' || event.target?.isContentEditable;
  if (isInputFocused) return;

  if (event.key === '/') {
    const searchInput = wb.mountEl?.querySelector('[data-role="search-input"]');
    if (searchInput) {
      event.preventDefault();
      searchInput.focus();
    }
    return;
  }

  if (event.key === 'j' || event.key === 'k') {
    const mainEl = wb.mountEl?.querySelector('[data-region="main"]');
    const renderedEls =
      mainEl && typeof mainEl.querySelectorAll === 'function'
        ? [...mainEl.querySelectorAll('[data-issue-card]')]
        : [];
    if (renderedEls.length === 0) return;

    const renderedIds = renderedEls.map((el) => Number(el.getAttribute('data-issue-card')));
    const curIdx = renderedIds.indexOf(wb.state.selectedIssueId);
    const nextIdx =
      event.key === 'j'
        ? Math.min(renderedEls.length - 1, curIdx + 1)
        : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
    const targetEl = renderedEls[nextIdx];
    const targetId = renderedIds[nextIdx];
    if (targetEl && Number.isFinite(targetId)) {
      wb.state.selectedIssueId = targetId;
      syncSelectedCardHighlight(wb);
      if (typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({ block: 'nearest' });
      }
    }
  }
}

export function handleWorkbenchDocumentClick(wb, event) {
  const activeMenu = wb.state.openMenuId;
  if (!activeMenu) return;
  const activeBox = wb.mountEl?.querySelector
    ? wb.mountEl.querySelector(`[data-dropdown="${activeMenu}"]`)
    : null;
  if (!activeBox) {
    closeOpenMenu(wb, { restoreFocus: false });
    return;
  }
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  const clickedInside = path
    ? path.includes(activeBox)
    : Boolean(event.target && typeof activeBox.contains === 'function' && activeBox.contains(event.target));
  if (clickedInside) return;

  closeOpenMenu(wb, { restoreFocus: false });
}

export function applyWorkbenchDebouncedSearch(wb) {
  const trimmed = String(wb.state.searchQuery || '').trim();
  if (wb.state.viewMode === 'hierarchy') {
    renderFilterResetDom(wb);
    if (trimmed === '' && wb.state.serverSearchQuery !== '') {
      void wb.reloadIssues();
    }
    return;
  }

  // In kanban/list: if a prior Enter server search narrowed `this.state.issues`, restore or refresh from cached server pool
  if (wb.state.serverSearchQuery) {
    if (trimmed === '') {
      void wb.reloadIssues({ forceServerQuery: false });
    } else if (trimmed !== wb.state.serverSearchQuery) {
      void wb.reloadIssues({ forceServerQuery: true });
    }
    return;
  }

  // Normal fast path: zero-network instant local filter without touching search-input
  wb.state.columnLimits = createDefaultColumnLimits();
  wb.state.listLimit = LIST_PAGE_SIZE;
  const metrics = wb._deriveDisplayMetrics();
  renderStatusDropdownDom(wb, metrics);
  wb._renderToolbarStats(metrics);
  renderTrackerDropdownDom(wb, metrics);
  renderFilterResetDom(wb);
  renderMainStageDom(wb, metrics);
}

export function handleWorkbenchDelegatedInput(wb, event) {
  const el = event.target;
  if (!el || typeof el.getAttribute !== 'function') return;

  const role = el.getAttribute('data-role');
  if (role === 'search-input') {
    wb.state.searchQuery = el.value;
    renderFilterResetDom(wb);
    if (wb._searchDebounceTimer) {
      clearTimeout(wb._searchDebounceTimer);
      wb._searchDebounceTimer = null;
    }
    wb._searchDebounceTimer = setTimeout(() => {
      wb._searchDebounceTimer = null;
      applyWorkbenchDebouncedSearch(wb);
    }, SEARCH_DEBOUNCE_MS);
    return;
  }

  if (role === 'comment-draft-input') {
    const id = Number(el.getAttribute('data-issue-id'));
    wb.state.draftCommentsByIssue.set(id, el.value);
    return;
  }

  if (wb.state.activeModal?.type === 'reconcile') {
    if (role === 'reconcile-from-input') {
      wb.state.activeModal.from = el.value;
      wb.state.activeModal.hasUnappliedEdits = true;
      wb.state.activeModal.reportDraft = null;
      return;
    }
    if (role === 'reconcile-to-input') {
      wb.state.activeModal.to = el.value;
      wb.state.activeModal.hasUnappliedEdits = true;
      wb.state.activeModal.reportDraft = null;
      return;
    }
    if (role === 'reconcile-baseline-input') {
      wb.state.activeModal.dailyBaselineHours = el.value;
      wb.state.activeModal.hasUnappliedEdits = true;
      wb.state.activeModal.reportDraft = null;
      return;
    }
  }

  const missingKey = el.getAttribute('data-missing-key');
  if (missingKey && String(el.tagName || '').toLowerCase() === 'input') {
    if (wb.state.activeModal?.values) {
      wb.state.activeModal.values[missingKey] = el.value;
    }
    return;
  }

  const action = el.getAttribute('data-action');
  if (action === 'edit-staged-comment') {
    const idx = Number(el.getAttribute('data-index'));
    if (wb.state.stagedTimesheet[idx]) {
      wb.state.stagedTimesheet[idx].comments = el.value;
    }
  }
}

export function handleWorkbenchDelegatedPointerDown(wb, event) {
  if (event.button !== 0 || wb.state.detailExpanded) return;
  const resizerEl = event.target?.closest ? event.target.closest('[data-role="detail-resizer"]') : null;
  if (!resizerEl || (wb.mountEl.contains && !wb.mountEl.contains(resizerEl))) return;
  const panelEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="detail-panel"]') : null;
  if (!panelEl) return;

  event.preventDefault();
  stopDetailResize(wb);
  if (wb.state.openMenuId === 'transition') {
    closeOpenMenu(wb, { restoreFocus: false });
  }

  const win = wb.mountEl?.ownerDocument?.defaultView || globalThis.window;
  if (!win || typeof win.addEventListener !== 'function') return;

  const startX = Number(event.clientX || 0);
  const startWidth =
    (typeof panelEl.getBoundingClientRect === 'function' ? panelEl.getBoundingClientRect().width : 0) ||
    wb._clampedDetailWidth(wb.state.detailWidthPx);

  panelEl.setAttribute('data-resizing', 'true');
  let latestWidth = startWidth;

  const onMove = (moveEvent) => {
    const deltaX = startX - Number(moveEvent.clientX || 0);
    latestWidth = applyWorkbenchDetailWidthDom(wb, startWidth + deltaX, { persist: false });
  };

  const finish = () => {
    stopDetailResize(wb);
    applyWorkbenchDetailWidthDom(wb, latestWidth, { persist: true });
  };

  win.addEventListener('pointermove', onMove);
  win.addEventListener('pointerup', finish);
  win.addEventListener('pointercancel', finish);
  win.addEventListener('blur', finish);

  wb._resizeCleanup = () => {
    win.removeEventListener('pointermove', onMove);
    win.removeEventListener('pointerup', finish);
    win.removeEventListener('pointercancel', finish);
    win.removeEventListener('blur', finish);
    if (typeof panelEl.removeAttribute === 'function') {
      panelEl.removeAttribute('data-resizing');
    }
  };
}

export function handleWorkbenchDelegatedChange(wb, event) {
  const el = event.target;
  if (!el || typeof el.getAttribute !== 'function') return;
  const role = el.getAttribute('data-role');
  if (wb.state.activeModal?.type === 'reconcile') {
    if (role === 'reconcile-from-input') {
      wb.state.activeModal.from = el.value;
      wb.state.activeModal.hasUnappliedEdits = true;
      wb.state.activeModal.reportDraft = null;
      return;
    }
    if (role === 'reconcile-to-input') {
      wb.state.activeModal.to = el.value;
      wb.state.activeModal.hasUnappliedEdits = true;
      wb.state.activeModal.reportDraft = null;
      return;
    }
    if (role === 'reconcile-baseline-input') {
      wb.state.activeModal.dailyBaselineHours = el.value;
      wb.state.activeModal.hasUnappliedEdits = true;
      wb.state.activeModal.reportDraft = null;
      return;
    }
  }
  const action = el.getAttribute('data-action');
  if (action === 'edit-staged-hours') {
    const idx = Number(el.getAttribute('data-index'));
    if (wb.state.stagedTimesheet[idx]) {
      wb.state.stagedTimesheet[idx].hours = Number(el.value) || 0.5;
    }
    return;
  }
  if (action === 'toggle-force-create') {
    const idx = Number(el.getAttribute('data-index'));
    if (wb.state.stagedTimesheet[idx]) {
      wb.state.stagedTimesheet[idx].forceCreate = Boolean(el.checked);
    }
  }
}

export function handleWorkbenchDelegatedKeyDown(wb, event) {
  if (isImeComposing(event)) return;
  const target = event.target;
  if (!target || typeof target.getAttribute !== 'function') return;

  if (target.getAttribute('data-role') === 'detail-resizer' && !wb.state.detailExpanded) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home') {
      event.preventDefault();
      if (wb.state.openMenuId === 'transition') {
        closeOpenMenu(wb, { restoreFocus: false });
      }
      const currentWidth = wb._clampedDetailWidth(wb.state.detailWidthPx);
      if (event.key === 'ArrowLeft') {
        applyWorkbenchDetailWidthDom(wb, currentWidth + DETAIL_RESIZE_STEP, { persist: true });
      } else if (event.key === 'ArrowRight') {
        applyWorkbenchDetailWidthDom(wb, currentWidth - DETAIL_RESIZE_STEP, { persist: true });
      } else {
        applyWorkbenchDetailWidthDom(wb, DETAIL_DEFAULT_WIDTH, { persist: true });
      }
    }
    return;
  }

  if (target.getAttribute('data-role') === 'search-input' && event.key === 'Enter') {
    if (wb._searchDebounceTimer) {
      clearTimeout(wb._searchDebounceTimer);
      wb._searchDebounceTimer = null;
    }
    wb.state.searchQuery = target.value;
    const trimmed = String(wb.state.searchQuery || '').trim();
    if (wb.state.viewMode === 'hierarchy') {
      void wb.reloadIssues();
    } else if (trimmed) {
      void wb.reloadIssues({ forceServerQuery: true });
    } else if (wb.state.serverSearchQuery) {
      void wb.reloadIssues({ forceServerQuery: false });
    } else {
      applyWorkbenchDebouncedSearch(wb);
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
    if (event.key === 'ArrowLeft' && !wb.state.collapsedNodeIds.has(id)) {
      event.preventDefault();
      wb.state.collapsedNodeIds.add(id);
      renderMainStageDom(wb);
    } else if (event.key === 'ArrowRight' && wb.state.collapsedNodeIds.has(id)) {
      event.preventDefault();
      wb.state.collapsedNodeIds.delete(id);
      renderMainStageDom(wb);
    } else if (event.key === 'Enter') {
      if (target.closest && target.closest('button')) return;
      event.preventDefault();
      const focusBtn = rowEl.querySelector?.('.rm-card-title-btn') || rowEl;
      void wb.openIssueDetail(id, focusBtn);
    }
  }
}
