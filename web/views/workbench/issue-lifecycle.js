import { SAFE_ATTACHMENT_SRC_RE } from './helpers.js';
import {
  renderDropdownByIdDom,
  renderBannerDom,
  renderModalRegionDom,
} from './shell-dom.js';

export function stopDetailResize(wb) {
  if (typeof wb._resizeCleanup === 'function') {
    const fn = wb._resizeCleanup;
    wb._resizeCleanup = null;
    fn();
  }
}

export function closeOpenMenu(wb, { restoreFocus = false } = {}) {
  const activeMenu = wb.state.openMenuId;
  if (!activeMenu) return;
  wb.overlayStack.remove(`menu-${activeMenu}`, { restoreFocus });
  wb.state.openMenuId = null;
  renderDropdownByIdDom(wb, activeMenu);
}

export function toggleDropdownMenu(wb, menuId, triggerEl) {
  if (!menuId) return;
  if (menuId === 'activity' && wb.state.activityItems.length === 0) return;
  if (wb.state.openMenuId === menuId) {
    wb.overlayStack.remove(`menu-${menuId}`, { restoreFocus: true });
    wb.state.openMenuId = null;
    renderDropdownByIdDom(wb, menuId);
    return;
  }
  const prevMenuId = wb.state.openMenuId;
  if (prevMenuId) {
    wb.overlayStack.remove(`menu-${prevMenuId}`, { restoreFocus: false });
    wb.state.openMenuId = null;
    renderDropdownByIdDom(wb, prevMenuId);
  }
  wb.state.openMenuId = menuId;
  renderDropdownByIdDom(wb, menuId);
  const menuEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector(`[data-menu-box="${menuId}"]`) : null;
  const stableTrigger =
    triggerEl ||
    (wb.mountEl?.querySelector ? wb.mountEl.querySelector(`[data-region="${menuId}-trigger"]`) : null);
  wb.overlayStack.push({
    id: `menu-${menuId}`,
    containerEl: menuEl,
    getContainerEl: () =>
      wb.mountEl?.querySelector ? wb.mountEl.querySelector(`[data-menu-box="${menuId}"]`) : null,
    triggerEl: stableTrigger,
    trapFocus: false,
    dismissOnViewportChange: true,
    onClose: () => {
      if (wb.state.openMenuId === menuId) {
        wb.state.openMenuId = null;
        renderDropdownByIdDom(wb, menuId);
      }
    },
  });
}

export function syncSelectedCardHighlight(wb) {
  if (!wb.mountEl || typeof wb.mountEl.querySelectorAll !== 'function') return;
  const mainEl = wb.mountEl.querySelector('[data-region="main"]') || wb.mountEl;
  const prevSelected = mainEl.querySelectorAll('[data-issue-card][data-selected="true"]');
  for (const el of prevSelected) {
    if (Number(el.getAttribute('data-issue-card')) !== wb.state.selectedIssueId) {
      el.setAttribute('data-selected', 'false');
    }
  }
  if (wb.state.selectedIssueId !== null) {
    const targetEl = mainEl.querySelector(`[data-issue-card="${wb.state.selectedIssueId}"]`);
    if (targetEl) {
      targetEl.setAttribute('data-selected', 'true');
    }
  }
}

export function clearDetailState(wb) {
  stopDetailResize(wb);
  if (wb.state.openMenuId === 'transition') {
    closeOpenMenu(wb, { restoreFocus: false });
  }
  wb._detailRequestSeq += 1;
  if (wb._detailAbortController) {
    try {
      wb._detailAbortController.abort();
    } catch {
      // ignore
    }
    wb._detailAbortController = null;
  }
  wb._detailTriggerEl = null;
  wb.state.detailIssueId = null;
  wb.state.detailLoading = false;
  wb.state.detailError = '';
  wb.state.activeDetail = null;
  wb.state.linkedMrsLoading = false;
  wb.state.linkedMrsData = null;
  wb.state.detailExpanded = false;
  wb.state.selectedIssueId = null;
  wb.state.commentPreviewHtml = '';
  syncSelectedCardHighlight(wb);
  wb._renderDetailRegion();
}

