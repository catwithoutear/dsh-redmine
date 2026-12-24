/**
 * Read-Only Period Timesheet Reconciliation & Weekly Report Draft Modal
 * (`web/views/workbench/reconcile-modal.js` — v0.2.7).
 * Zero native HTML select controls, zero hardcoded hex/rgb colors, zero emojis, zero `U+00B7`.
 */
import { escapeHtml } from './helpers.js';

function dayStatusBadgeTone(status) {
  if (status === 'missing') return 'danger';
  if (status === 'under') return 'review';
  if (status === 'over') return 'doing';
  if (status === 'ok') return 'done';
  return 'todo';
}

export function renderReconcileModalMarkup(m) {
  const data = m.data;
  const hasFreshData = Boolean(data && !m.loading && !m.error);
  const s = hasFreshData ? data.summary || null : null;
  const activeTab = m.tab || 'days';
  const activeFormat = m.format || 'markdown';
  const preset = m.preset || 'this_week';
  const weekStartDay =
    m.weekStartDay !== null && m.weekStartDay !== undefined && Number.isInteger(Number(m.weekStartDay))
      ? Number(m.weekStartDay)
      : Number.isInteger(Number(s?.weekStartDay))
        ? Number(s.weekStartDay)
        : 1;

  const summaryHtml = s
    ? `
      <div class="rm-card" style="display: flex; flex-direction: column; gap: 6px" data-role="reconcile-summary">
        <div class="rm-toolbar-row" style="flex-wrap: wrap; gap: 8px">
          <span class="rm-code">区间 ${escapeHtml(s.from)} 至 ${escapeHtml(s.to)}（${s.spanDays} 天）</span>
          <span class="rm-badge" data-tone="${s.totalGapHours > 0 ? 'review' : 'done'}">
            已填 ${s.totalLoggedHours}h / 基线 ${s.totalQuotaHours}h
          </span>
          <span class="rm-badge" data-tone="${s.missingDaysCount > 0 ? 'danger' : 'todo'}">漏填日 ${s.missingDaysCount} 天</span>
          <span class="rm-badge" data-tone="${s.anomalyCount > 0 ? 'review' : 'done'}">异常 ${s.anomalyCount} 项</span>
          <span class="rm-badge" data-tone="todo">涉及项目 ${s.projectCount} 个 / 单据 ${s.issueCount} 个</span>
        </div>
        <div style="font-size: 12px; color: var(--rm-text-secondary)">
          仅汇总当前账号（${escapeHtml(s.userName)}）个人工时，按原始日历日期分桶，只读草稿不修改任何既有工时。
        </div>
      </div>
    `
    : '';

  const anomaliesHtml =
    hasFreshData && Array.isArray(data.anomalies) && data.anomalies.length > 0
      ? `
        <div class="rm-banner-bar" role="status" data-role="reconcile-anomalies" style="display: flex; flex-direction: column; gap: 4px; align-items: flex-start">
          <strong>漏填与异常工时提醒（${data.anomalies.length} 项）</strong>
          ${data.anomalies
            .slice(0, 8)
            .map((a) => `<span style="font-size: 12px">${escapeHtml(a.message)}</span>`)
            .join('')}
          ${
            data.anomalies.length > 8
              ? `<span style="font-size: 12px">其余 ${data.anomalies.length - 8} 项可在导出草稿中查看完整明细。</span>`
              : ''
          }
        </div>
      `
      : '';

  const unappliedHintHtml =
    m.hasUnappliedEdits && !m.loading
      ? '<div class="rm-banner-bar" role="status" data-role="reconcile-unapplied-hint">筛选条件已修改，请点击「刷新对账」重新拉取后再导出草稿。</div>'
      : '';

  let tabBodyHtml = '';
  if (m.loading) {
    tabBodyHtml = '<div class="rm-code" role="status">正在拉取并核对周期工时...</div>';
  } else if (m.error) {
    tabBodyHtml = `<div class="rm-banner-bar" data-tone="danger" role="alert">${escapeHtml(m.error)}</div>`;
  } else if (data) {
    if (activeTab === 'days') {
      tabBodyHtml = `
        <div style="display: flex; flex-direction: column; gap: 6px; max-height: 300px; overflow: auto" data-role="reconcile-days-list">
          ${data.days
            .map(
              (d) => `
                <div class="rm-card" style="padding: 8px 10px">
                  <div class="rm-toolbar-row" style="gap: 8px; flex-wrap: wrap">
                    <span class="rm-code">${escapeHtml(d.spentOn)} ${escapeHtml(d.weekdayLabel)}</span>
                    <span class="rm-badge" data-tone="${dayStatusBadgeTone(d.status)}">${escapeHtml(d.statusLabelZh)}</span>
                    <span class="rm-code">已填 ${d.loggedHours}h / 基线 ${d.quotaHours}h${
                      d.gapHours > 0 ? `（缺口 ${d.gapHours}h）` : d.overtimeHours > 0 ? `（+${d.overtimeHours}h）` : ''
                    }</span>
                  </div>
                  ${
                    d.entries.length > 0
                      ? `<div style="margin-top: 4px; display: flex; flex-direction: column; gap: 2px; font-size: 12px; color: var(--rm-text-secondary)">
                          ${d.entries
                            .map(
                              (e) =>
                                `<div>[${escapeHtml(e.projectName)}] ${
                                  e.issueId > 0 ? `#${e.issueId} ${escapeHtml(e.issueSubject)}` : '无关联单据'
                                } — ${e.hours}h（${escapeHtml(e.activityName)}）${
                                  e.comments ? `：${escapeHtml(e.comments)}` : ''
                                }</div>`
                            )
                            .join('')}
                        </div>`
                      : ''
                  }
                </div>
              `
            )
            .join('')}
        </div>
      `;
    } else if (activeTab === 'projects') {
      tabBodyHtml =
        data.byProject.length === 0
          ? '<div class="rm-code">本周期内暂无按项目汇总工时</div>'
          : `
            <div style="display: flex; flex-direction: column; gap: 6px; max-height: 300px; overflow: auto" data-role="reconcile-projects-list">
              ${data.byProject
                .map(
                  (p) => `
                    <div class="rm-card" style="padding: 8px 10px">
                      <div class="rm-toolbar-row" style="gap: 8px; flex-wrap: wrap">
                        <strong>${escapeHtml(p.projectName)}</strong>
                        <span class="rm-badge" data-tone="doing">${p.totalHours}h（${p.sharePercent}%）</span>
                        <span class="rm-code">${p.issueCount} 个单据 / ${p.entryCount} 笔工时</span>
                      </div>
                    </div>
                  `
                )
                .join('')}
            </div>
          `;
    } else if (activeTab === 'issues') {
      tabBodyHtml =
        data.byIssue.length === 0
          ? '<div class="rm-code">本周期内暂无按单据汇总工时</div>'
          : `
            <div style="display: flex; flex-direction: column; gap: 6px; max-height: 300px; overflow: auto" data-role="reconcile-issues-list">
              ${data.byIssue
                .map(
                  (item) => `
                    <div class="rm-card" style="padding: 8px 10px">
                      <div class="rm-toolbar-row" style="gap: 8px; flex-wrap: wrap">
                        <span><strong>${item.issueId > 0 ? `#${item.issueId}` : '无关联单据'}</strong> ${escapeHtml(item.issueSubject)}</span>
                        <span class="rm-badge" data-tone="doing">${item.totalHours}h</span>
                      </div>
                      <div style="font-size: 12px; color: var(--rm-text-secondary); margin-top: 4px">
                        项目：${escapeHtml(item.projectName)}${
                          item.activities.length > 0 ? ` | 活动：${escapeHtml(item.activities.join(' / '))}` : ''
                        }
                      </div>
                      ${
                        item.commentsSummary.length > 0
                          ? `<div style="font-size: 12px; margin-top: 4px">说明：${escapeHtml(item.commentsSummary.join('；'))}</div>`
                          : ''
                      }
                    </div>
                  `
                )
                .join('')}
            </div>
          `;
    } else {
      const draftReady = Boolean(
        !m.reportLoading && !m.hasUnappliedEdits && m.reportDraft && m.reportDraft.format === activeFormat
      );
      const draftText = m.reportLoading
        ? '正在生成只读周报草稿...'
        : m.hasUnappliedEdits
          ? '筛选条件已修改，请先点击「刷新对账」同步结果后再生成草稿'
          : draftReady
            ? m.reportDraft.content
            : '请选择导出格式生成只读草稿';
      tabBodyHtml = `
        <div style="display: flex; flex-direction: column; gap: 8px" data-role="reconcile-draft-panel">
          <div class="rm-toolbar-row" style="flex-wrap: wrap; gap: 6px">
            <div class="rm-group" style="flex-wrap: wrap">
              <button type="button" class="rm-btn ${activeFormat === 'markdown' ? 'rm-btn-active' : ''}" data-action="reconcile-format" data-format="markdown">Markdown 草稿</button>
              <button type="button" class="rm-btn ${activeFormat === 'csv' ? 'rm-btn-active' : ''}" data-action="reconcile-format" data-format="csv">CSV 表格</button>
              <button type="button" class="rm-btn ${activeFormat === 'json' ? 'rm-btn-active' : ''}" data-action="reconcile-format" data-format="json">JSON 数据</button>
            </div>
            <div class="rm-group" style="flex-wrap: wrap">
              <button type="button" class="rm-btn" data-action="copy-report-draft" ${draftReady ? '' : 'disabled'}>复制草稿</button>
              <button type="button" class="rm-btn rm-btn-primary" data-action="download-report-draft" ${draftReady ? '' : 'disabled'}>下载文件</button>
            </div>
          </div>
          ${
            m.draftNotice
              ? `<div class="rm-banner-bar" role="status">${escapeHtml(m.draftNotice)}</div>`
              : ''
          }
          <textarea class="rm-textarea" readonly data-role="reconcile-draft-output" style="min-height: 220px; font-family: monospace; font-size: 12px">${escapeHtml(draftText)}</textarea>
        </div>
      `;
    }
  }

  return `
    <div class="rm-modal-backdrop" role="presentation" data-action="close-modal">
      <div class="rm-modal" role="dialog" aria-modal="true" aria-labelledby="rm-reconcile-title" data-role="active-modal" style="max-width: 760px; width: 92vw">
        <div class="rm-toolbar-row">
          <h2 id="rm-reconcile-title" style="margin: 0; font-size: 16px">周期工时对账与周报草稿（只读）</h2>
          <button type="button" class="rm-btn" data-action="close-modal">关闭</button>
        </div>

        <div class="rm-group" style="flex-wrap: wrap; gap: 6px; align-items: center">
          <button type="button" class="rm-btn ${preset === 'this_week' ? 'rm-btn-active' : ''}" data-action="reconcile-preset" data-preset="this_week">本周</button>
          <button type="button" class="rm-btn ${preset === 'last_week' ? 'rm-btn-active' : ''}" data-action="reconcile-preset" data-preset="last_week">上周</button>
          <button type="button" class="rm-btn ${preset === 'custom' ? 'rm-btn-active' : ''}" data-action="reconcile-preset" data-preset="custom">自定义区间</button>
          <span style="font-size: 12px; color: var(--rm-text-secondary)">周起始：</span>
          <button type="button" class="rm-btn ${weekStartDay === 1 ? 'rm-btn-active' : ''}" data-action="reconcile-week-start" data-week-start="1">周一</button>
          <button type="button" class="rm-btn ${weekStartDay === 0 ? 'rm-btn-active' : ''}" data-action="reconcile-week-start" data-week-start="0">周日</button>
          <span style="font-size: 12px; color: var(--rm-text-secondary)">日基线(h)：</span>
          <input type="number" step="0.5" min="0.5" max="24" class="rm-input" style="width: 72px" data-role="reconcile-baseline-input" value="${escapeHtml(m.dailyBaselineHours || '')}" placeholder="默认" aria-label="每日工时基线" />
          ${
            preset === 'custom'
              ? `
                <input type="date" class="rm-input" data-role="reconcile-from-input" value="${escapeHtml(m.from || '')}" aria-label="开始日期" />
                <input type="date" class="rm-input" data-role="reconcile-to-input" value="${escapeHtml(m.to || '')}" aria-label="结束日期" />
              `
              : ''
          }
          <button type="button" class="rm-btn rm-btn-primary" data-action="reconcile-apply-query">刷新对账</button>
        </div>

        ${unappliedHintHtml}
        ${summaryHtml}
        ${anomaliesHtml}

        <div class="rm-group" role="tablist" aria-label="周期对账维度" style="flex-wrap: wrap">
          <button type="button" role="tab" class="rm-btn ${activeTab === 'days' ? 'rm-btn-active' : ''}" aria-selected="${activeTab === 'days'}" data-action="reconcile-tab" data-tab="days">按日对账</button>
          <button type="button" role="tab" class="rm-btn ${activeTab === 'projects' ? 'rm-btn-active' : ''}" aria-selected="${activeTab === 'projects'}" data-action="reconcile-tab" data-tab="projects">按项目</button>
          <button type="button" role="tab" class="rm-btn ${activeTab === 'issues' ? 'rm-btn-active' : ''}" aria-selected="${activeTab === 'issues'}" data-action="reconcile-tab" data-tab="issues">按单据</button>
          <button type="button" role="tab" class="rm-btn ${activeTab === 'draft' ? 'rm-btn-active' : ''}" aria-selected="${activeTab === 'draft'}" data-action="reconcile-tab" data-tab="draft">周报草稿</button>
        </div>

        ${tabBodyHtml}
      </div>
    </div>
  `;
}

