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
  { key: 'review', title: '待验证 / 反馈', defaultTargetStatusId: 3 },
  { key: 'done', title: '已关闭', defaultTargetStatusId: 5 },
]);

const BRANCH_STATE_LABELS = Object.freeze({
  root: '主任务分支',
  aligned: '与父单分支一致',
  subbranch: '派生子分支',
  mismatch: '与父单分支不一致',
  missing: '未填写分支',
  unknown: '父单无权限核对',
});

/**
 * Dual-mode DBackup Redmine Workbench (`web/views/workbench.js` — §5.1).
 * Zero native HTML select controls, zero emojis, zero `U+00B7` glyphs, zero hardcoded hex/rgb colors.
 */
export class RedmineWorkbenchView {
  /**
   * @param {{
   *   mountEl: HTMLElement,
   *   apiClient: import('../core/api-client.js').RedmineWorkbenchApiClient,
   *   sessionId?: string | null,
   * }} opts
   */
  constructor(opts) {
    this.mountEl = opts.mountEl;
    this.api = opts.apiClient;
    this.sessionId = opts.sessionId || null;
    this.onOpenSettings = typeof opts.onOpenSettings === 'function' ? opts.onOpenSettings : null;
    this.overlayStack = new OverlayStackController(
      this.mountEl?.ownerDocument || globalThis.document,
      this.mountEl?.ownerDocument?.defaultView || globalThis.window
    );

    this.state = {
      theme: opts.initialTheme === 'light' ? 'light' : 'dark',
      viewMode: 'kanban', // 'kanban' | 'list' | 'hierarchy'
      versionId: 'all',
      showArchivedVersions: false,
      scope: 'sole', // 'sole' | 'collab' | 'all'
      trackerFilter: 0, // 0 = 全部
      searchQuery: '',
      openMenuId: null, // 'version' | 'scope' | 'status' | 'activity' | null

      bootstrap: null,
      issues: [],
      trackerCounts: { 0: 0 },
      sprintProgress: { doneCount: 0, totalCount: 0 },
      hierarchyRoots: [],
      collapsedNodeIds: new Set(),

      selectedIssueId: null,
      activeDetail: null,
      activeDetailTab: 'overview', // 'overview' | 'relations' | 'wiki' | 'triage' | 'comments'

      /** @type {Map<number, string>} Per-issue isolated unsent comment drafts (`INV-3`) */
      draftCommentsByIssue: new Map(),
      commentPreviewHtml: '',

      /**
       * Active modal state:
       * null | { type: 'missing_fields', issueId, targetStatusId, missingFields, values: Record<string,string> }
       *      | { type: 'timesheet', batchIdempotencyKey: string }
       *      | { type: 'test_subissue', parentId: number, subject: string, cf_56: string, cf_127: string }
       */
      activeModal: null,

      /** @type {Array<{ clientEntryId: string, spentOn: string, issueId: number, subject: string, hours: number, activityId: number, comments: string, forceCreate: boolean, duplicateHint?: string }>} */
      stagedTimesheet: [],
      bannerMessage: '',
    };

    this._onGlobalKeyDown = this._handleShortcuts.bind(this);
  }

  async init() {
    const doc = this.mountEl?.ownerDocument || globalThis.document;
    if (doc) {
      doc.addEventListener('keydown', this._onGlobalKeyDown);
    }
    await this.loadBootstrapAndIssues();
  }

  dispose() {
    const doc = this.mountEl?.ownerDocument || globalThis.document;
    if (doc) {
      doc.removeEventListener('keydown', this._onGlobalKeyDown);
    }
    if (this.overlayStack && typeof this.overlayStack.dispose === 'function') {
      this.overlayStack.dispose();
    }
  }