export async function openIssueDetailFlow(wb, issueId, triggerEl = null, { preserveTrigger = false } = {}) {
  const id = Number(issueId);
  if (!Number.isInteger(id) || id <= 0) return;

  if (wb.state.openMenuId === 'transition') {
    closeOpenMenu(wb, { restoreFocus: false });
  }

  const seq = ++wb._detailRequestSeq;
  if (wb._detailAbortController) {
    try {
      wb._detailAbortController.abort();
    } catch {
      // ignore
    }
    wb._detailAbortController = null;
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  wb._detailAbortController = controller;

  if (!preserveTrigger) {
    const candidate = triggerEl || wb.mountEl?.ownerDocument?.activeElement || null;
    const insideDrawer =
      candidate &&
      typeof candidate.closest === 'function' &&
      Boolean(candidate.closest('[data-role="detail-panel"]'));
    if (candidate && !insideDrawer) {
      wb._detailTriggerEl = candidate;
    } else if (!triggerEl) {
      wb._detailTriggerEl = null;
    }
  }

  const isSameIssue = wb.state.activeDetail?.id === id;
  wb.state.selectedIssueId = id;
  wb.state.detailIssueId = id;
  wb.state.detailLoading = true;
  wb.state.detailError = '';
  wb.state.commentPreviewHtml = '';
  if (!isSameIssue) {
    wb.state.activeDetail = null;
    wb.state.linkedMrsData = null;
    wb.state.activeDetailTab = 'overview';
  }
  wb.state.linkedMrsLoading = false;

  syncSelectedCardHighlight(wb);
  wb._renderDetailRegion();

  const drawerEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="detail-panel"]') : null;
  wb.overlayStack.push({
    id: 'detail-drawer',
    containerEl: drawerEl,
    getContainerEl: () => (wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="detail-panel"]') : null),
    triggerEl: wb._detailTriggerEl,
    trapFocus: false,
    onClose: () => {
      wb._clearDetailState();
    },
  });

  try {
    const { issue } = await wb.api.getIssueDetail(id, {
      sessionId: wb.sessionId || undefined,
      includeSubtree: false,
      signal: controller ? controller.signal : undefined,
    });
    if (seq !== wb._detailRequestSeq) return;
    wb.state.activeDetail = issue;
    wb.state.detailLoading = false;
    wb.state.detailError = '';
    wb._renderDetailRegion();

    if (typeof wb.api?.getIssueLinkedMrs === 'function') {
      wb.state.linkedMrsLoading = true;
      void wb.api
        .getIssueLinkedMrs(id, {
          sessionId: wb.sessionId || undefined,
          signal: controller ? controller.signal : undefined,
        })
        .then((linked) => {
          if (seq !== wb._detailRequestSeq) return;
          wb.state.linkedMrsData = linked || null;
          wb.state.linkedMrsLoading = false;
          if (wb.state.activeDetail?.id === id) {
            wb._renderLinkedMrsRegion();
          }
        })
        .catch(() => {
          if (seq !== wb._detailRequestSeq) return;
          wb.state.linkedMrsLoading = false;
        })
        .finally(() => {
          if (wb._detailAbortController === controller) {
            wb._detailAbortController = null;
          }
        });
    } else if (wb._detailAbortController === controller) {
      wb._detailAbortController = null;
    }
  } catch (err) {
    if (wb._detailAbortController === controller) {
      wb._detailAbortController = null;
    }
    if (err?.name === 'AbortError' || seq !== wb._detailRequestSeq) {
      return;
    }
    wb.state.detailLoading = false;
    wb.state.detailError = err?.message || '加载单据详情失败';
    wb.state.activeDetail = null;
    wb._renderDetailRegion();
  }
}