export function abortPendingReconcileRequest(wb) {
  if (wb._reconcileAbortController) {
    try {
      wb._reconcileAbortController.abort();
    } catch {
      // ignore
    }
    wb._reconcileAbortController = null;
  }
}

export async function fetchReconcileDataFlow(wb) {
  const m = wb.state.activeModal;
  if (!m || m.type !== 'reconcile') return;
  abortPendingReconcileRequest(wb);
  const seq = ++wb._reconcileSeq;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  wb._reconcileAbortController = controller;

  m.loading = true;
  m.reportLoading = false;
  m.reportDraft = null;
  m.error = '';
  m.draftNotice = '';
  wb._renderModalRegion();

  try {
    const reqPreset = m.preset;
    const reqFrom = reqPreset === 'custom' ? m.from : '';
    const reqTo = reqPreset === 'custom' ? m.to : '';
    const reqWeekStart = m.weekStartDay;
    const reqBaseline = m.dailyBaselineHours || undefined;
    const res = await wb.api.reconcileTimesheetPeriod({
      preset: reqPreset,
      from: reqFrom,
      to: reqTo,
      weekStartDay: reqWeekStart,
      dailyBaselineHours: reqBaseline,
      signal: controller?.signal,
    });
    if (wb._reconcileSeq !== seq || wb.state.activeModal?.type !== 'reconcile') return;
    m.loading = false;
    m.data = res;
    m.hasUnappliedEdits = false;
    if (res?.summary && Number.isInteger(Number(res.summary.weekStartDay))) {
      m.weekStartDay = Number(res.summary.weekStartDay);
    }
    if (res?.summary?.from && (m.preset !== 'custom' || !m.from)) m.from = res.summary.from;
    if (res?.summary?.to && (m.preset !== 'custom' || !m.to)) m.to = res.summary.to;
    m.appliedQuery = {
      preset: reqPreset,
      from: res?.summary?.from || reqFrom,
      to: res?.summary?.to || reqTo,
      weekStartDay: res?.summary?.weekStartDay ?? m.weekStartDay,
      dailyBaselineHours: reqBaseline,
    };
    m.reportDraft = null;
    wb._renderModalRegion();
    if (m.tab === 'draft') {
      await fetchReportDraftFlow(wb, m.format || 'markdown');
    }
  } catch (err) {
    if (err?.name === 'AbortError' || wb._reconcileSeq !== seq || wb.state.activeModal?.type !== 'reconcile') return;
    m.loading = false;
    m.reportLoading = false;
    m.data = null;
    m.appliedQuery = null;
    m.reportDraft = null;
    m.error = err?.payload?.message || err?.message || '周期工时对账加载失败';
    wb._renderModalRegion();
  }
}