  async loadBootstrapAndIssues() {
    const bootstrap = await this.api.getBootstrap({
      includeClosedVersions: this.state.showArchivedVersions,
    });
    this.state.bootstrap = bootstrap;
    if (bootstrap && bootstrap.configured === false) {
      this.state.issues = [];
      this.state.trackerCounts = { 0: 0 };
      this.state.sprintProgress = { doneCount: 0, totalCount: 0 };
      this.state.hierarchyRoots = [];
      this.render();
      return;
    }
    await this.reloadIssues();
  }

  async reloadIssues() {
    const listDto = await this.api.listIssues({
      versionId: this.state.versionId,
      scope: this.state.scope,
      q: this.state.searchQuery,
      includeHierarchy: this.state.viewMode === 'hierarchy',
    });
    this.state.issues = listDto.issues;
    this.state.trackerCounts = listDto.trackerCounts;
    this.state.sprintProgress = listDto.sprintProgress;
    this.state.hierarchyRoots = listDto.hierarchyRoots || [];
    this.render();
  }

  getFilteredIssues() {
    if (this.state.trackerFilter === 0) return this.state.issues;
    return this.state.issues.filter((iss) => iss.tracker.id === this.state.trackerFilter);
  }

  async openIssueDetail(issueId, triggerEl = null) {
    this.state.selectedIssueId = Number(issueId);
    this.state.commentPreviewHtml = '';
    const { issue } = await this.api.getIssueDetail(issueId, {
      sessionId: this.sessionId || undefined,
      includeSubtree: true,
    });
    this.state.activeDetail = issue;
    this.render();

    const drawerEl = this.mountEl.querySelector('[data-role="detail-panel"]');
    this.overlayStack.push({
      id: 'detail-drawer',
      containerEl: drawerEl,
      getContainerEl: () => this.mountEl.querySelector('[data-role="detail-panel"]'),
      triggerEl,
      trapFocus: false,
      onClose: () => {
        this.state.activeDetail = null;
        this.state.selectedIssueId = null;
        this.render();
      },
    });
  }

  closeIssueDetail() {
    this.overlayStack.remove('detail-drawer', { restoreFocus: true });
    this.state.activeDetail = null;
    this.state.selectedIssueId = null;
    this.render();
  }

  /**
   * Attempts status transition or update; on `422 MISSING_REQUIRED_FIELDS`, opens authentic empty-field modal
   * (`values[field.key] = ""` — NEVER prefilling fake default values, `INV-3` & `G2`).
   */
  async submitIssueUpdate(issueId, patch, triggerEl = null) {
    try {
      const { issue } = await this.api.updateIssue(issueId, {
        ...patch,
        sessionId: this.sessionId || undefined,
        expectedUpdatedOnUtc: this.state.activeDetail?.id === issueId
          ? this.state.activeDetail.updatedOnUtc
          : undefined,
      });

      // Clear per-issue comment draft ONLY when a comment submission succeeded with HTTP 200 (`INV-3`)
      if (patch.commentMd && String(patch.commentMd).trim()) {
        this.state.draftCommentsByIssue.delete(Number(issueId));
        this.state.commentPreviewHtml = '';
      }

      if (this.state.activeDetail?.id === Number(issueId)) {
        this.state.activeDetail = issue;
      }
      this.state.bannerMessage = `单据 #${issueId} 已更新为 ${issue.status.displayLabelZh}`;
      await this.reloadIssues();
    } catch (err) {
      if (err?.status === 422 && err?.payload?.code === 'MISSING_REQUIRED_FIELDS') {
        const missingFields = err.payload.missingFields || [];
        const emptyValues = {};
        for (const f of missingFields) {
          emptyValues[f.key] = ''; // Strictly empty initial value!
        }
        this.state.activeModal = {
          type: 'missing_fields',
          issueId: Number(issueId),
          pendingPatch: patch,
          missingFields,
          values: emptyValues,
        };
        this.render();
        const modalEl = this.mountEl.querySelector('[data-role="active-modal"]');
        this.overlayStack.push({
          id: 'modal-missing-fields',
          containerEl: modalEl,
          getContainerEl: () => this.mountEl.querySelector('[data-role="active-modal"]'),
          triggerEl,
          trapFocus: true,
          onClose: () => {
            this.state.activeModal = null;
            this.render();
          },
        });
        return;
      }

      if (err?.status === 409 && err?.payload?.latestIssue) {
        if (this.state.activeDetail?.id === Number(issueId)) {
          this.state.activeDetail = err.payload.latestIssue;
        }
        this.state.bannerMessage = err.payload.message || '单据状态发生冲突，已同步最新远端详情（本地未发草稿已保留）';
        await this.reloadIssues();
        return;
      }

      this.state.bannerMessage = err?.message || '更新单据失败';
      this.render();
    }
  }