export function closeIssueDetailFlow(wb) {
  wb.overlayStack.remove('detail-drawer', { restoreFocus: true });
  wb._clearDetailState();
}

/**
 * Attempts status transition or update; on 422 missing required fields, opens empty-field modal
 * (`values[field.key] = ""` without prefilling fake default values).
 */
export async function submitIssueUpdateFlow(wb, issueId, patch, triggerEl = null) {
  if (wb.state.openMenuId === 'transition') {
    closeOpenMenu(wb, { restoreFocus: false });
  }
  try {
    const { issue } = await wb.api.updateIssue(issueId, {
      ...patch,
      sessionId: wb.sessionId || undefined,
      expectedUpdatedOnUtc:
        wb.state.activeDetail?.id === issueId ? wb.state.activeDetail.updatedOnUtc : undefined,
    });

    // Clear per-issue comment draft ONLY when a comment submission succeeded with HTTP 200
    if (patch.commentMd && String(patch.commentMd).trim()) {
      wb.state.draftCommentsByIssue.delete(Number(issueId));
      wb.state.commentPreviewHtml = '';
    }

    if (wb.state.activeDetail?.id === Number(issueId)) {
      wb.state.activeDetail = issue;
      wb._renderDetailRegion();
    }
    if (wb._onOwnIssueMutation) {
      wb._onOwnIssueMutation(Number(issueId), issue?.updatedOnUtc || new Date().toISOString());
    }
    const extraNotices = [];
    if (Array.isArray(issue.silentlyDroppedFieldIds) && issue.silentlyDroppedFieldIds.length > 0) {
      extraNotices.push(`以下只读或无权限字段未生效：${issue.silentlyDroppedFieldIds.map((id) => `#${id}`).join('、')}`);
    }
    if (issue.formatWarning) {
      extraNotices.push(issue.formatWarning);
    }
    wb.state.bannerMessage =
      `单据 #${issueId} 已更新为 ${issue.status.displayLabelZh}` +
      (extraNotices.length > 0 ? `（${extraNotices.join('；')}）` : '');
    await wb.reloadIssues({ forceServerQuery: Boolean(wb.state.serverSearchQuery) });
  } catch (err) {
    if (err?.status === 422 && err?.payload?.code === 'MISSING_REQUIRED_FIELDS') {
      const missingFields = err.payload.missingFields || [];
      const emptyValues = {};
      for (const f of missingFields) {
        emptyValues[f.key] = ''; // Strictly empty initial value
      }
      wb.state.activeModal = {
        type: 'missing_fields',
        issueId: Number(issueId),
        pendingPatch: patch,
        missingFields,
        values: emptyValues,
      };
      renderModalRegionDom(wb);
      const modalEl = wb.mountEl.querySelector('[data-role="active-modal"]');
      wb.overlayStack.push({
        id: 'modal-missing-fields',
        containerEl: modalEl,
        getContainerEl: () => wb.mountEl.querySelector('[data-role="active-modal"]'),
        triggerEl,
        trapFocus: true,
        onClose: () => {
          wb.state.activeModal = null;
          wb._renderModalRegion();
        },
      });
      return;
    }

    if (err?.status === 409 && err?.payload?.latestIssue) {
      if (wb.state.activeDetail?.id === Number(issueId)) {
        wb.state.activeDetail = err.payload.latestIssue;
        wb._renderDetailRegion();
      }
      wb.state.bannerMessage = err.payload.message || '单据状态发生冲突，已同步最新远端详情（本地未发草稿已保留）';
      await wb.reloadIssues({ forceServerQuery: Boolean(wb.state.serverSearchQuery) });
      return;
    }

    wb.state.bannerMessage = err?.message || '更新单据失败';
    renderBannerDom(wb);
  }
}

export function stageTimesheetEntryFlow(wb, { spentOn, issueId, subject, hours, activityId = 0, comments = '' }) {
  const localNow = new Date();
  const localFallbackYmd = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, '0')}-${String(localNow.getDate()).padStart(2, '0')}`;
  const today = wb.state.bootstrap?.activeDaySummary?.spentOn || localFallbackYmd;
  const resolvedActivityId = Number(activityId) || Number(wb.state.bootstrap?.activities?.[0]?.id) || 1;
  const clientEntryId = `ce-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  wb.state.stagedTimesheet.push({
    clientEntryId,
    spentOn: spentOn || today,
    issueId: Number(issueId),
    subject: String(subject || `#${issueId}`),
    hours: Number(hours || 1.0),
    activityId: resolvedActivityId,
    comments: String(comments || ''),
    forceCreate: false,
  });
  wb._renderToolbarStats();
  wb.openTimesheetModal();
}

