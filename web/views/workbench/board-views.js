import {
  escapeHtml,
  statusBadgeTone,
  KANBAN_COLUMNS,
  KANBAN_COL_PAGE_SIZE,
  LIST_PAGE_SIZE,
  SCOPE_LABELS,
  BRANCH_STATE_LABELS,
} from './helpers.js';

export function renderKanbanMarkup(state, filteredIssues) {
  return `
      <div class="rm-kanban-grid" role="region" aria-label="单行四列任务看板">
        ${KANBAN_COLUMNS.map((col) => {
          const cards = filteredIssues.filter((iss) => iss.status.columnKey === col.key);
          const limit = state.columnLimits[col.key] || KANBAN_COL_PAGE_SIZE;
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
                          <article class="rm-card" data-issue-card="${iss.id}" data-action="open-detail" data-issue-id="${iss.id}" data-selected="${state.selectedIssueId === iss.id}">
                            <div class="rm-group">
                              <span class="rm-code">#${iss.id}</span>
                              <span class="rm-badge" data-tone="${statusBadgeTone(iss.status)}">${escapeHtml(iss.status.displayLabelZh)}</span>
                              <span class="rm-badge" data-tone="todo">${escapeHtml(iss.tracker.name)}</span>
                            </div>
                            <button type="button" class="rm-card-title-btn" data-action="open-detail" data-issue-id="${iss.id}">
                              ${escapeHtml(iss.subject)}
                            </button>
                            <div class="rm-group" style="flex-wrap: wrap">
                              ${iss.customFields?.branch ? `<span class="rm-code">${escapeHtml(iss.customFields.branch)}</span>` : ''}
                              ${collabCount > 0 ? `<span class="rm-badge" data-tone="doing">+${collabCount} 人协作</span>` : ''}
                              ${
                                (state.scope === 'watched' || state.scope === 'reported') &&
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

export function renderListTableMarkup(state, filteredIssues) {
  const limit = state.listLimit || LIST_PAGE_SIZE;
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
            <tr data-issue-card="${iss.id}" data-action="open-detail" data-issue-id="${iss.id}" data-selected="${state.selectedIssueId === iss.id}">
              <td class="rm-code">#${iss.id}</td>
              <td>${escapeHtml(iss.tracker.name)}</td>
              <td><span class="rm-badge" data-tone="${statusBadgeTone(iss.status)}">${escapeHtml(iss.status.displayLabelZh)}</span></td>
              <td>
                <button type="button" class="rm-card-title-btn" data-action="open-detail" data-issue-id="${iss.id}">
                  ${escapeHtml(iss.subject)}
                </button>
              </td>
              <td class="rm-code">${escapeHtml(iss.customFields?.branch || '-')}</td>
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

export function renderHierarchyTreegridMarkup(state) {
  const rows = [];
  const walk = (node) => {
    const id = node.issue.id;
    const hasChildren = node.children && node.children.length > 0;
    const collapsed = state.collapsedNodeIds.has(id);
    rows.push({ node, hasChildren, collapsed });
    if (hasChildren && !collapsed) {
      for (const ch of node.children) walk(ch);
    }
  };
  for (const root of state.hierarchyRoots) walk(root);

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
                    ${iss.customFields?.branch ? `<span class="rm-code">${escapeHtml(iss.customFields.branch)}</span>` : ''}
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

export function renderUnconfiguredStageMarkup(bootstrap, hasOnOpenSettings) {
  return `
        <div class="rm-card" style="max-width: 560px; margin: 48px auto; padding: 24px;" role="status">
          <h2 style="margin: 0 0 8px 0; font-size: 16px;">尚未配置 Redmine 连接</h2>
          <p style="margin: 0 0 16px 0; color: var(--rm-text-secondary); line-height: 1.6;">
            ${escapeHtml(bootstrap.configMessage || '请先在 DSH「设置 → Redmine」中填写 API 密钥（或设置 REDMINE_API_KEY 环境变量）。')}
          </p>
          <div class="rm-group">
            ${hasOnOpenSettings ? '<button type="button" class="rm-btn rm-btn-primary" data-action="open-redmine-settings">前往 Redmine 设置</button>' : ''}
            <button type="button" class="rm-btn" data-action="retry-bootstrap">重新检测连接</button>
          </div>
        </div>
      `;
}

export function renderProjectPickerStageMarkup(bootstrap, hasOnOpenSettings) {
  const projects = Array.isArray(bootstrap?.availableProjects) ? bootstrap.availableProjects : [];
  return `
        <div class="rm-card" style="max-width: 640px; margin: 40px auto; padding: 24px;" role="region" aria-label="选择默认 Redmine 项目">
          <h2 style="margin: 0 0 8px 0; font-size: 16px;">选择要接入的 Redmine 项目</h2>
          <p style="margin: 0 0 16px 0; color: var(--rm-text-secondary); line-height: 1.6;">
            连接已就绪（${escapeHtml(bootstrap?.baseUrl || '')}），尚未指定默认项目。请从以下可见项目中选择一个作为当前工作台项目，或在设置页手动填写项目 ID：
          </p>
          ${
            projects.length > 0
              ? `<div style="display: flex; flex-direction: column; gap: 8px; margin-bottom: 16px; max-height: 320px; overflow-y: auto">
                  ${projects
                    .map(
                      (p) => `
                    <button
                      type="button"
                      class="rm-btn"
                      style="justify-content: space-between; text-align: left; padding: 10px 12px"
                      data-action="pick-initial-project"
                      data-project-id="${Number(p.id)}"
                      data-project-key="${escapeHtml(p.identifier || '')}"
                    >
                      <span><strong>${escapeHtml(p.name)}</strong> ${p.identifier ? `<span class="rm-code">${escapeHtml(p.identifier)}</span>` : ''}</span>
                      <span class="rm-code">#${Number(p.id)}</span>
                    </button>`
                    )
                    .join('')}
                </div>`
              : `<div class="rm-code" style="margin-bottom: 16px">当前账号下未列出可见项目，请在设置页手动填写默认项目 ID 或标识。</div>`
          }
          <div class="rm-group">
            ${hasOnOpenSettings ? '<button type="button" class="rm-btn rm-btn-primary" data-action="open-redmine-settings">前往 Redmine 设置</button>' : ''}
            <button type="button" class="rm-btn" data-action="retry-bootstrap">刷新项目列表</button>
          </div>
        </div>
      `;
}

export function renderEmptyScopeStageMarkup(scope) {
  const scopeLabel = SCOPE_LABELS[scope] || '当前范围';
  return `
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
}