  stageTimesheetEntry({ spentOn, issueId, subject, hours, activityId = 27, comments = '' }) {
    const today = this.state.bootstrap?.activeDaySummary?.spentOn || new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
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
    this.openTimesheetModal();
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
    this.render();
    const modalEl = this.mountEl.querySelector('[data-role="active-modal"]');
    this.overlayStack.push({
      id: 'modal-timesheet',
      containerEl: modalEl,
          getContainerEl: () => this.mountEl.querySelector('[data-role="active-modal"]'),
      triggerEl,
      trapFocus: true,
      onClose: () => {
        this.state.activeModal = null;
        this.render();
      },
    });
  }

  /**
   * Submits staged timesheet entries and removes ONLY `committed[].clientEntryId` (`INV-4`),
   * leaving `potentialDuplicates` (with opt-in `forceCreate`) and `failed` entries intact in the staging queue.
   */
  async commitStagedTimesheet({ allowOverQuota = false } = {}) {
    if (this.state.stagedTimesheet.length === 0) return;
    const batchKey =
      this.state.activeModal?.batchIdempotencyKey || `batch-${Date.now()}`;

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
      await this.loadBootstrapAndIssues();
    } catch (err) {
      this.state.bannerMessage = err?.payload?.message || err?.message || '工时提交未通过预检';
      this.render();
    }
  }

  _handleShortcuts(event) {
    if (isImeComposing(event)) return;
    const tag = String(event.target?.tagName || '').toLowerCase();
    const isInputFocused = tag === 'input' || tag === 'textarea' || event.target?.isContentEditable;
    if (isInputFocused) return;

    if (event.key === '/') {
      const searchInput = this.mountEl.querySelector('[data-role="search-input"]');
      if (searchInput) {
        event.preventDefault();
        searchInput.focus();
      }
      return;
    }

    if (event.key === 'j' || event.key === 'k') {
      const visible = this.getFilteredIssues();
      if (visible.length === 0) return;
      const curIdx = visible.findIndex((x) => x.id === this.state.selectedIssueId);
      const nextIdx =
        event.key === 'j'
          ? Math.min(visible.length - 1, curIdx + 1)
          : Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      const target = visible[nextIdx];
      if (target) {
        this.state.selectedIssueId = target.id;
        this.render();
        const cardEl = this.mountEl.querySelector(`[data-issue-card="${target.id}"]`);
        if (cardEl && typeof cardEl.scrollIntoView === 'function') {
          cardEl.scrollIntoView({ block: 'nearest' });
        }
      }
    }
  }

  _toggleDropdownMenu(menuId, triggerEl) {
    if (this.state.openMenuId === menuId) {
      this.overlayStack.remove(`menu-${menuId}`, { restoreFocus: true });
      this.state.openMenuId = null;
      this.render();
      return;
    }
    if (this.state.openMenuId) {
      this.overlayStack.remove(`menu-${this.state.openMenuId}`, { restoreFocus: false });
    }
    this.state.openMenuId = menuId;
    this.render();
    const menuEl = this.mountEl.querySelector(`[data-menu-box="${menuId}"]`);
    this.overlayStack.push({
      id: `menu-${menuId}`,
      containerEl: menuEl,
      triggerEl,
      trapFocus: false,
      dismissOnViewportChange: true,
      onClose: () => {
        if (this.state.openMenuId === menuId) {
          this.state.openMenuId = null;
          this.render();
        }
      },
    });
  }

  _renderVersionListbox() {
    const boot = this.state.bootstrap;
    const versions = this.state.showArchivedVersions && boot?.allVersions
      ? boot.allVersions
      : boot?.openVersions || [];
    const selectedName =
      this.state.versionId === 'all'
        ? '全部活跃迭代'
        : versions.find((v) => String(v.id) === String(this.state.versionId))?.name || `迭代 #${this.state.versionId}`;
    const isOpen = this.state.openMenuId === 'version';

    return `
      <div class="rm-dropdown">
        <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="version" aria-haspopup="listbox" aria-expanded="${isOpen}">
          目标版本：${escapeHtml(selectedName)}
        </button>
        ${
          isOpen
            ? `<div class="rm-listbox" role="listbox" data-menu-box="version" aria-label="选择目标版本">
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
              </div>`
            : ''
        }
      </div>
    `;
  }

  _renderKanban(filteredIssues) {
    return `
      <div class="rm-kanban-grid" role="region" aria-label="单行四列任务看板">
        ${KANBAN_COLUMNS.map((col) => {
          const cards = filteredIssues.filter((iss) => iss.status.columnKey === col.key);
          return `
            <section class="rm-kanban-col" data-column-key="${col.key}">
              <div class="rm-kanban-col-header">
                <span>${escapeHtml(col.title)}</span>
                <span class="rm-badge" data-tone="${col.key}">${cards.length}</span>
              </div>
              ${
                cards.length === 0
                  ? `<div class="rm-code">暂无单据</div>`
                  : cards
                      .map((iss) => {
                        const collabCount = Math.max(0, iss.assignees.length - 1);
                        return `
                          <article class="rm-card" data-issue-card="${iss.id}" data-selected="${this.state.selectedIssueId === iss.id}">
                            <div class="rm-group">
                              <span class="rm-code">#${iss.id}</span>
                              <span class="rm-badge" data-tone="${statusBadgeTone(iss.status)}">${escapeHtml(iss.status.displayLabelZh)}</span>
                              <span class="rm-badge" data-tone="todo">${escapeHtml(iss.tracker.name)}</span>
                            </div>
                            <button type="button" class="rm-card-title-btn" data-action="open-detail" data-issue-id="${iss.id}">
                              ${escapeHtml(iss.subject)}
                            </button>
                            <div class="rm-group">
                              ${iss.customFields.cf_56 ? `<span class="rm-code">${escapeHtml(iss.customFields.cf_56)}</span>` : ''}
                              ${collabCount > 0 ? `<span class="rm-badge" data-tone="doing">+${collabCount} 人协作</span>` : ''}
                              <span class="rm-code">本人 ${iss.mySprintSpentHours}h / 总计 ${iss.issueTotalSpentHours}h</span>
                            </div>
                          </article>
                        `;
                      })
                      .join('')
              }
            </section>
          `;
        }).join('')}
      </div>
    `;
  }

  _renderListTable(filteredIssues) {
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
          ${filteredIssues
            .map(
              (iss) => `
            <tr data-issue-card="${iss.id}">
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

  _renderDetailPanel() {
    const d = this.state.activeDetail;
    if (!d) return '';

    const draftComment = this.state.draftCommentsByIssue.get(d.id) || '';
    const tab = this.state.activeDetailTab;

    return `
      <div class="rm-detail-backdrop" data-action="close-detail" aria-hidden="true"></div>
      <aside class="rm-detail-panel" data-role="detail-panel" aria-label="单据 #${d.id} 详情面板">
        <div class="rm-toolbar-row" style="padding: 12px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
          <div class="rm-group">
            <span class="rm-code">#${d.id}</span>
            <span class="rm-badge" data-tone="${statusBadgeTone(d.status)}">${escapeHtml(d.status.displayLabelZh)} (${escapeHtml(d.status.name)})</span>
          </div>
          <div class="rm-group">
            <button type="button" class="rm-btn" data-action="stage-issue-hour" data-issue-id="${d.id}">加入待提交工时</button>
            <button type="button" class="rm-btn" data-action="close-detail">关闭</button>
          </div>
        </div>

        <div style="padding: 10px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
          <div style="font-size: 15px; font-weight: 600; margin-bottom: 8px">${escapeHtml(d.subject)}</div>
          <div class="rm-group" style="flex-wrap: wrap">
            ${d.allowedStatuses
              .filter((st) => st.id !== d.status.id)
              .map(
                (st) => `
              <button type="button" class="rm-btn" data-action="transition-status" data-issue-id="${d.id}" data-status-id="${st.id}">
                流转至 ${escapeHtml(st.displayLabelZh)}
              </button>`
              )
              .join('')}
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

        <div style="flex: 1; overflow-y: auto; padding: 14px">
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
                    <div>${d.linkedWiki.renderedHtml}</div>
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
                ${this.state.commentPreviewHtml ? `<div class="rm-card" style="margin-top: 8px">${this.state.commentPreviewHtml}</div>` : ''}
              </div>
              <div>
                ${d.journals
                  .filter((j) => j.renderedNotesHtml || j.propertyChanges.length > 0)
                  .map(
                    (j) => `
                  <div class="rm-card" style="margin-bottom: 8px">
                    <div class="rm-code">${escapeHtml(j.user.name)} / ${escapeHtml(j.createdOnUtc)}</div>
                    ${j.renderedNotesHtml ? `<div>${j.renderedNotesHtml}</div>` : ''}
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

    return '';
  }

  render() {
    if (!this.mountEl) return;
    const filtered = this.getFilteredIssues();
    const daySummary = this.state.bootstrap?.activeDaySummary;

    this.mountEl.innerHTML = `
      <div class="rm-root" data-theme="${escapeHtml(this.state.theme)}">
        <div class="rm-toolbar" role="navigation" aria-label="Redmine 工作台顶栏">
          <div class="rm-toolbar-row">
            <div class="rm-group">
              <strong>DBackup 任务工作台</strong>
              ${this._renderVersionListbox()}
              <div class="rm-group" role="group" aria-label="经办范围">
                ${[
                  ['sole', '仅我独担'],
                  ['collab', '含多人协作'],
                  ['all', '全项目'],
                ]
                  .map(
                    ([sc, label]) => `
                  <button type="button" class="rm-btn ${this.state.scope === sc ? 'rm-btn-active' : ''}" data-action="set-scope" data-scope="${sc}">
                    ${label}
                  </button>`
                  )
                  .join('')}
              </div>
              <input type="search" class="rm-input" data-role="search-input" value="${escapeHtml(this.state.searchQuery)}" placeholder="搜索单号、标题、分支名称..." aria-label="搜索单据" />
            </div>

            <div class="rm-group">
              <span class="rm-code">完成进度 ${this.state.sprintProgress.doneCount}/${this.state.sprintProgress.totalCount}</span>
              ${daySummary ? `<span class="rm-code">今日工时 ${daySummary.loggedHours}h / ${daySummary.quotaHours}h</span>` : ''}
              <button type="button" class="rm-btn" data-action="open-timesheet-modal">
                待提交工时 (${this.state.stagedTimesheet.length})
              </button>
              <button type="button" class="rm-btn" data-action="toggle-theme">
                ${this.state.theme === 'dark' ? '浅色主题' : '深色主题'}
              </button>
            </div>
          </div>

          <div class="rm-toolbar-row">
            <div class="rm-group" role="tablist" aria-label="视图模式">
              ${[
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
                .join('')}
            </div>

            <div class="rm-group" role="group" aria-label="任务类型筛选">
              <button type="button" class="rm-btn ${this.state.trackerFilter === 0 ? 'rm-btn-active' : ''}" data-action="set-tracker" data-tracker="0">
                全部 (${this.state.trackerCounts[0] || 0})
              </button>
              ${(this.state.bootstrap?.trackers || [])
                .map(
                  (t) => `
                <button type="button" class="rm-btn ${this.state.trackerFilter === t.id ? 'rm-btn-active' : ''}" data-action="set-tracker" data-tracker="${t.id}">
                  ${escapeHtml(t.name)} (${this.state.trackerCounts[t.id] || 0})
                </button>`
                )
                .join('')}
            </div>
          </div>
        </div>

        ${this.state.bannerMessage ? `<div style="padding: 8px 16px; background: var(--rm-accent-primary-bg); color: var(--rm-text-primary); font-size: 13px" role="status">${escapeHtml(this.state.bannerMessage)}</div>` : ''}

        <div class="rm-workspace">
          <main class="rm-main-stage">
            ${
              this.state.bootstrap?.configured === false
                ? `<div class="rm-card" style="max-width: 560px; margin: 48px auto; padding: 24px;" role="status">
                    <h2 style="margin: 0 0 8px 0; font-size: 16px;">尚未配置 Redmine 连接</h2>
                    <p style="margin: 0 0 16px 0; color: var(--rm-text-secondary); line-height: 1.6;">
                      ${escapeHtml(this.state.bootstrap.configMessage || '请先在 DSH「设置 → Redmine」中填写 API 密钥（或设置 REDMINE_API_KEY 环境变量）。')}
                    </p>
                    <div class="rm-group">
                      ${this.onOpenSettings ? '<button type="button" class="rm-btn rm-btn-primary" data-action="open-redmine-settings">前往 Redmine 设置</button>' : ''}
                      <button type="button" class="rm-btn" data-action="retry-bootstrap">重新检测连接</button>
                    </div>
                  </div>`
                : this.state.viewMode === 'kanban'
                  ? this._renderKanban(filtered)
                  : this.state.viewMode === 'list'
                    ? this._renderListTable(filtered)
                    : this._renderHierarchyTreegrid()
            }
          </main>
          ${this._renderDetailPanel()}
        </div>

        ${this._renderActiveModal()}
      </div>
    `;

    this._bindDomEvents();
  }

  _bindDomEvents() {
    const root = this.mountEl;
    if (!root) return;

    root.querySelectorAll('[data-action="toggle-menu"]').forEach((btn) => {
      btn.addEventListener('click', () => this._toggleDropdownMenu(btn.getAttribute('data-menu'), btn));
    });

    root.querySelectorAll('[data-action="pick-version"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        this.state.versionId = btn.getAttribute('data-version-id') || 'all';
        this.overlayStack.remove('menu-version', { restoreFocus: true });
        this.state.openMenuId = null;
        await this.reloadIssues();
      });
    });

    const archBtn = root.querySelector('[data-action="toggle-archived-versions"]');
    if (archBtn) {
      archBtn.addEventListener('click', async () => {
        this.state.showArchivedVersions = !this.state.showArchivedVersions;
        await this.loadBootstrapAndIssues();
      });
    }

    root.querySelectorAll('[data-action="set-scope"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        this.state.scope = btn.getAttribute('data-scope') || 'sole';
        await this.reloadIssues();
      });
    });

    root.querySelectorAll('[data-action="set-view"]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        this.state.viewMode = btn.getAttribute('data-view') || 'kanban';
        await this.reloadIssues();
      });
    });

    root.querySelectorAll('[data-action="set-tracker"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.trackerFilter = Number(btn.getAttribute('data-tracker') || 0);
        this.render();
      });
    });

    const searchInput = root.querySelector('[data-role="search-input"]');
    if (searchInput) {
      searchInput.addEventListener('keydown', async (e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Enter') {
          this.state.searchQuery = searchInput.value;
          await this.reloadIssues();
        }
      });
    }

    const retryBtn = root.querySelector('[data-action="retry-bootstrap"]');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        this.loadBootstrapAndIssues().catch((err) => {
          this.state.bannerMessage = err?.message || '连接检测失败';
          this.render();
        });
      });
    }

    const openSettingsBtn = root.querySelector('[data-action="open-redmine-settings"]');
    if (openSettingsBtn && this.onOpenSettings) {
      openSettingsBtn.addEventListener('click', () => this.onOpenSettings());
    }

    const themeBtn = root.querySelector('[data-action="toggle-theme"]');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        this.state.theme = this.state.theme === 'dark' ? 'light' : 'dark';
        this.render();
      });
    }

    root.querySelectorAll('[data-action="open-detail"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.getAttribute('data-issue-id'));
        this.openIssueDetail(id, btn);
      });
    });

    root.querySelectorAll('[data-action="close-detail"]').forEach((btn) => {
      btn.addEventListener('click', () => this.closeIssueDetail());
    });

    root.querySelectorAll('[data-action="switch-detail-tab"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.activeDetailTab = btn.getAttribute('data-tab') || 'overview';
        this.render();
      });
    });

    root.querySelectorAll('[data-action="transition-status"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const issueId = Number(btn.getAttribute('data-issue-id'));
        const statusId = Number(btn.getAttribute('data-status-id'));
        this.submitIssueUpdate(issueId, { statusId }, btn);
      });
    });

    const draftInput = root.querySelector('[data-role="comment-draft-input"]');
    if (draftInput) {
      draftInput.addEventListener('input', () => {
        const id = Number(draftInput.getAttribute('data-issue-id'));
        this.state.draftCommentsByIssue.set(id, draftInput.value);
      });
    }

    const previewBtn = root.querySelector('[data-action="preview-comment"]');
    if (previewBtn) {
      previewBtn.addEventListener('click', async () => {
        const id = Number(previewBtn.getAttribute('data-issue-id'));
        const md = this.state.draftCommentsByIssue.get(id) || '';
        if (!md.trim()) return;
        const res = await this.api.previewMarkdown(md, { appendAiNote: false });
        this.state.commentPreviewHtml = res.renderedHtml;
        this.render();
      });
    }

    const submitCommentBtn = root.querySelector('[data-action="submit-comment"]');
    if (submitCommentBtn) {
      submitCommentBtn.addEventListener('click', () => {
        const id = Number(submitCommentBtn.getAttribute('data-issue-id'));
        const md = this.state.draftCommentsByIssue.get(id) || '';
        if (!md.trim()) return;
        this.submitIssueUpdate(id, { commentMd: md, appendAiNote: false }, submitCommentBtn);
      });
    }

    const saveTriageBtn = root.querySelector('[data-action="save-triage-note"]');
    if (saveTriageBtn) {
      saveTriageBtn.addEventListener('click', async () => {
        const id = Number(saveTriageBtn.getAttribute('data-issue-id'));
        const ta = root.querySelector('[data-role="triage-note-input"]');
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
        this.render();
      });
    }

    // Treegrid expand/collapse & arrow keys
    root.querySelectorAll('[data-action="toggle-tree-node"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.getAttribute('data-issue-id'));
        if (this.state.collapsedNodeIds.has(id)) this.state.collapsedNodeIds.delete(id);
        else this.state.collapsedNodeIds.add(id);
        this.render();
      });
    });

    root.querySelectorAll('[data-tree-issue-id]').forEach((rowEl) => {
      rowEl.addEventListener('keydown', (e) => {
        if (isImeComposing(e)) return;
        const id = Number(rowEl.getAttribute('data-tree-issue-id'));
        if (e.key === 'ArrowLeft' && !this.state.collapsedNodeIds.has(id)) {
          e.preventDefault();
          this.state.collapsedNodeIds.add(id);
          this.render();
        } else if (e.key === 'ArrowRight' && this.state.collapsedNodeIds.has(id)) {
          e.preventDefault();
          this.state.collapsedNodeIds.delete(id);
          this.render();
        } else if (e.key === 'Enter') {
          e.preventDefault();
          this.openIssueDetail(id, rowEl);
        }
      });
    });

    // Missing fields modal events
    root.querySelectorAll('[data-missing-key]').forEach((inp) => {
      if (inp.tagName.toLowerCase() === 'input') {
        inp.addEventListener('input', () => {
          const k = inp.getAttribute('data-missing-key');
          if (this.state.activeModal?.values && k) {
            this.state.activeModal.values[k] = inp.value;
          }
        });
      }
    });

    root.querySelectorAll('[data-action="apply-field-suggestion"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const k = btn.getAttribute('data-missing-key');
        const sug = btn.getAttribute('data-suggestion') || '';
        if (this.state.activeModal?.values && k) {
          this.state.activeModal.values[k] = sug;
          this.render();
        }
      });
    });

    const confirmMissingBtn = root.querySelector('[data-action="confirm-missing-fields"]');
    if (confirmMissingBtn) {
      confirmMissingBtn.addEventListener('click', async () => {
        const m = this.state.activeModal;
        if (!m || m.type !== 'missing_fields') return;
        const customFields = { ...(m.pendingPatch?.customFields || {}), ...m.values };
        this.overlayStack.remove('modal-missing-fields', { restoreFocus: false });
        this.state.activeModal = null;
        await this.submitIssueUpdate(m.issueId, { ...m.pendingPatch, customFields });
      });
    }

    // Timesheet modal events
    const openTsBtn = root.querySelector('[data-action="open-timesheet-modal"]');
    if (openTsBtn) {
      openTsBtn.addEventListener('click', () => this.openTimesheetModal(openTsBtn));
    }

    root.querySelectorAll('[data-action="stage-issue-hour"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const d = this.state.activeDetail;
        if (!d) return;
        this.stageTimesheetEntry({
          issueId: d.id,
          subject: d.subject,
          hours: 2.0,
          activityId: d.tracker.id === 5 ? 17 : 27,
        });
      });
    });

    root.querySelectorAll('[data-action="add-preset-entry"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.stageTimesheetEntry({
          issueId: Number(btn.getAttribute('data-issue-id')),
          subject: btn.getAttribute('data-title') || '',
          hours: Number(btn.getAttribute('data-hours') || 1.0),
          activityId: Number(btn.getAttribute('data-activity-id') || 34),
        });
      });
    });

    root.querySelectorAll('[data-action="remove-staged-entry"]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-index'));
        this.state.stagedTimesheet.splice(idx, 1);
        this.render();
      });
    });

    root.querySelectorAll('[data-action="edit-staged-hours"]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const idx = Number(inp.getAttribute('data-index'));
        if (this.state.stagedTimesheet[idx]) {
          this.state.stagedTimesheet[idx].hours = Number(inp.value) || 0.5;
        }
      });
    });

    root.querySelectorAll('[data-action="edit-staged-comment"]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.getAttribute('data-index'));
        if (this.state.stagedTimesheet[idx]) {
          this.state.stagedTimesheet[idx].comments = inp.value;
        }
      });
    });

    root.querySelectorAll('[data-action="toggle-force-create"]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.getAttribute('data-index'));
        if (this.state.stagedTimesheet[idx]) {
          this.state.stagedTimesheet[idx].forceCreate = chk.checked;
        }
      });
    });

    const commitTsBtn = root.querySelector('[data-action="commit-staged-timesheet"]');
    if (commitTsBtn) {
      commitTsBtn.addEventListener('click', () => this.commitStagedTimesheet());
    }

    root.querySelectorAll('[data-action="close-modal"]').forEach((btn) => {
      btn.addEventListener('click', () => this.overlayStack.popTop());
    });
  }

  dispose() {
    const doc = this.mountEl?.ownerDocument || globalThis.document;
    if (doc) {
      doc.removeEventListener('keydown', this._onGlobalKeyDown);
    }
    this.overlayStack.dispose();
  }
}