export async function fetchReportDraftFlow(wb, format = 'markdown') {
  const m = wb.state.activeModal;
  if (!m || m.type !== 'reconcile') return;
  if (!m.appliedQuery || m.hasUnappliedEdits) {
    m.format = format;
    m.reportDraft = null;
    m.draftNotice = '筛选条件已修改，请先点击「刷新对账」同步结果后再导出草稿';
    wb._renderModalRegion();
    return;
  }
  abortPendingReconcileRequest(wb);
  const seq = ++wb._reconcileSeq;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  wb._reconcileAbortController = controller;

  m.format = format;
  m.reportDraft = null;
  m.reportLoading = true;
  m.draftNotice = '';
  wb._renderModalRegion();

  try {
    const q = m.appliedQuery;
    const draft = await wb.api.exportTimesheetReport({
      preset: q.preset,
      from: q.preset === 'custom' ? q.from : '',
      to: q.preset === 'custom' ? q.to : '',
      weekStartDay: q.weekStartDay,
      dailyBaselineHours: q.dailyBaselineHours,
      format,
      signal: controller?.signal,
    });
    if (wb._reconcileSeq !== seq || wb.state.activeModal?.type !== 'reconcile') return;
    m.reportLoading = false;
    m.reportDraft = draft;
    wb._renderModalRegion();
  } catch (err) {
    if (err?.name === 'AbortError' || wb._reconcileSeq !== seq || wb.state.activeModal?.type !== 'reconcile') return;
    m.reportLoading = false;
    m.reportDraft = null;
    m.draftNotice = err?.payload?.message || err?.message || '生成周报草稿失败';
    wb._renderModalRegion();
  }
}

