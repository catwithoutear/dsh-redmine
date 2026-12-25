import { escapeHtml } from './helpers.js';
import {
  getSelectedProjectLabel,
  getSelectedVersionLabel,
  getSelectedStatusLabel,
  getSelectedScopeLabel,
  getSelectedTrackerLabel,
  renderProjectListboxMarkup,
  renderScopeListboxMarkup,
  renderActivityListboxMarkup,
  renderTrackerListboxMarkup,
  renderVersionListboxMarkup,
  renderStatusListboxMarkup,
} from './filter-menus.js';
import {
  renderUnconfiguredStageMarkup,
  renderProjectPickerStageMarkup,
  renderEmptyScopeStageMarkup,
} from './board-views.js';
import {
  renderLinkedMrsMarkup,
  saveDetailWidth,
} from './detail-drawer.js';

export function ensureWorkbenchShell(wb) {
  if (!wb.mountEl) return false;
  wb._ensureDelegatedListeners();
  if (typeof wb.mountEl.querySelector === 'function' && wb.mountEl.querySelector('[data-region="main"]')) {
    return true;
  }

  const overrideAttr = wb.state.themeOverride ? ' data-theme-override="true"' : '';
  wb.mountEl.innerHTML = `
      <div class="rm-root" data-theme="${escapeHtml(wb.state.theme)}"${overrideAttr}>
        <div class="rm-toolbar" role="navigation" aria-label="Redmine 工作台顶栏">
          <div class="rm-toolbar-row">
            <div class="rm-group">
              <strong>Redmine 任务工作台</strong>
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
            <div class="rm-dropdown" data-dropdown="project" hidden>
              <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="project" data-region="project-trigger" aria-haspopup="listbox" aria-expanded="false"></button>
              <div data-region="project-listbox-host"></div>
            </div>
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

  return Boolean(typeof wb.mountEl.querySelector === 'function' && wb.mountEl.querySelector('[data-region="main"]'));
}

export function renderProjectDropdownDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const projects = Array.isArray(wb.state.bootstrap?.availableProjects) ? wb.state.bootstrap.availableProjects : [];
  const wrap = wb.mountEl.querySelector('[data-dropdown="project"]');
  const showSwitcher = wb.state.bootstrap?.projectConfigured !== false && projects.length > 1;
  if (wrap) {
    wrap.hidden = !showSwitcher;
  }
  const trigger = wb.mountEl.querySelector('[data-region="project-trigger"]');
  if (trigger) {
    trigger.textContent = `项目：${getSelectedProjectLabel(wb.state)}`;
    trigger.setAttribute('aria-expanded', String(showSwitcher && wb.state.openMenuId === 'project'));
    if (wb.state.activeProjectId !== null) {
      trigger.classList?.add('rm-btn-active');
    } else {
      trigger.classList?.remove('rm-btn-active');
    }
  }
  const host = wb.mountEl.querySelector('[data-region="project-listbox-host"]');
  if (host) {
    host.innerHTML = showSwitcher ? renderProjectListboxMarkup(wb.state) : '';
  }
}

export function renderVersionDropdownDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const trigger = wb.mountEl.querySelector('[data-region="version-trigger"]');
  if (trigger) {
    trigger.textContent = `版本：${getSelectedVersionLabel(wb.state)}`;
    trigger.setAttribute('aria-expanded', String(wb.state.openMenuId === 'version'));
    if (wb.state.versionId !== 'all') {
      trigger.classList?.add('rm-btn-active');
    } else {
      trigger.classList?.remove('rm-btn-active');
    }
  }
  const host = wb.mountEl.querySelector('[data-region="version-listbox-host"]');
  if (host) {
    host.innerHTML = renderVersionListboxMarkup(wb.state);
  }
}

export function renderStatusDropdownDom(wb, metrics = null) {
  if (!ensureWorkbenchShell(wb)) return;
  const trigger = wb.mountEl.querySelector('[data-region="status-trigger"]');
  if (trigger) {
    trigger.textContent = `状态：${getSelectedStatusLabel(wb.state, wb._discoveredStatusesById)}`;
    trigger.setAttribute('aria-expanded', String(wb.state.openMenuId === 'status'));
    const isCustomActive = wb.state.statusFilterMode !== 'active';
    if (isCustomActive) {
      trigger.classList?.add('rm-btn-active');
    } else {
      trigger.classList?.remove('rm-btn-active');
    }
  }
  const host = wb.mountEl.querySelector('[data-region="status-listbox-host"]');
  if (host) {
    const derived = metrics || wb._deriveDisplayMetrics();
    const statuses = wb._getAvailableStatuses();
    host.innerHTML = renderStatusListboxMarkup(wb.state, derived, statuses);
  }
}

export function renderScopeDropdownDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const trigger = wb.mountEl.querySelector('[data-region="scope-trigger"]');
  if (trigger) {
    trigger.textContent = `范围：${getSelectedScopeLabel(wb.state)}`;
    trigger.setAttribute('aria-expanded', String(wb.state.openMenuId === 'scope'));
    if (wb.state.scope !== 'sole') {
      trigger.classList?.add('rm-btn-active');
    } else {
      trigger.classList?.remove('rm-btn-active');
    }
  }
  const host = wb.mountEl.querySelector('[data-region="scope-listbox-host"]');
  if (host) {
    host.innerHTML = renderScopeListboxMarkup(wb.state);
  }
}

export function renderTrackerDropdownDom(wb, metrics = null) {
  if (!ensureWorkbenchShell(wb)) return;
  const derived = metrics || wb._deriveDisplayMetrics();
  const trigger = wb.mountEl.querySelector('[data-region="tracker-trigger"]');
  if (trigger) {
    trigger.textContent = `类型：${getSelectedTrackerLabel(wb.state, derived)}`;
    trigger.setAttribute('aria-expanded', String(wb.state.openMenuId === 'tracker'));
    if (wb.state.trackerFilter !== 0) {
      trigger.classList?.add('rm-btn-active');
    } else {
      trigger.classList?.remove('rm-btn-active');
    }
  }
  const host = wb.mountEl.querySelector('[data-region="tracker-listbox-host"]');
  if (host) {
    host.innerHTML = renderTrackerListboxMarkup(wb.state, derived);
  }
}

export function renderFilterResetDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const host = wb.mountEl.querySelector('[data-region="filter-reset-host"]');
  if (!host) return;
  host.innerHTML = wb._hasActiveFilters()
    ? '<button type="button" class="rm-btn" data-action="reset-filters">重置筛选</button>'
    : '';
}

export function renderActivityDropdownDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const unreadCount = wb.state.activityItems.length;
  const wrap = wb.mountEl.querySelector('[data-dropdown="activity"]');
  if (wrap) {
    wrap.hidden = unreadCount === 0;
  }
  const trigger = wb.mountEl.querySelector('[data-region="activity-trigger"]');
  if (trigger) {
    trigger.textContent = unreadCount > 0 ? `新动态 (${unreadCount > 99 ? '99+' : unreadCount})` : '';
    trigger.setAttribute('aria-expanded', String(unreadCount > 0 && wb.state.openMenuId === 'activity'));
  }
  const host = wb.mountEl.querySelector('[data-region="activity-listbox-host"]');
  if (host) {
    host.innerHTML = renderActivityListboxMarkup(wb.state);
  }
}

export function renderTransitionDropdownDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const trigger = wb.mountEl.querySelector('[data-region="transition-trigger"]');
  if (trigger) {
    trigger.setAttribute('aria-expanded', String(wb.state.openMenuId === 'transition'));
  }
  const host = wb.mountEl.querySelector('[data-region="transition-listbox-host"]');
  if (host) {
    host.innerHTML = wb._renderTransitionListboxMarkup();
  }
}

export function renderDropdownByIdDom(wb, menuId, metrics = null) {
  if (menuId === 'project') {
    renderProjectDropdownDom(wb);
  } else if (menuId === 'version') {
    renderVersionDropdownDom(wb);
  } else if (menuId === 'scope') {
    renderScopeDropdownDom(wb);
  } else if (menuId === 'status') {
    renderStatusDropdownDom(wb, metrics);
  } else if (menuId === 'tracker') {
    renderTrackerDropdownDom(wb, metrics);
  } else if (menuId === 'transition') {
    renderTransitionDropdownDom(wb);
  } else if (menuId === 'activity') {
    renderActivityDropdownDom(wb);
  }
}

export function renderToolbarStatsDom(wb, metrics = null) {
  if (!ensureWorkbenchShell(wb)) return;
  const statsEl = wb.mountEl.querySelector('[data-region="toolbar-stats"]');
  if (!statsEl) return;
  const derived = metrics || wb._deriveDisplayMetrics();
  const daySummary = wb.state.bootstrap?.activeDaySummary;
  const timeTrackingEnabled = wb.state.bootstrap?.capabilities?.timeTracking !== false;
  const progressLabel =
    wb.state.scope === 'sole' || wb.state.scope === 'collab' ? '完成进度' : '当前范围已结单';
  statsEl.innerHTML = `
      ${wb.state.isLoadingIssues ? `<span class="rm-loading-badge" role="status" aria-live="polite">加载中...</span>` : ''}
      <span class="rm-code">${progressLabel} ${derived.sprintProgress.doneCount}/${derived.sprintProgress.totalCount}</span>
      ${timeTrackingEnabled && daySummary ? `<span class="rm-code">今日工时 ${daySummary.loggedHours}h / ${daySummary.quotaHours}h</span>` : ''}
      ${
        timeTrackingEnabled
          ? `<button type="button" class="rm-btn" data-action="open-timesheet-modal">
        待提交工时 (${wb.state.stagedTimesheet.length})
      </button>
      <button type="button" class="rm-btn" data-action="open-reconcile-modal">
        周期对账
      </button>`
          : ''
      }
    `;
}

export function renderViewTabsDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const viewEl = wb.mountEl.querySelector('[data-region="view-tabs"]');
  if (!viewEl) return;
  viewEl.innerHTML = [
    ['kanban', '看板'],
    ['list', '列表'],
    ['hierarchy', '层级'],
  ]
    .map(
      ([vm, label]) => `
      <button type="button" role="tab" class="rm-btn ${wb.state.viewMode === vm ? 'rm-btn-active' : ''}" aria-selected="${wb.state.viewMode === vm}" data-action="set-view" data-view="${vm}">
        ${label}
      </button>`
    )
    .join('');
}

export function renderBannerDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const bannerEl = wb.mountEl.querySelector('[data-region="banner"]');
  if (!bannerEl) return;
  const parts = [];
  const pg = wb.state.bootstrap?.profileGuard;
  if (pg?.writeBlocked) {
    const canAckDrift = Boolean(pg.driftFingerprint && !pg.failClosed && !pg.instanceUrlMismatch);
    parts.push(
      `<div class="rm-banner-bar" data-tone="danger" role="alert">
        <span>${escapeHtml(pg.blockMessage || '自定义 Profile 防漂移护栏已阻断写入操作，请前往设置页检查 Profile。')}</span>
        ${
          canAckDrift
            ? `<button type="button" class="rm-btn" style="margin-left: 10px" data-action="ack-profile-drift" data-drift-fp="${escapeHtml(pg.driftFingerprint)}">确认本会话继续使用</button>`
            : ''
        }
        ${
          wb.onOpenSettings
            ? '<button type="button" class="rm-btn" style="margin-left: 8px" data-action="open-redmine-settings" data-settings-focus="profile">检查 Profile 设置</button>'
            : ''
        }
      </div>`
    );
  }
  const onboarding = wb.state.bootstrap?.onboarding;
  if (onboarding?.showProfileUpgradeBanner && !wb.state.onboardingDismissed) {
    parts.push(
      `<div class="rm-banner-bar" role="status" data-role="profile-onboarding-banner">
        <span>当前正以标准 Redmine 模式运行；如需启用团队自定义字段、分支检查或公共工时预设，可运行探针生成并导入自定义 Profile。</span>
        ${
          wb.onOpenSettings
            ? '<button type="button" class="rm-btn" style="margin-left: 8px" data-action="open-redmine-settings" data-settings-focus="profile">前往导入 Profile</button>'
            : ''
        }
        <button type="button" class="rm-btn" style="margin-left: 8px" data-action="dismiss-onboarding-banner">知道了</button>
      </div>`
    );
  }
  if (wb.state.loadErrorMessage) {
    parts.push(`<div class="rm-banner-bar" data-tone="danger" role="alert">${escapeHtml(wb.state.loadErrorMessage)}</div>`);
  }
  if (wb.state.bannerMessage) {
    parts.push(`<div class="rm-banner-bar" role="status">${escapeHtml(wb.state.bannerMessage)}</div>`);
  }
  bannerEl.innerHTML = parts.join('');
}

export function syncWorkbenchToolbarAndBannerDom(wb, metrics = null) {
  if (!ensureWorkbenchShell(wb)) return;
  const derived = metrics || wb._deriveDisplayMetrics();
  renderProjectDropdownDom(wb);
  renderVersionDropdownDom(wb);
  renderScopeDropdownDom(wb);
  renderStatusDropdownDom(wb, derived);
  renderTrackerDropdownDom(wb, derived);
  renderFilterResetDom(wb);
  renderActivityDropdownDom(wb);
  wb._renderToolbarStats(derived);
  renderViewTabsDom(wb);
  renderBannerDom(wb);

  const mainEl = wb.mountEl.querySelector('[data-region="main"]');
  if (mainEl) {
    mainEl.setAttribute('data-loading', String(Boolean(wb.state.isLoadingIssues)));
  }
}

export function syncWorkbenchThemeDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const rootEl = wb.mountEl.querySelector('.rm-root');
  if (rootEl) {
    rootEl.setAttribute('data-theme', wb.state.theme);
    if (wb.state.themeOverride) {
      rootEl.setAttribute('data-theme-override', 'true');
    } else if (typeof rootEl.removeAttribute === 'function') {
      rootEl.removeAttribute('data-theme-override');
    }
  }
}

export function renderMainStageDom(wb, metrics = null) {
  if (!ensureWorkbenchShell(wb)) return;
  const mainEl = wb.mountEl.querySelector('[data-region="main"]');
  if (!mainEl) return;
  mainEl.setAttribute('data-loading', String(Boolean(wb.state.isLoadingIssues)));

  if (wb.state.bootstrap?.configured === false) {
    mainEl.innerHTML = renderUnconfiguredStageMarkup(wb.state.bootstrap, Boolean(wb.onOpenSettings));
    return;
  }

  if (wb.state.bootstrap?.projectConfigured === false) {
    mainEl.innerHTML = renderProjectPickerStageMarkup(wb.state.bootstrap, Boolean(wb.onOpenSettings));
    return;
  }

  const derived = metrics || wb._deriveDisplayMetrics();
  if (
    (wb.state.scope === 'watched' || wb.state.scope === 'reported') &&
    wb.state.versionId !== 'all' &&
    wb.state.issues.length === 0 &&
    !wb.state.isLoadingIssues
  ) {
    mainEl.innerHTML = renderEmptyScopeStageMarkup(wb.state.scope);
    return;
  }

  if (wb.state.viewMode === 'kanban') {
    mainEl.innerHTML = wb._renderKanban(derived.visibleIssues);
  } else if (wb.state.viewMode === 'list') {
    mainEl.innerHTML = wb._renderListTable(derived.visibleIssues);
  } else {
    mainEl.innerHTML = wb._renderHierarchyTreegrid();
  }
}

export function renderLinkedMrsRegionDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const el = wb.mountEl.querySelector('[data-region="linked-mrs"]');
  if (el) {
    el.innerHTML = renderLinkedMrsMarkup(wb);
  }
}

export function renderDetailRegionDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const detailEl = wb.mountEl.querySelector('[data-region="detail"]');
  if (detailEl) {
    detailEl.innerHTML = wb._renderDetailPanel();
  }
}

export function renderModalRegionDom(wb) {
  if (!ensureWorkbenchShell(wb)) return;
  const modalEl = wb.mountEl.querySelector('[data-region="modal"]');
  if (modalEl) {
    modalEl.innerHTML = wb._renderActiveModal();
  }
}

export function applyWorkbenchDetailWidthDom(wb, rawPx, { persist = false } = {}) {
  const next = wb._clampedDetailWidth(rawPx);
  wb.state.detailWidthPx = next;
  const panelEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="detail-panel"]') : null;
  if (panelEl?.style && typeof panelEl.style.setProperty === 'function') {
    panelEl.style.setProperty('--rm-detail-width', `${next}px`);
  }
  if (persist) {
    saveDetailWidth(wb.mountEl, next);
  }
  return next;
}
