import { escapeHtml } from './helpers.js';
import { renderReconcileModalMarkup } from './reconcile-modal.js';

export function renderWorkbenchModalMarkup(state) {
  const m = state.activeModal;
  if (!m) return '';

  if (m.type === 'reconcile') {
    return renderReconcileModalMarkup(m);
  }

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
                  Array.isArray(f.options) && f.options.length > 0
                    ? `<div class="rm-group" style="flex-wrap: wrap">
                        ${f.options
                          .slice(0, 12)
                          .map(
                            (opt) => `
                          <button type="button" class="rm-btn" data-action="apply-field-suggestion" data-missing-key="${escapeHtml(f.key)}" data-suggestion="${escapeHtml(opt)}">
                            ${escapeHtml(opt)}
                          </button>`
                          )
                          .join('')}
                      </div>`
                    : ''
                }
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
    const activities = state.bootstrap?.activities || [];
    const presets = state.bootstrap?.containerIssues || [];
    return `
        <div class="rm-modal-backdrop" role="presentation">
          <div class="rm-modal" role="dialog" aria-modal="true" aria-labelledby="rm-ts-title" data-role="active-modal">
            <h2 id="rm-ts-title" style="margin: 0; font-size: 16px">待提交工时确认（创建后不可修改或删除）</h2>
            ${
              presets.length > 0
                ? `<div>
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
            </div>`
                : ''
            }

            <div style="display: flex; flex-direction: column; gap: 8px">
              ${
                state.stagedTimesheet.length === 0
                  ? '<div class="rm-code">当前待提交列表为空</div>'
                  : state.stagedTimesheet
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
              <button type="button" class="rm-btn rm-btn-primary" data-action="commit-staged-timesheet" ${state.stagedTimesheet.length === 0 ? 'disabled' : ''}>
                确认写入 Redmine (${state.stagedTimesheet.length} 笔)
              </button>
            </div>
          </div>
        </div>
      `;
  }

  if (m.type === 'image_preview') {
    return `
        <div class="rm-modal-backdrop" role="presentation" data-action="close-modal">
          <div class="rm-modal rm-modal-lightbox" role="dialog" aria-modal="true" aria-labelledby="rm-lightbox-title" data-role="active-modal">
            <div class="rm-toolbar-row">
              <h2 id="rm-lightbox-title" style="margin: 0; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1">
                ${escapeHtml(m.filename || m.alt)}
              </h2>
              <div class="rm-group">
                <a class="rm-btn" href="${escapeHtml(m.src)}" download="${escapeHtml(m.filename || 'image')}">下载原图</a>
                <button type="button" class="rm-btn rm-btn-primary" data-action="close-modal">关闭</button>
              </div>
            </div>
            <div class="rm-lightbox-stage">
              <img class="rm-lightbox-img" src="${escapeHtml(m.src)}" alt="${escapeHtml(m.alt || m.filename)}" />
            </div>
          </div>
        </div>
      `;
  }

  return '';
}