export function openImagePreviewModalFlow(wb, { src, filename = '附件图片', alt = '' }, triggerEl = null) {
  const safeSrc = String(src || '');
  if (!SAFE_ATTACHMENT_SRC_RE.test(safeSrc)) return;
  wb.state.activeModal = {
    type: 'image_preview',
    src: safeSrc,
    filename: String(filename || '附件图片'),
    alt: String(alt || filename || '附件图片'),
  };
  renderModalRegionDom(wb);
  const modalEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="active-modal"]') : null;
  wb.overlayStack.push({
    id: 'modal-image-preview',
    containerEl: modalEl,
    getContainerEl: () => (wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="active-modal"]') : null),
    triggerEl,
    trapFocus: true,
    onClose: () => {
      wb.state.activeModal = null;
      wb._renderModalRegion();
    },
  });
}

export function openTimesheetModalFlow(wb, triggerEl = null) {
  const existingBatchKey =
    wb.state.activeModal?.type === 'timesheet'
      ? wb.state.activeModal.batchIdempotencyKey
      : `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  wb.state.activeModal = {
    type: 'timesheet',
    batchIdempotencyKey: existingBatchKey,
  };
  renderModalRegionDom(wb);
  const modalEl = wb.mountEl.querySelector('[data-role="active-modal"]');
  wb.overlayStack.push({
    id: 'modal-timesheet',
    containerEl: modalEl,
    getContainerEl: () => wb.mountEl.querySelector('[data-role="active-modal"]'),
    triggerEl,
    trapFocus: true,
    onClose: () => {
      wb.state.activeModal = null;
      wb._renderModalRegion();
    },
  });
}

/**
 * Submits staged timesheet entries and removes ONLY committed clientEntryIds,
 * leaving potentialDuplicates (with opt-in forceCreate) and failed entries intact in the staging queue.
 */
export async function commitStagedTimesheetFlow(wb, { allowOverQuota = false } = {}) {
  if (wb.state.stagedTimesheet.length === 0) return;
  const batchKey = wb.state.activeModal?.batchIdempotencyKey || `batch-${Date.now()}`;

  try {
    // Omit workbench view `project` so backend enforces each staged entry's own `issue.project.id`
    const res = await wb.api.commitTimesheet({
      batchIdempotencyKey: batchKey,
      allowOverQuota,
      entries: wb.state.stagedTimesheet.map((item) => ({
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

    wb.state.stagedTimesheet = wb.state.stagedTimesheet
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

    wb.state.bannerMessage = `已成功提交 ${res.committed.length} 笔工时${
      wb.state.stagedTimesheet.length > 0 ? `，剩余 ${wb.state.stagedTimesheet.length} 笔待核对` : ''
    }`;
    wb._renderModalRegion();
    wb._renderToolbarStats();
    await wb.loadBootstrapAndIssues();
  } catch (err) {
    wb.state.bannerMessage = err?.payload?.message || err?.message || '工时提交未通过预检';
    renderBannerDom(wb);
  }
}
