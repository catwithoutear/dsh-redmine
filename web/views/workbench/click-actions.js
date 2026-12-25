import {
  KANBAN_COL_PAGE_SIZE,
  LIST_PAGE_SIZE,
  SAFE_ATTACHMENT_SRC_RE,
  isSafeHttpUrl,
  createDefaultColumnLimits,
} from './helpers.js';
import {
  renderViewTabsDom,
  renderStatusDropdownDom,
  renderTrackerDropdownDom,
  renderFilterResetDom,
  renderMainStageDom,
  renderBannerDom,
  renderActivityDropdownDom,
  renderLinkedMrsRegionDom,
  syncWorkbenchToolbarAndBannerDom,
} from './shell-dom.js';
import {
  closeOpenMenu,
  toggleDropdownMenu,
  stopDetailResize,
} from './issue-lifecycle.js';
import {
  fetchReconcileDataFlow,
  fetchReportDraftFlow,
  copyReportDraftFlow,
  downloadReportDraftFlow,
} from './reconcile-modal.js';

export async function handleWorkbenchDelegatedClick(wb, event) {
  const targetEl = event.target?.closest ? event.target.closest('[data-action]') : null;
  if (!targetEl || (wb.mountEl.contains && !wb.mountEl.contains(targetEl))) return;
  const action = targetEl.getAttribute('data-action');
  if (!action) return;

  switch (action) {
    case 'edit-staged-hours':
    case 'edit-staged-comment':
    case 'toggle-force-create':
      // Handled exclusively via input/change listeners
      return;

    case 'toggle-menu':
      toggleDropdownMenu(wb, targetEl.getAttribute('data-menu'), targetEl);
      return;

    case 'pick-project': {
      const nextProjectId = Number(targetEl.getAttribute('data-project-id') || 0);
      const nextProjectKey = targetEl.getAttribute('data-project-key') || '';
      if (!Number.isInteger(nextProjectId) || nextProjectId <= 0) return;
      closeOpenMenu(wb, { restoreFocus: true });

      const curId = Number(wb.state.activeProjectId || wb.state.bootstrap?.project?.id || 0);
      if (curId === nextProjectId) return;

      // Monotonic selectionEpoch + immediate AbortController cancellation prevent cross-project race conditions
      wb.state.selectionEpoch += 1;
      wb._archivedVersionsSeq += 1;
      if (wb._searchDebounceTimer) {
        clearTimeout(wb._searchDebounceTimer);
        wb._searchDebounceTimer = null;
      }
      if (wb._bootstrapAbortController) {
        try {
          wb._bootstrapAbortController.abort();
        } catch {
          // ignore
        }
        wb._bootstrapAbortController = null;
      }
      if (wb._archivedVersionsAbortController) {
        try {
          wb._archivedVersionsAbortController.abort();
        } catch {
          // ignore
        }
        wb._archivedVersionsAbortController = null;
      }
      if (wb._listAbortController) {
        try {
          wb._listAbortController.abort();
        } catch {
          // ignore
        }
        wb._listAbortController = null;
      }
      wb.state.activeProjectId = nextProjectId;
      wb.state.activeProjectKey = nextProjectKey;
      wb.state.versionId = 'all';
      wb.state.showArchivedVersions = false;
      wb.state.trackerFilter = 0;
      wb.state.serverSearchQuery = '';
      wb.state.loadedHierarchyKey = null;
      wb.state.hierarchyRoots = [];
      wb.state.issues = [];
      wb.state.columnLimits = createDefaultColumnLimits();
      wb.state.listLimit = LIST_PAGE_SIZE;
      wb.state.bannerMessage = '';
      wb.state.loadErrorMessage = '';

      try {
        await wb.loadBootstrapAndIssues();
        if (wb.state.activeDetail) {
          wb._renderDetailRegion();
        }
      } catch (err) {
        wb.state.isLoadingIssues = false;
        wb.state.loadErrorMessage = err?.message || '切换项目失败';
        syncWorkbenchToolbarAndBannerDom(wb);
        renderMainStageDom(wb);
      }
      return;
    }

    case 'pick-version': {
      const nextVersionId = targetEl.getAttribute('data-version-id') || 'all';
      const prevVersionId = wb.state.versionId;
      wb.state.versionId = nextVersionId;
      if ((prevVersionId === 'all') !== (nextVersionId === 'all')) {
        if (wb.state.statusFilterMode === 'active' || wb.state.statusFilterMode === 'all') {
          wb.state.statusFilterMode = nextVersionId !== 'all' ? 'all' : 'active';
        }
      }
      wb.overlayStack.remove('menu-version', { restoreFocus: true });
      wb.state.openMenuId = null;
      await wb.reloadIssues({ forceServerQuery: Boolean(wb.state.serverSearchQuery) });
      return;
    }

    case 'set-status-preset': {
      const preset = targetEl.getAttribute('data-preset');
      if (preset === 'active' || preset === 'all' || preset === 'review') {
        wb.state.statusFilterMode = preset;
        wb.state.selectedStatusIds.clear();
        wb.overlayStack.remove('menu-status', { restoreFocus: true });
        wb.state.openMenuId = null;
        await wb._applyStatusFilterChange();
      }
      return;
    }

    case 'toggle-status-option': {
      const sid = Number(targetEl.getAttribute('data-status-id'));
      if (!Number.isInteger(sid) || sid <= 0) return;
      if (wb.state.statusFilterMode !== 'custom') {
        wb.state.statusFilterMode = 'custom';
        wb.state.selectedStatusIds = new Set([sid]);
      } else if (wb.state.selectedStatusIds.has(sid)) {
        wb.state.selectedStatusIds.delete(sid);
        if (wb.state.selectedStatusIds.size === 0) {
          wb.state.statusFilterMode = 'active';
        }
      } else {
        wb.state.selectedStatusIds.add(sid);
      }
      await wb._applyStatusFilterChange({ refocusStatusId: sid });
      return;
    }

    case 'toggle-archived-versions':
      await wb._handleToggleArchivedVersions();
      return;

    case 'set-scope': {
      wb.state.scope = targetEl.getAttribute('data-scope') || 'sole';
      wb.overlayStack.remove('menu-scope', { restoreFocus: true });
      wb.state.openMenuId = null;
      await wb.reloadIssues({ forceServerQuery: Boolean(wb.state.serverSearchQuery) });
      return;
    }

    case 'set-view': {
      const nextView = targetEl.getAttribute('data-view') || 'kanban';
      const prevView = wb.state.viewMode;
      if (nextView === prevView) return;
      wb.state.viewMode = nextView;

      if (nextView === 'hierarchy') {
        const expectedKey = wb._currentHierarchyKey(wb.state.searchQuery.trim());
        if (wb.state.loadedHierarchyKey === expectedKey) {
          const metrics = wb._deriveDisplayMetrics();
          renderViewTabsDom(wb);
          renderStatusDropdownDom(wb, metrics);
          wb._renderToolbarStats(metrics);
          renderTrackerDropdownDom(wb, metrics);
          renderFilterResetDom(wb);
          renderMainStageDom(wb, metrics);
        } else {
          await wb.reloadIssues();
        }
        return;
      }

      // Switching out of hierarchy: reload un-narrowed pool if server narrowed by status or search mismatch
      const needPoolRestore =
        prevView === 'hierarchy' &&
        (wb.state.serverStatusFilterKey !== '' ||
          wb.state.serverSearchQuery !== wb.state.searchQuery.trim());
      if (needPoolRestore) {
        await wb.reloadIssues({ forceServerQuery: Boolean(wb.state.searchQuery.trim()) });
        return;
      }
      const metrics = wb._deriveDisplayMetrics();
      renderViewTabsDom(wb);
      renderStatusDropdownDom(wb, metrics);
      wb._renderToolbarStats(metrics);
      renderTrackerDropdownDom(wb, metrics);
      renderFilterResetDom(wb);
      renderMainStageDom(wb, metrics);
      return;
    }

    case 'set-tracker': {
      wb.state.trackerFilter = Number(targetEl.getAttribute('data-tracker') || 0);
      wb.overlayStack.remove('menu-tracker', { restoreFocus: true });
      wb.state.openMenuId = null;
      wb.state.columnLimits = createDefaultColumnLimits();
      wb.state.listLimit = LIST_PAGE_SIZE;
      const metrics = wb._deriveDisplayMetrics();
      renderTrackerDropdownDom(wb, metrics);
      renderFilterResetDom(wb);
      renderMainStageDom(wb, metrics);
      return;
    }

    case 'reset-filters': {
      closeOpenMenu(wb, { restoreFocus: false });
      if (wb._searchDebounceTimer) {
        clearTimeout(wb._searchDebounceTimer);
        wb._searchDebounceTimer = null;
      }
      const prevVersionId = wb.state.versionId;
      const prevScope = wb.state.scope;
      const prevServerSearch = wb.state.serverSearchQuery;
      const prevServerStatusKey = wb.state.serverStatusFilterKey;

      wb.state.versionId = 'all';
      wb.state.scope = 'sole';
      wb.state.statusFilterMode = 'active';
      wb.state.selectedStatusIds.clear();
      wb.state.includeClosed = false;
      wb.state.trackerFilter = 0;
      wb.state.searchQuery = '';
      wb.state.columnLimits = createDefaultColumnLimits();
      wb.state.listLimit = LIST_PAGE_SIZE;

      const searchInput = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="search-input"]') : null;
      if (searchInput) {
        searchInput.value = '';
      }

      const needServerReload =
        prevVersionId !== 'all' ||
        prevScope !== 'sole' ||
        prevServerSearch !== '' ||
        prevServerStatusKey !== '' ||
        (wb.state.viewMode === 'hierarchy' &&
          (wb.state.loadedIncludeClosed !== false ||
            wb.state.loadedHierarchyKey !== wb._currentHierarchyKey('')));

      if (needServerReload) {
        await wb.reloadIssues({ forceServerQuery: false });
      } else {
        const metrics = wb._deriveDisplayMetrics();
        syncWorkbenchToolbarAndBannerDom(wb, metrics);
        renderMainStageDom(wb, metrics);
      }
      return;
    }

    case 'load-more-column': {
      const colKey = targetEl.getAttribute('data-column-key');
      if (colKey) {
        wb.state.columnLimits[colKey] =
          (wb.state.columnLimits[colKey] || KANBAN_COL_PAGE_SIZE) + KANBAN_COL_PAGE_SIZE;
        renderMainStageDom(wb);
      }
      return;
    }

    case 'load-more-list':
      wb.state.listLimit = (wb.state.listLimit || LIST_PAGE_SIZE) + LIST_PAGE_SIZE;
      renderMainStageDom(wb);
      return;

    case 'retry-bootstrap':
      wb.loadBootstrapAndIssues().catch((err) => {
        wb.state.loadErrorMessage = err?.message || '连接检测失败';
        renderBannerDom(wb);
      });
      return;

    case 'open-redmine-settings':
      if (wb.onOpenSettings) {
        const focus = targetEl.getAttribute('data-settings-focus') || 'general';
        wb.onOpenSettings({ focus });
      }
      return;

    case 'pick-initial-project': {
      const pid = Number(targetEl.getAttribute('data-project-id') || 0);
      const pkey = targetEl.getAttribute('data-project-key') || '';
      if (!Number.isInteger(pid) || pid <= 0) return;
      if (wb.onSelectProject) {
        try {
          await wb.onSelectProject({ id: pid, identifier: pkey });
          wb.state.bannerMessage = `已选择默认项目 ${pkey || `#${pid}`}`;
          await wb.loadBootstrapAndIssues();
        } catch (err) {
          wb.state.loadErrorMessage = err?.message || '保存默认项目失败';
          renderBannerDom(wb);
        }
      } else if (wb.onOpenSettings) {
        wb.onOpenSettings();
      } else {
        wb.state.bannerMessage = `请在 Redmine 设置页将默认项目设置为 #${pid}${pkey ? ` (${pkey})` : ''}`;
        renderBannerDom(wb);
      }
      return;
    }

    case 'ack-profile-drift': {
      const fp = targetEl.getAttribute('data-drift-fp') || '';
      if (!fp || typeof wb.api?.acknowledgeProfileDrift !== 'function') return;
      try {
        await wb.api.acknowledgeProfileDrift(fp);
        wb.state.bannerMessage = '已确认本会话继续使用当前自定义 Profile';
        await wb.loadBootstrapAndIssues();
      } catch (err) {
        wb.state.loadErrorMessage = err?.message || '确认 Profile 漂移失败';
        renderBannerDom(wb);
      }
      return;
    }

    case 'dismiss-onboarding-banner':
      wb.state.onboardingDismissed = true;
      renderBannerDom(wb);
      return;

    case 'toggle-detail-expand': {
      stopDetailResize(wb);
      if (wb.state.openMenuId === 'transition') {
        closeOpenMenu(wb, { restoreFocus: false });
      }
      wb.state.detailExpanded = !wb.state.detailExpanded;
      const panelEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="detail-panel"]') : null;
      if (panelEl) {
        const expandedStr = String(wb.state.detailExpanded);
        panelEl.setAttribute('data-expanded', expandedStr);
        const expandBtn =
          (panelEl.querySelector ? panelEl.querySelector('[data-action="toggle-detail-expand"]') : null) || targetEl;
        if (expandBtn) {
          expandBtn.setAttribute('aria-pressed', expandedStr);
          expandBtn.textContent = wb.state.detailExpanded ? '还原' : '展开';
        }
        const existingResizer = panelEl.querySelector ? panelEl.querySelector('[data-role="detail-resizer"]') : null;
        if (wb.state.detailExpanded) {
          if (existingResizer && typeof existingResizer.remove === 'function') {
            existingResizer.remove();
          }
        } else if (!existingResizer) {
          const doc = wb.mountEl?.ownerDocument || globalThis.document;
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
        wb._renderDetailRegion();
        const nextBtn = wb.mountEl?.querySelector
          ? wb.mountEl.querySelector('[data-action="toggle-detail-expand"]')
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
      wb.openImagePreviewModal({ src: imgSrc, filename, alt }, targetEl);
      return;
    }

    case 'open-detail': {
      if (event.target?.closest && event.target.closest('a, input, textarea')) {
        return;
      }
      const isButtonClick = Boolean(event.target?.closest && event.target.closest('button'));
      if (!isButtonClick) {
        const win = wb.mountEl?.ownerDocument?.defaultView || globalThis.window;
        const selectedText = win?.getSelection?.()?.toString?.().trim();
        if (selectedText) return;
      }
      const id = Number(targetEl.getAttribute('data-issue-id'));
      const focusTrigger =
        typeof targetEl.matches === 'function' && targetEl.matches('button')
          ? targetEl
          : targetEl.querySelector?.('.rm-card-title-btn') || targetEl;
      await wb.openIssueDetail(id, focusTrigger);
      return;
    }

    case 'retry-detail': {
      const id = Number(targetEl.getAttribute('data-issue-id') || wb.state.detailIssueId);
      await wb.openIssueDetail(id, null, { preserveTrigger: true });
      return;
    }

    case 'close-detail':
      wb.closeIssueDetail();
      return;

    case 'switch-detail-tab':
      wb.state.activeDetailTab = targetEl.getAttribute('data-tab') || 'overview';
      wb._renderDetailRegion();
      return;

    case 'transition-status': {
      const issueId = Number(targetEl.getAttribute('data-issue-id'));
      const statusId = Number(targetEl.getAttribute('data-status-id'));
      const triggerBtn =
        (wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-region="transition-trigger"]') : null) ||
        targetEl;
      if (wb.state.openMenuId === 'transition') {
        closeOpenMenu(wb, { restoreFocus: false });
      }
      await wb.submitIssueUpdate(issueId, { statusId }, triggerBtn);
      return;
    }

    case 'preview-comment': {
      const id = Number(targetEl.getAttribute('data-issue-id'));
      const md = wb.state.draftCommentsByIssue.get(id) || '';
      if (!md.trim()) return;
      const res = await wb.api.previewMarkdown(md, { appendAiNote: false });
      wb.state.commentPreviewHtml = res.renderedHtml;
      if (res.formatWarning) {
        wb.state.bannerMessage = res.formatWarning;
        renderBannerDom(wb);
      }
      wb._renderDetailRegion();
      return;
    }

    case 'submit-comment': {
      const id = Number(targetEl.getAttribute('data-issue-id'));
      const md = wb.state.draftCommentsByIssue.get(id) || '';
      if (!md.trim()) return;
      await wb.submitIssueUpdate(id, { commentMd: md, appendAiNote: false }, targetEl);
      return;
    }

    case 'save-triage-note': {
      const id = Number(targetEl.getAttribute('data-issue-id'));
      const ta = wb.mountEl.querySelector('[data-role="triage-note-input"]');
      const contentMd = ta ? ta.value : '';
      const { triageNote } = await wb.api.saveTriageNote(id, {
        sessionId: wb.sessionId || undefined,
        readiness: wb.state.activeDetail?.triageNote?.readiness || 'diagnose-first',
        changeProposal: wb.state.activeDetail?.triageNote?.changeProposal || 'unknown',
        contentMd,
      });
      if (wb.state.activeDetail?.id === id) {
        wb.state.activeDetail.triageNote = triageNote;
      }
      wb.state.bannerMessage = `单据 #${id} 排查笔记已保存`;
      renderBannerDom(wb);
      wb._renderDetailRegion();
      return;
    }

    case 'toggle-tree-node': {
      const id = Number(targetEl.getAttribute('data-issue-id'));
      if (wb.state.collapsedNodeIds.has(id)) wb.state.collapsedNodeIds.delete(id);
      else wb.state.collapsedNodeIds.add(id);
      renderMainStageDom(wb);
      return;
    }

    case 'apply-field-suggestion': {
      const k = targetEl.getAttribute('data-missing-key');
      const sug = targetEl.getAttribute('data-suggestion') || '';
      if (wb.state.activeModal?.values && k) {
        wb.state.activeModal.values[k] = sug;
        wb._renderModalRegion();
      }
      return;
    }

    case 'confirm-missing-fields': {
      const m = wb.state.activeModal;
      if (!m || m.type !== 'missing_fields') return;
      const customFields = { ...(m.pendingPatch?.customFields || {}), ...m.values };
      wb.overlayStack.remove('modal-missing-fields', { restoreFocus: false });
      wb.state.activeModal = null;
      wb._renderModalRegion();
      await wb.submitIssueUpdate(m.issueId, { ...m.pendingPatch, customFields });
      return;
    }

    case 'open-timesheet-modal':
      wb.openTimesheetModal(targetEl);
      return;

    case 'open-reconcile-modal':
      wb.openReconcileModal(targetEl);
      return;

    case 'reconcile-preset': {
      const m = wb.state.activeModal;
      if (!m || m.type !== 'reconcile') return;
      const nextPreset = targetEl.getAttribute('data-preset') || 'this_week';
      m.preset = nextPreset;
      if (nextPreset === 'custom') {
        m.hasUnappliedEdits = true;
        m.reportDraft = null;
        m.draftNotice = '';
        wb._renderModalRegion();
        return;
      }
      await fetchReconcileDataFlow(wb);
      return;
    }

    case 'reconcile-week-start': {
      const m = wb.state.activeModal;
      if (!m || m.type !== 'reconcile') return;
      const ws = Number(targetEl.getAttribute('data-week-start'));
      if (!Number.isInteger(ws) || ws < 0 || ws > 6) return;
      m.weekStartDay = ws;
      await fetchReconcileDataFlow(wb);
      return;
    }

    case 'reconcile-apply-query': {
      await fetchReconcileDataFlow(wb);
      return;
    }

    case 'reconcile-tab': {
      const m = wb.state.activeModal;
      if (!m || m.type !== 'reconcile') return;
      const nextTab = targetEl.getAttribute('data-tab') || 'days';
      m.tab = nextTab;
      wb._renderModalRegion();
      if (nextTab === 'draft' && !m.reportDraft && !m.loading && !m.error) {
        await fetchReportDraftFlow(wb, m.format || 'markdown');
      }
      return;
    }

    case 'reconcile-format': {
      const m = wb.state.activeModal;
      if (!m || m.type !== 'reconcile') return;
      const fmt = targetEl.getAttribute('data-format') || 'markdown';
      await fetchReportDraftFlow(wb, fmt);
      return;
    }

    case 'copy-report-draft':
      await copyReportDraftFlow(wb);
      return;

    case 'download-report-draft':
      downloadReportDraftFlow(wb);
      return;

    case 'stage-issue-hour': {
      const d = wb.state.activeDetail;
      if (!d) return;
      const defaultActId =
        d.projectActivities?.[0]?.id || wb.state.bootstrap?.activities?.[0]?.id || 1;
      wb.stageTimesheetEntry({
        issueId: d.id,
        subject: d.subject,
        hours: 2.0,
        activityId: defaultActId,
      });
      return;
    }

    case 'add-preset-entry': {
      const fallbackActId = wb.state.bootstrap?.activities?.[0]?.id || 1;
      wb.stageTimesheetEntry({
        issueId: Number(targetEl.getAttribute('data-issue-id')),
        subject: targetEl.getAttribute('data-title') || '',
        hours: Number(targetEl.getAttribute('data-hours') || 1.0),
        activityId: Number(targetEl.getAttribute('data-activity-id') || fallbackActId),
      });
      return;
    }

    case 'remove-staged-entry': {
      const idx = Number(targetEl.getAttribute('data-index'));
      wb.state.stagedTimesheet.splice(idx, 1);
      wb._renderToolbarStats();
      wb._renderModalRegion();
      return;
    }

    case 'commit-staged-timesheet':
      await wb.commitStagedTimesheet();
      return;

    case 'open-activity-issue': {
      const id = Number(targetEl.getAttribute('data-issue-id'));
      closeOpenMenu(wb, { restoreFocus: false });
      if (Number.isInteger(id) && id > 0) {
        wb.state.activityItems = wb.state.activityItems.filter((x) => Number(x.id) !== id);
        if (wb._onMarkActivityIssueRead) wb._onMarkActivityIssueRead(id);
        renderActivityDropdownDom(wb);
        await wb.openIssueDetail(id, null);
      }
      return;
    }

    case 'mark-activity-read': {
      closeOpenMenu(wb, { restoreFocus: false });
      wb.state.activityItems = [];
      if (wb._onMarkActivityRead) wb._onMarkActivityRead();
      renderActivityDropdownDom(wb);
      return;
    }

    case 'open-forge-mr':
    case 'open-forge-mr-split': {
      const mrUrl = targetEl.getAttribute('data-mr-url') || '';
      if (!isSafeHttpUrl(mrUrl)) return;
      const preferNewPane = action === 'open-forge-mr-split';
      const canOpenInForge = targetEl.getAttribute('data-can-open-in-forge') !== '0';
      if (wb.onOpenForgeMr) {
        wb.onOpenForgeMr(mrUrl, { preferNewPane, sessionId: wb.sessionId, canOpenInForge });
      } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(mrUrl, '_blank', 'noopener,noreferrer');
      }
      return;
    }

    case 'track-forge-mr': {
      const mrUrl = targetEl.getAttribute('data-mr-url') || '';
      if (!isSafeHttpUrl(mrUrl) || !wb.sessionId || typeof wb.api?.trackSessionMr !== 'function') return;
      try {
        await wb.api.trackSessionMr(wb.sessionId, mrUrl);
        if (Array.isArray(wb.state.linkedMrsData?.items)) {
          wb.state.linkedMrsData = {
            ...wb.state.linkedMrsData,
            items: wb.state.linkedMrsData.items.map((item) =>
              item.url === mrUrl ? { ...item, trackedInSession: true } : item
            ),
          };
        }
        wb.state.bannerMessage = '已将该 GitLab MR 关联到当前 DSH 会话';
        renderBannerDom(wb);
        renderLinkedMrsRegionDom(wb);
      } catch (err) {
        wb.state.bannerMessage = err?.message || '关联 MR 到会话失败';
        renderBannerDom(wb);
      }
      return;
    }

    case 'close-modal':
      if (targetEl.classList?.contains('rm-modal-backdrop') && event.target !== targetEl) {
        return;
      }
      wb.overlayStack.popTop();
      return;

    default:
      return;
  }
}
