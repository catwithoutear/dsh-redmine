import {
  escapeHtml,
  statusBadgeTone,
  SCOPE_LABELS,
  ACTIVITY_KIND_LABELS,
} from './helpers.js';

export function getSelectedProjectLabel(state) {
  const boot = state.bootstrap;
  const activeId = Number(state.activeProjectId || boot?.project?.id || 0);
  const projects = Array.isArray(boot?.availableProjects) ? boot.availableProjects : [];
  const matched = activeId > 0 ? projects.find((p) => Number(p.id) === activeId) : null;
  if (matched) return matched.name;
  if (boot?.project?.name) return boot.project.name;
  if (state.activeProjectKey) return state.activeProjectKey;
  return activeId > 0 ? `项目 #${activeId}` : '默认项目';
}

export function getSelectedVersionLabel(state) {
  const boot = state.bootstrap;
  const versions =
    state.showArchivedVersions && boot?.allVersions ? boot.allVersions : boot?.openVersions || [];
  if (state.versionId === 'all') return '全部活跃迭代';
  return (
    versions.find((v) => String(v.id) === String(state.versionId))?.name ||
    `迭代 #${state.versionId}`
  );
}

export function getSelectedStatusLabel(state, discoveredStatusesById) {
  const mode = state.statusFilterMode;
  if (mode === 'active') return '活跃未关闭';
  if (mode === 'all') return '全部状态';
  if (mode === 'review') return '待验证 / 待合入';
  const ids = [...state.selectedStatusIds];
  if (ids.length === 0) return '活跃未关闭';
  if (ids.length === 1) {
    const meta = discoveredStatusesById.get(Number(ids[0]));
    return meta ? meta.name || meta.displayLabelZh : `状态 #${ids[0]}`;
  }
  return `已选 ${ids.length} 项`;
}

export function getSelectedScopeLabel(state) {
  return SCOPE_LABELS[state.scope] || '仅我独担';
}

export function getSelectedTrackerLabel(state, derived) {
  if (state.trackerFilter === 0) {
    return `全部 (${derived.trackerCounts[0] || 0})`;
  }
  const tracker = (state.bootstrap?.trackers || []).find((t) => Number(t.id) === Number(state.trackerFilter));
  const name = tracker?.name || `类型 #${state.trackerFilter}`;
  return `${name} (${derived.trackerCounts[state.trackerFilter] || 0})`;
}

export function hasActiveWorkbenchFilters(state) {
  return (
    state.versionId !== 'all' ||
    state.scope !== 'sole' ||
    state.statusFilterMode !== 'active' ||
    state.trackerFilter !== 0 ||
    String(state.searchQuery || '').trim() !== ''
  );
}

export function renderScopeListboxMarkup(state) {
  if (state.openMenuId !== 'scope') return '';
  const renderOpts = (pairs) =>
    pairs
      .map(
        ([sc, label]) => `
        <button type="button" role="option" class="rm-listbox-option" aria-selected="${state.scope === sc}" data-action="set-scope" data-scope="${sc}">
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

export function renderActivityListboxMarkup(state) {
  if (state.openMenuId !== 'activity' || state.activityItems.length === 0) return '';
  return `
      <div class="rm-listbox rm-listbox-right" role="listbox" data-menu-box="activity" aria-label="未读工单动态">
        ${state.activityItems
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

export function renderTrackerListboxMarkup(state, derived) {
  if (state.openMenuId !== 'tracker') return '';
  return `
      <div class="rm-listbox" role="listbox" data-menu-box="tracker" aria-label="选择任务类型">
        <button type="button" role="option" class="rm-listbox-option" aria-selected="${state.trackerFilter === 0}" data-action="set-tracker" data-tracker="0">
          <span>全部</span>
          <span class="rm-code">${derived.trackerCounts[0] || 0}</span>
        </button>
        ${(state.bootstrap?.trackers || [])
          .map(
            (t) => `
          <button type="button" role="option" class="rm-listbox-option" aria-selected="${state.trackerFilter === t.id}" data-action="set-tracker" data-tracker="${t.id}">
            <span>${escapeHtml(t.name)}</span>
            <span class="rm-code">${derived.trackerCounts[t.id] || 0}</span>
          </button>`
          )
          .join('')}
      </div>
    `;
}

export function renderTransitionListboxMarkup(state, discoveredStatusesById) {
  const d = state.activeDetail;
  if (state.openMenuId !== 'transition' || !d) return '';
  const targets = (d.allowedStatuses || []).filter((st) => st.id !== d.status.id);
  if (targets.length === 0) return '';
  return `
      <div class="rm-listbox" role="listbox" data-menu-box="transition" aria-label="选择流转目标状态">
        ${targets
          .map((st) => {
            const meta = discoveredStatusesById.get(Number(st.id)) || st;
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

export function renderProjectListboxMarkup(state) {
  if (state.openMenuId !== 'project') return '';
  const boot = state.bootstrap;
  const projects = Array.isArray(boot?.availableProjects) ? boot.availableProjects : [];
  const activeId = Number(state.activeProjectId || boot?.project?.id || 0);
  if (projects.length === 0) return '';

  return `
      <div class="rm-listbox" role="listbox" data-menu-box="project" aria-label="切换 Redmine 项目">
        ${projects
          .map(
            (p) => `
          <button type="button" role="option" class="rm-listbox-option" aria-selected="${Number(p.id) === activeId}" data-action="pick-project" data-project-id="${Number(p.id)}" data-project-key="${escapeHtml(p.identifier || '')}">
            <span>${escapeHtml(p.name)}</span>
            <span class="rm-code">#${Number(p.id)}</span>
          </button>`
          )
          .join('')}
      </div>
    `;
}

export function renderVersionListboxMarkup(state) {
  if (state.openMenuId !== 'version') return '';
  const boot = state.bootstrap;
  const versions =
    state.showArchivedVersions && boot?.allVersions ? boot.allVersions : boot?.openVersions || [];

  return `
      <div class="rm-listbox" role="listbox" data-menu-box="version" aria-label="选择目标版本">
        <button type="button" role="option" class="rm-listbox-option" aria-selected="${state.versionId === 'all'}" data-action="pick-version" data-version-id="all">
          <span>全部活跃迭代</span>
        </button>
        ${versions
          .map(
            (v) => `
          <button type="button" role="option" class="rm-listbox-option" aria-selected="${String(state.versionId) === String(v.id)}" data-action="pick-version" data-version-id="${Number(v.id)}">
            <span>${escapeHtml(v.name)}</span>
            ${v.status !== 'open' ? `<span class="rm-badge" data-tone="todo">${v.status === 'locked' ? '已锁定' : '已归档'}</span>` : ''}
          </button>`
          )
          .join('')}
        <button type="button" class="rm-listbox-option" data-action="toggle-archived-versions">
          <span>${state.showArchivedVersions ? '仅显示活跃版本' : `显示历史归档版本 (${Number(boot?.archivedVersionsCount || 0)})`}</span>
        </button>
      </div>
    `;
}

export function renderStatusListboxMarkup(state, derived, statuses) {
  if (state.openMenuId !== 'status') return '';
  const mode = state.statusFilterMode;
  const isNarrowedHierarchy = state.viewMode === 'hierarchy' && state.serverStatusFilterKey !== '';

  const isSelectedInCurrentHierarchy = (s) => {
    if (mode === 'review') return s.columnKey === 'review';
    if (mode === 'custom') return state.selectedStatusIds.has(s.id);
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
            const isSelected = mode === 'custom' && state.selectedStatusIds.has(s.id);
            const hideCount =
              (s.isClosed && !state.loadedIncludeClosed) ||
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