export function openReconcileModalFlow(wb, triggerEl = null) {
  const defaultToday = wb.state.bootstrap?.activeDaySummary?.spentOn || '';
  wb.state.activeModal = {
    type: 'reconcile',
    preset: 'this_week',
    from: defaultToday,
    to: defaultToday,
    weekStartDay: null,
    dailyBaselineHours: '',
    tab: 'days',
    format: 'markdown',
    loading: true,
    reportLoading: false,
    hasUnappliedEdits: false,
    appliedQuery: null,
    error: '',
    draftNotice: '',
    data: null,
    reportDraft: null,
  };
  wb._renderModalRegion();
  const modalEl = wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="active-modal"]') : null;
  wb.overlayStack.push({
    id: 'modal-reconcile',
    containerEl: modalEl,
    getContainerEl: () => (wb.mountEl?.querySelector ? wb.mountEl.querySelector('[data-role="active-modal"]') : null),
    triggerEl,
    trapFocus: true,
    onClose: () => {
      abortPendingReconcileRequest(wb);
      wb.state.activeModal = null;
      wb._renderModalRegion();
    },
  });
  void fetchReconcileDataFlow(wb);
}

export async function copyReportDraftFlow(wb) {
  const m = wb.state.activeModal;
  if (!m || m.type !== 'reconcile' || m.reportLoading) return;
  if (m.hasUnappliedEdits || !m.reportDraft?.content || m.reportDraft.format !== (m.format || 'markdown')) {
    m.draftNotice = '筛选条件已修改或草稿未就绪，请先点击「刷新对账」并选择导出格式';
    wb._renderModalRegion();
    return;
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(m.reportDraft.content);
      m.draftNotice = `已复制 ${m.reportDraft.filename} 草稿内容到剪贴板`;
    } else {
      m.draftNotice = '当前浏览器环境不支持自动剪贴板写入，请全选下方文本框手动复制';
    }
  } catch {
    m.draftNotice = '剪贴板权限受限，请全选下方文本框手动复制';
  }
  wb._renderModalRegion();
}

export function downloadReportDraftFlow(wb) {
  const m = wb.state.activeModal;
  if (!m || m.type !== 'reconcile' || m.reportLoading) return;
  if (m.hasUnappliedEdits || !m.reportDraft?.content || m.reportDraft.format !== (m.format || 'markdown')) {
    m.draftNotice = '筛选条件已修改或草稿未就绪，请先点击「刷新对账」并选择导出格式';
    wb._renderModalRegion();
    return;
  }
  const doc = wb.mountEl?.ownerDocument || globalThis.document;
  if (!doc || typeof doc.createElement !== 'function' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    m.draftNotice = '当前运行环境不支持文件下载，请复制草稿内容保存';
    wb._renderModalRegion();
    return;
  }
  try {
    const blob = new Blob([m.reportDraft.content], { type: m.reportDraft.mimeType || 'text/plain; charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = objectUrl;
    a.download = m.reportDraft.filename || 'redmine-timesheet-report.md';
    a.style.display = 'none';
    doc.body?.appendChild?.(a);
    a.click();
    a.remove?.();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    m.draftNotice = `已触发本地只读草稿下载：${a.download}`;
  } catch {
    m.draftNotice = '触发下载失败，请复制草稿内容手动保存';
  }
  wb._renderModalRegion();
}
