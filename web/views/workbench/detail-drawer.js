import {
  escapeHtml,
  statusBadgeTone,
  mrStateTone,
  mrChecksTone,
  isSafeHttpUrl,
  DETAIL_WIDTH_STORAGE_KEY,
  DETAIL_MIN_WIDTH,
  DETAIL_DEFAULT_WIDTH,
  MR_STATE_LABELS,
  MR_CHECKS_LABELS,
  MR_REVIEW_LABELS,
} from './helpers.js';

export function readSavedDetailWidth(mountEl) {
  try {
    const win = mountEl?.ownerDocument?.defaultView || globalThis.window;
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

export function saveDetailWidth(mountEl, px) {
  try {
    const win = mountEl?.ownerDocument?.defaultView || globalThis.window;
    win?.localStorage?.setItem(DETAIL_WIDTH_STORAGE_KEY, String(Math.round(px)));
  } catch {
    // ignore storage errors
  }
}

export function renderLinkedMrsMarkup(wb) {
  const data = wb.state.linkedMrsData;
  const items = Array.isArray(data?.items) ? data.items : [];
  const showHint =
    Boolean(data?.forgeHint) &&
    (data.forgeState === 'unauthenticated' || data.forgeState === 'tool-missing' || data.forgeState === 'degraded');
  if (items.length === 0 && !showHint) return '';

  const canSplit = Boolean(wb.onOpenForgeMr);
  return `
      <div class="rm-mr-section" data-role="linked-mrs-section">
        <div class="rm-mr-section-head">
          <span>关联 GitLab MR (${items.length})</span>
          ${data?.branch ? `<span class="rm-code">${escapeHtml(data.branch)}</span>` : ''}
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
                          ${mr.canOpenInForge && wb.onOpenForgeMr ? '在变更请求中打开' : '在浏览器打开 MR'}
                        </button>
                        ${
                          canSplit && mr.canOpenInForge
                            ? `<button type="button" class="rm-btn" data-action="open-forge-mr-split" data-mr-url="${escapeHtml(safeUrl)}" data-can-open-in-forge="1">分屏查看</button>`
                            : ''
                        }
                        ${
                          wb.sessionId && !mr.trackedInSession && data?.forgeState === 'ready'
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

export function renderDetailPanelMarkup(wb) {
  const d = wb.state.activeDetail;
  const expandedAttr = String(Boolean(wb.state.detailExpanded));
  const widthPx = wb._clampedDetailWidth(wb.state.detailWidthPx);
  const resizerMarkup = wb.state.detailExpanded
    ? ''
    : '<div class="rm-detail-resizer" data-role="detail-resizer" role="separator" aria-orientation="vertical" aria-label="拖拽或使用左右方向键调整详情面板宽度" tabindex="0"></div>';
  const expandBtnMarkup = `<button type="button" class="rm-btn" data-action="toggle-detail-expand" aria-pressed="${expandedAttr}">${wb.state.detailExpanded ? '还原' : '展开'}</button>`;

  if (d) {
    const draftComment = wb.state.draftCommentsByIssue.get(d.id) || '';
    const tab = wb.state.activeDetailTab;
    const transitionTargets = (d.allowedStatuses || []).filter((st) => st.id !== d.status.id);
    const timeTrackingEnabled = d.projectCapabilities
      ? d.projectCapabilities.timeTracking !== false
      : wb.state.bootstrap?.capabilities?.timeTracking !== false;
    const isCrossProjectIssue = Boolean(
      d.projectId && wb.state.bootstrap?.project?.id && Number(d.projectId) !== Number(wb.state.bootstrap.project.id)
    );
    const dynamicFields = Object.values(d.customFields?.byId || {}).filter((f) => {
      if (!f) return false;
      return Array.isArray(f.value) ? f.value.length > 0 : Boolean(String(f.value ?? '').trim());
    });

    return `
        <div class="rm-detail-backdrop" data-action="close-detail" aria-hidden="true"></div>
        <aside class="rm-detail-panel" data-role="detail-panel" data-expanded="${expandedAttr}" style="--rm-detail-width: ${widthPx}px" aria-label="单据 #${d.id} 详情面板">
          ${resizerMarkup}
          <div class="rm-toolbar-row" style="flex-shrink: 0; padding: 12px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
            <div class="rm-group">
              <span class="rm-code">#${d.id}</span>
              ${isCrossProjectIssue ? `<span class="rm-badge" data-tone="review" data-role="cross-project-badge">${escapeHtml(d.projectName || `项目 #${d.projectId}`)}</span>` : ''}
              <span class="rm-badge" data-tone="${statusBadgeTone(d.status)}">${escapeHtml(d.status.displayLabelZh)} (${escapeHtml(d.status.name)})</span>
              ${wb.state.detailLoading ? `<span class="rm-loading-badge" role="status">刷新中...</span>` : ''}
            </div>
            <div class="rm-group">
              ${expandBtnMarkup}
              ${timeTrackingEnabled ? `<button type="button" class="rm-btn" data-action="stage-issue-hour" data-issue-id="${d.id}">加入待提交工时</button>` : ''}
              <button type="button" class="rm-btn" data-action="close-detail">关闭</button>
            </div>
          </div>

          <div style="flex-shrink: 0; padding: 10px 14px; border-bottom: 1px solid var(--rm-border-subtle)">
            <div style="font-size: 15px; font-weight: 600; margin-bottom: 8px">${escapeHtml(d.subject)}</div>
            <div class="rm-group" style="flex-wrap: wrap">
              ${
                transitionTargets.length > 0
                  ? `<div class="rm-dropdown" data-dropdown="transition">
                      <button type="button" class="rm-btn" data-action="toggle-menu" data-menu="transition" data-region="transition-trigger" aria-haspopup="listbox" aria-expanded="${wb.state.openMenuId === 'transition'}">
                        状态流转
                      </button>
                      <div data-region="transition-listbox-host">${wb._renderTransitionListboxMarkup()}</div>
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
                ${d.customFields?.branch ? `<div>开发分支：<span class="rm-code">${escapeHtml(d.customFields.branch)}</span></div>` : ''}
                ${timeTrackingEnabled ? `<div>累计工时：<span class="rm-code">本人 ${d.mySprintSpentHours}h / 全员 ${d.issueTotalSpentHours}h</span></div>` : ''}
                ${dynamicFields
                  .map((cf) => {
                    const textVal = Array.isArray(cf.value) ? cf.value.join(', ') : String(cf.value ?? '');
                    return `<div>${escapeHtml(cf.name)}：<span class="rm-code">${escapeHtml(textVal)}</span></div>`;
                  })
                  .join('')}
              </div>
              <div data-region="linked-mrs">${renderLinkedMrsMarkup(wb)}</div>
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
                  ${wb.state.commentPreviewHtml ? `<div class="rm-card" style="margin-top: 8px"><div class="rm-prose">${wb.state.commentPreviewHtml}</div></div>` : ''}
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

  if (wb.state.detailLoading && wb.state.detailIssueId) {
    const id = wb.state.detailIssueId;
    const preview = wb.state.issues.find((x) => x.id === id);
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

  if (wb.state.detailError && wb.state.detailIssueId) {
    const id = wb.state.detailIssueId;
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
            <div class="rm-banner-bar" data-tone="danger" role="alert">${escapeHtml(wb.state.detailError)}</div>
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
