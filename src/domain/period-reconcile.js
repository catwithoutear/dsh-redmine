/**
 * Read-Only Period Timesheet Reconciliation & Weekly Report Draft Exporter (`src/domain/period-reconcile.js` — v0.2.7).
 *
 * Strictly decoupled from `v0.2.6` write paths (`CloseoutActionService`):
 * - Performs ZERO mutations against Redmine and NEVER sends external reports.
 * - Uses Profile/Config IANA timezone ONLY to resolve "today" and week boundaries via pure
 *   Gregorian calendar arithmetic (`shiftCalendarDate` / `computeWeekCalendarRange`), avoiding DST drift.
 * - Buckets Redmine `time_entry.spent_on` strictly by verbatim `YYYY-MM-DD` string — NEVER
 *   parsing `spent_on` as UTC midnight and converting to another timezone.
 * - Scopes queries to current user's numeric `user_id` (from `GET /users/current.json`) and
 *   auto-paginates beyond 100 entries across multiple projects.
 */
import {
  computeWeekCalendarRange,
  enumerateDateRangeInclusive,
  formatDateInTimezone,
  parseIsoDateStrict,
  shiftCalendarDate,
} from '../constants.js';
import { sanitizeUntrustedField } from '../untrusted-data.js';
import { DomainValidationError } from './transition-validator.js';

export const MAX_RECONCILE_SPAN_DAYS = 93;
export const SINGLE_ENTRY_EXCESSIVE_HOURS = 12;
export const VALID_RECONCILE_PRESETS = Object.freeze(['this_week', 'last_week', 'custom']);
export const VALID_REPORT_FORMATS = Object.freeze(['markdown', 'csv', 'json']);

const DAY_STATUS_LABELS_ZH = Object.freeze({
  ok: '达标',
  missing: '漏填日',
  under: '工时不足',
  over: '工时超额',
  off: '休息日',
});

function roundHours2(h) {
  const n = Number(h);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Math.sign(n) * Number.EPSILON) * 100) / 100;
}

function escapeMarkdownTableCell(val) {
  return sanitizeUntrustedField(String(val ?? ''), 500)
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

/**
 * RFC-4180 CSV cell serializer with spreadsheet formula-injection neutralization.
 * Prefixes cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` (even after leading spaces)
 * with a leading single quote (`'`) so untrusted Redmine comments cannot execute formulas.
 */
export function escapeCsvCell(val) {
  let str = String(val ?? '').replace(/\0/g, '');
  if (/^[\t\r]/.test(str) || /^\s*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export class PeriodTimesheetReconciler {
  /**
   * @param {{
   *   client: import('../adapters/redmine-client.js').RedmineClient,
   *   nowFn?: () => number,
   * }} deps
   */
  constructor(deps) {
    this.client = deps.client;
    this.nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : () => Date.now();
  }

  /**
   * Resolves validated reconciliation window `[from, to]` using pure calendar arithmetic.
   */
  resolvePeriodWindow({ preset = 'this_week', from = '', to = '', weekStartDay = undefined } = {}) {
    const normPreset = String(preset || 'this_week').trim().toLowerCase();
    if (!VALID_RECONCILE_PRESETS.includes(normPreset)) {
      throw new DomainValidationError(
        `非法的周期预设 preset: ${String(preset)}（仅支持 ${VALID_RECONCILE_PRESETS.join(' / ')}）`,
        { statusCode: 400, code: 'INVALID_PARAMS' }
      );
    }

    const defaultWeekStart = Number(this.client?.config?.dailyQuota?.weekStartDay ?? 1);
    const isOmitted =
      weekStartDay === undefined ||
      weekStartDay === null ||
      (typeof weekStartDay === 'string' && weekStartDay.trim() === '');
    const rawStart = isOmitted ? defaultWeekStart : weekStartDay;
    let resolvedWeekStart = NaN;
    if (typeof rawStart === 'number' && Number.isInteger(rawStart)) {
      resolvedWeekStart = rawStart;
    } else if (typeof rawStart === 'string' && /^[0-6]$/.test(rawStart.trim())) {
      resolvedWeekStart = Number(rawStart.trim());
    }
    if (!Number.isInteger(resolvedWeekStart) || resolvedWeekStart < 0 || resolvedWeekStart > 6) {
      throw new DomainValidationError(`非法的周起始日 weekStartDay: ${String(rawStart)}（必须为 0..6）`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    const timezone = this.client?.config?.timezone || 'UTC';
    const todayYmd = formatDateInTimezone(this.nowFn(), timezone);

    let resolvedFrom = '';
    let resolvedTo = '';
    if (normPreset === 'this_week') {
      const range = computeWeekCalendarRange({ anchorYmd: todayYmd, weekStartDay: resolvedWeekStart });
      resolvedFrom = range.from;
      resolvedTo = range.to;
    } else if (normPreset === 'last_week') {
      const thisWeek = computeWeekCalendarRange({ anchorYmd: todayYmd, weekStartDay: resolvedWeekStart });
      resolvedFrom = shiftCalendarDate(thisWeek.from, -7);
      resolvedTo = shiftCalendarDate(thisWeek.to, -7);
    } else {
      const fromStr = String(from || '').trim();
      const toStr = String(to || '').trim();
      if (!parseIsoDateStrict(fromStr).valid || !parseIsoDateStrict(toStr).valid) {
        throw new DomainValidationError('自定义区间必须提供合法的 from 和 to 日期（YYYY-MM-DD）', {
          statusCode: 400,
          code: 'INVALID_DATE_RANGE',
        });
      }
      resolvedFrom = fromStr;
      resolvedTo = toStr;
    }

    let dates;
    try {
      dates = enumerateDateRangeInclusive(resolvedFrom, resolvedTo, MAX_RECONCILE_SPAN_DAYS);
    } catch (err) {
      throw new DomainValidationError(err?.message || '非法日期区间', {
        statusCode: err?.statusCode || 400,
        code: err?.code || 'INVALID_DATE_RANGE',
      });
    }

    return {
      preset: normPreset,
      from: resolvedFrom,
      to: resolvedTo,
      dates,
      spanDays: dates.length,
      weekStartDay: resolvedWeekStart,
      timezone,
      todayYmd,
    };
  }

  /**
   * Computes daily baseline quota hours for a calendar date `ymd`, honoring optional ad-hoc
   * `dailyBaselineHours` override (weekdays) and configured `quotaOverrides[ymd]`.
   */
  resolveDailyQuotaHours(ymd, { dailyBaselineHours = null } = {}) {
    const quotaCfg = this.client?.config?.dailyQuota || {};
    const overrides = quotaCfg.quotaOverrides || {};
    if (Object.prototype.hasOwnProperty.call(overrides, ymd)) {
      return roundHours2(Number(overrides[ymd]));
    }
    const parsed = parseIsoDateStrict(ymd);
    if (!parsed.valid) return 0;
    const wd = parsed.weekdayIndex; // 0=Sun..6=Sat
    if (wd === 0 || wd === 6) {
      return roundHours2(quotaCfg.weekendHours ?? 0);
    }
    if (dailyBaselineHours !== null) {
      return roundHours2(dailyBaselineHours);
    }
    if (wd >= 1 && wd <= 4) {
      return roundHours2(quotaCfg.monToThuHours ?? 8.0);
    }
    return roundHours2(quotaCfg.fridayHours ?? 8.0);
  }

  /**
   * Executes a purely read-only personal period timesheet reconciliation across one or all projects.
   */
  async reconcilePeriod({
    preset = 'this_week',
    from = '',
    to = '',
    weekStartDay = undefined,
    dailyBaselineHours = undefined,
    project = null,
    maxPages = 20,
  } = {}) {
    let parsedBaseline = null;
    if (dailyBaselineHours !== undefined && dailyBaselineHours !== null && String(dailyBaselineHours).trim() !== '') {
      const n = Number(dailyBaselineHours);
      const rounded = roundHours2(n);
      if (typeof dailyBaselineHours === 'boolean' || !Number.isFinite(n) || rounded < 0.01 || n > 24) {
        throw new DomainValidationError(
          `非法的每日工时基线 dailyBaselineHours: ${String(dailyBaselineHours)}（必须为 [0.01, 24] 内的数值）`,
          { statusCode: 400, code: 'INVALID_PARAMS' }
        );
      }
      parsedBaseline = rounded;
    }

    const window = this.resolvePeriodWindow({ preset, from, to, weekStartDay });
    const periodData = await this.client.listMyPeriodTimeEntries(window.from, window.to, {
      project,
      maxPages,
    });

    // Strict literal `spent_on` bucketing — NEVER parse `spent_on` through Date + timezone!
    const dateSet = new Set(window.dates);
    const inRangeEntries = periodData.entries.filter(
      (e) => parseIsoDateStrict(e.spentOn).valid && dateSet.has(e.spentOn)
    );

    // Best-effort batched issue subject/status hydration in chunks of 50 (non-fatal for private/deleted issues)
    const uniqueIssueIds = [...new Set(inRangeEntries.map((e) => e.issueId).filter((id) => id > 0))];
    const issueMetaById = new Map();
    for (let i = 0; i < uniqueIssueIds.length; i += 50) {
      const chunk = uniqueIssueIds.slice(i, i + 50);
      const rawIssues = await this.client.fetchIssuesByIds(chunk).catch(() => []);
      for (const raw of Array.isArray(rawIssues) ? rawIssues : []) {
        const iid = Number(raw?.id || 0);
        if (!iid) continue;
        const summary = this.client.mapRawIssueToSummary(raw, periodData.currentUser.id);
        issueMetaById.set(iid, {
          subject: sanitizeUntrustedField(summary.subject || `#${iid}`, 240),
          statusName: sanitizeUntrustedField(summary.status?.name || '', 64),
          statusLabelZh: sanitizeUntrustedField(summary.status?.displayLabelZh || '', 64),
          projectId: summary.projectId || Number(raw?.project?.id || 0),
          projectName: sanitizeUntrustedField(summary.projectName || raw?.project?.name || '', 120),
        });
      }
    }

    const entriesByDate = new Map(window.dates.map((d) => [d, []]));
    const enrichedEntries = inRangeEntries
      .map((e) => {
        const meta = e.issueId > 0 ? issueMetaById.get(e.issueId) : null;
        const resolvedProjectId = e.projectId || meta?.projectId || 0;
        const explicitProjectName = e.projectName || meta?.projectName || '';
        const resolvedProjectName = sanitizeUntrustedField(
          explicitProjectName || (resolvedProjectId > 0 ? `项目 #${resolvedProjectId}` : '未归属项目'),
          120
        );
        return {
          id: e.id,
          spentOn: e.spentOn,
          projectId: resolvedProjectId,
          projectName: resolvedProjectName,
          _hasExplicitProjectName: Boolean(explicitProjectName),
          issueId: e.issueId,
          issueSubject: e.issueId > 0 ? meta?.subject || `单据 #${e.issueId}` : '无关联单据',
          issueStatusName: meta?.statusName || '',
          issueStatusLabelZh: meta?.statusLabelZh || '',
          activityId: e.activityId,
          activityName: sanitizeUntrustedField(e.activityName || `活动 #${e.activityId}`, 80),
          hours: roundHours2(e.hours),
          comments: sanitizeUntrustedField(e.comments || '', 500),
        };
      })
      .sort((a, b) => a.spentOn.localeCompare(b.spentOn) || a.id - b.id);

    // Aggregate by project (prefer real projectName if any entry for the project carried one)
    const bestProjectNameById = new Map();
    for (const entry of enrichedEntries) {
      if (entry._hasExplicitProjectName && !bestProjectNameById.has(entry.projectId)) {
        bestProjectNameById.set(entry.projectId, entry.projectName);
      }
    }
    for (const entry of enrichedEntries) {
      const better = bestProjectNameById.get(entry.projectId);
      if (better) entry.projectName = better;
      delete entry._hasExplicitProjectName;
      entriesByDate.get(entry.spentOn).push(entry);
    }

    const anomalies = [];
    let totalLoggedHours = 0;
    let totalQuotaHours = 0;
    let totalGapHours = 0;
    let totalOvertimeHours = 0;
    let missingDaysCount = 0;
    let underQuotaDaysCount = 0;
    let overQuotaDaysCount = 0;

    const days = window.dates.map((ymd) => {
      const parsed = parseIsoDateStrict(ymd);
      const quotaHours = this.resolveDailyQuotaHours(ymd, { dailyBaselineHours: parsedBaseline });
      const dayEntries = entriesByDate.get(ymd) || [];
      const loggedHours = roundHours2(dayEntries.reduce((acc, item) => acc + item.hours, 0));
      const gapHours = roundHours2(Math.max(0, quotaHours - loggedHours));
      const overtimeHours = roundHours2(Math.max(0, loggedHours - quotaHours));

      const dayAnomalies = [];
      let status = 'ok';
      if (quotaHours === 0 && loggedHours === 0) {
        status = 'off';
      } else if (quotaHours > 0 && loggedHours === 0) {
        status = 'missing';
        missingDaysCount += 1;
        dayAnomalies.push({
          kind: 'missing_day',
          severity: 'warning',
          spentOn: ymd,
          quotaHours,
          loggedHours: 0,
          message: `${ymd}（${parsed.weekdayLabel}）漏填工时，当日基线 ${quotaHours}h`,
        });
      } else if (quotaHours > 0 && loggedHours < quotaHours - 1e-6) {
        status = 'under';
        underQuotaDaysCount += 1;
        dayAnomalies.push({
          kind: 'under_quota',
          severity: 'warning',
          spentOn: ymd,
          quotaHours,
          loggedHours,
          gapHours,
          message: `${ymd}（${parsed.weekdayLabel}）工时不足：已填 ${loggedHours}h，低于基线 ${quotaHours}h（缺口 ${gapHours}h）`,
        });
      } else if (loggedHours > quotaHours + 1e-6) {
        status = 'over';
        overQuotaDaysCount += 1;
        dayAnomalies.push({
          kind: 'over_quota',
          severity: 'info',
          spentOn: ymd,
          quotaHours,
          loggedHours,
          overtimeHours,
          message:
            quotaHours === 0
              ? `${ymd}（${parsed.weekdayLabel}）休息日填报工时 ${loggedHours}h`
              : `${ymd}（${parsed.weekdayLabel}）工时超额：已填 ${loggedHours}h，超出基线 ${quotaHours}h（+${overtimeHours}h）`,
        });
      }

      for (const entry of dayEntries) {
        if (entry.hours <= 0 || entry.hours > SINGLE_ENTRY_EXCESSIVE_HOURS) {
          dayAnomalies.push({
            kind: 'single_entry_excessive',
            severity: 'warning',
            spentOn: ymd,
            timeEntryId: entry.id,
            issueId: entry.issueId,
            hours: entry.hours,
            message: `${ymd} 工时记录 #${entry.id} 单笔小时数异常（${entry.hours}h）`,
          });
        }
        if (entry.issueId <= 0) {
          dayAnomalies.push({
            kind: 'unlinked_entry',
            severity: 'info',
            spentOn: ymd,
            timeEntryId: entry.id,
            hours: entry.hours,
            message: `${ymd} 工时记录 #${entry.id}（${entry.hours}h）未关联具体单据`,
          });
        }
      }

      for (const a of dayAnomalies) anomalies.push(a);

      totalLoggedHours = roundHours2(totalLoggedHours + loggedHours);
      totalQuotaHours = roundHours2(totalQuotaHours + quotaHours);
      totalGapHours = roundHours2(totalGapHours + gapHours);
      totalOvertimeHours = roundHours2(totalOvertimeHours + overtimeHours);

      return {
        spentOn: ymd,
        weekdayIndex: parsed.weekdayIndex,
        weekdayLabel: parsed.weekdayLabel,
        quotaHours,
        loggedHours,
        gapHours,
        overtimeHours,
        status,
        statusLabelZh: DAY_STATUS_LABELS_ZH[status] || status,
        anomalies: dayAnomalies,
        entries: dayEntries,
      };
    });

    // Aggregate by project (supports multi-project mixed hours)
    const projMap = new Map();
    for (const entry of enrichedEntries) {
      const key = entry.projectId;
      let bucket = projMap.get(key);
      if (!bucket) {
        bucket = {
          projectId: entry.projectId,
          projectName: entry.projectName,
          totalHours: 0,
          entryCount: 0,
          issueIds: new Set(),
        };
        projMap.set(key, bucket);
      }
      bucket.totalHours = roundHours2(bucket.totalHours + entry.hours);
      bucket.entryCount += 1;
      if (entry.issueId > 0) bucket.issueIds.add(entry.issueId);
    }
    const byProject = [...projMap.values()]
      .map((p) => ({
        projectId: p.projectId,
        projectName: p.projectName,
        totalHours: p.totalHours,
        entryCount: p.entryCount,
        issueCount: p.issueIds.size,
        sharePercent: totalLoggedHours > 0 ? roundHours2((p.totalHours / totalLoggedHours) * 100) : 0,
      }))
      .sort((a, b) => b.totalHours - a.totalHours || a.projectId - b.projectId);

    // Aggregate by issue
    const issueMap = new Map();
    for (const entry of enrichedEntries) {
      const key = `${entry.projectId}:${entry.issueId}`;
      let bucket = issueMap.get(key);
      if (!bucket) {
        bucket = {
          issueId: entry.issueId,
          issueSubject: entry.issueSubject,
          projectId: entry.projectId,
          projectName: entry.projectName,
          statusName: entry.issueStatusName,
          statusLabelZh: entry.issueStatusLabelZh,
          totalHours: 0,
          entryCount: 0,
          activities: new Set(),
          dates: new Set(),
          comments: [],
          commentSet: new Set(),
        };
        issueMap.set(key, bucket);
      }
      bucket.totalHours = roundHours2(bucket.totalHours + entry.hours);
      bucket.entryCount += 1;
      if (entry.activityName) bucket.activities.add(entry.activityName);
      bucket.dates.add(entry.spentOn);
      const trimmedComment = entry.comments.trim();
      if (trimmedComment && !bucket.commentSet.has(trimmedComment) && bucket.comments.length < 8) {
        bucket.commentSet.add(trimmedComment);
        bucket.comments.push(trimmedComment);
      }
    }
    const byIssue = [...issueMap.values()]
      .map((x) => ({
        issueId: x.issueId,
        issueSubject: x.issueSubject,
        projectId: x.projectId,
        projectName: x.projectName,
        statusName: x.statusName,
        statusLabelZh: x.statusLabelZh,
        totalHours: x.totalHours,
        entryCount: x.entryCount,
        activities: [...x.activities],
        dates: [...x.dates].sort(),
        commentsSummary: x.comments,
      }))
      .sort((a, b) => b.totalHours - a.totalHours || a.issueId - b.issueId);

    return {
      summary: {
        preset: window.preset,
        from: window.from,
        to: window.to,
        spanDays: window.spanDays,
        timezone: window.timezone,
        todayYmd: window.todayYmd,
        weekStartDay: window.weekStartDay,
        dailyBaselineHours: parsedBaseline,
        userId: periodData.currentUser.id,
        userName: sanitizeUntrustedField(periodData.currentUser.name, 120),
        projectFilter: periodData.projectFilter
          ? {
              id: periodData.projectFilter.id,
              ref: periodData.projectFilter.ref,
              identifier: periodData.projectFilter.identifier,
            }
          : null,
        totalLoggedHours,
        totalQuotaHours,
        totalGapHours,
        totalOvertimeHours,
        entryCount: enrichedEntries.length,
        projectCount: byProject.length,
        issueCount: byIssue.filter((x) => x.issueId > 0).length,
        missingDaysCount,
        underQuotaDaysCount,
        overQuotaDaysCount,
        anomalyCount: anomalies.length,
        pagesFetched: periodData.pagesFetched,
        readOnly: true,
      },
      days,
      byProject,
      byIssue,
      anomalies,
    };
  }

  /**
   * Builds a strictly read-only weekly/period report draft in Markdown, CSV, or JSON format.
   */
  async exportReportDraft(opts = {}) {
    const format = String(opts.format || 'markdown').trim().toLowerCase();
    if (!VALID_REPORT_FORMATS.includes(format)) {
      throw new DomainValidationError(
        `不支持的导出格式 format: ${String(opts.format)}（仅支持 ${VALID_REPORT_FORMATS.join(' / ')}）`,
        { statusCode: 400, code: 'INVALID_PARAMS' }
      );
    }
    const reconciliation = await this.reconcilePeriod(opts);
    return renderPeriodReportDraft(reconciliation, format, { nowIso: new Date(this.nowFn()).toISOString() });
  }
}

/**
 * Pure read-only formatter turning a period reconciliation object into Markdown, CSV, or JSON draft.
 */
export function renderPeriodReportDraft(reconciliation, format = 'markdown', { nowIso = new Date().toISOString() } = {}) {
  const normFormat = String(format || 'markdown').trim().toLowerCase();
  if (!VALID_REPORT_FORMATS.includes(normFormat)) {
    throw new DomainValidationError(
      `不支持的导出格式 format: ${String(format)}（仅支持 ${VALID_REPORT_FORMATS.join(' / ')}）`,
      { statusCode: 400, code: 'INVALID_PARAMS' }
    );
  }

  const s = reconciliation.summary;
  const baseFilename = `redmine-timesheet-${s.from}-to-${s.to}`;

  if (normFormat === 'json') {
    const payload = {
      schemaVersion: 1,
      readOnlyDraft: true,
      generatedAtUtc: nowIso,
      summary: reconciliation.summary,
      anomalies: reconciliation.anomalies,
      byProject: reconciliation.byProject,
      byIssue: reconciliation.byIssue,
      days: reconciliation.days,
    };
    return {
      format: 'json',
      filename: `${baseFilename}.json`,
      mimeType: 'application/json; charset=utf-8',
      content: `${JSON.stringify(payload, null, 2)}\n`,
      summary: reconciliation.summary,
    };
  }

  if (normFormat === 'csv') {
    const headers = [
      'spent_on',
      'weekday',
      'project_id',
      'project_name',
      'issue_id',
      'issue_subject',
      'activity',
      'hours',
      'comments',
      'day_quota_hours',
      'day_logged_hours',
      'day_status',
    ];
    const lines = [headers.join(',')];
    for (const day of reconciliation.days) {
      if (day.entries.length === 0) {
        if (day.status === 'missing') {
          lines.push(
            [
              day.spentOn,
              day.weekdayLabel,
              '',
              '',
              '',
              '',
              '',
              '0',
              '',
              String(day.quotaHours),
              String(day.loggedHours),
              day.statusLabelZh,
            ]
              .map(escapeCsvCell)
              .join(',')
          );
        }
        continue;
      }
      for (const entry of day.entries) {
        lines.push(
          [
            entry.spentOn,
            day.weekdayLabel,
            entry.projectId > 0 ? String(entry.projectId) : '',
            entry.projectName,
            entry.issueId > 0 ? String(entry.issueId) : '',
            entry.issueSubject,
            entry.activityName,
            String(entry.hours),
            entry.comments,
            String(day.quotaHours),
            String(day.loggedHours),
            day.statusLabelZh,
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      }
    }
    return {
      format: 'csv',
      filename: `${baseFilename}.csv`,
      mimeType: 'text/csv; charset=utf-8',
      content: `${lines.join('\r\n')}\r\n`,
      summary: reconciliation.summary,
    };
  }

  // Default: Markdown weekly report draft
  const md = [];
  md.push(`# Redmine 周期工时对账与周报草稿（${s.from} 至 ${s.to}）`);
  md.push('');
  md.push(
    `> 只读草稿声明：本报告仅基于当前用户（${escapeMarkdownTableCell(s.userName)}，ID ${s.userId}）已登记的 Redmine 工时只读汇总生成，未修改任何工时记录，亦未自动外发。统计时区参考：${s.timezone}（单条工时严格按原始 \`spent_on\` 日历日分桶）。`
  );
  md.push('');
  md.push('## 一、周期汇总');
  md.push('');
  md.push(`- 统计区间：${s.from} 至 ${s.to}（共 ${s.spanDays} 天）`);
  md.push(`- 实际已填工时：**${s.totalLoggedHours}h** / 基线定额 **${s.totalQuotaHours}h**`);
  md.push(`- 缺口工时：${s.totalGapHours}h | 超额工时：${s.totalOvertimeHours}h`);
  md.push(`- 涉及项目：${s.projectCount} 个 | 涉及单据：${s.issueCount} 个 | 工时笔数：${s.entryCount} 笔`);
  md.push(
    `- 异常提示：漏填日 ${s.missingDaysCount} 天、工时不足 ${s.underQuotaDaysCount} 天、工时超额 ${s.overQuotaDaysCount} 天（异常总计 ${s.anomalyCount} 项）`
  );
  md.push('');

  md.push('## 二、按项目工时分布');
  md.push('');
  if (reconciliation.byProject.length === 0) {
    md.push('本周期内暂无已登记工时。');
  } else {
    md.push('| 项目 | 合计工时 | 占比 | 单据数 | 笔数 |');
    md.push('| --- | ---: | ---: | ---: | ---: |');
    for (const p of reconciliation.byProject) {
      md.push(
        `| ${escapeMarkdownTableCell(p.projectName)} | ${p.totalHours}h | ${p.sharePercent}% | ${p.issueCount} | ${p.entryCount} |`
      );
    }
  }
  md.push('');

  md.push('## 三、按单据工作明细');
  md.push('');
  if (reconciliation.byIssue.length === 0) {
    md.push('本周期内暂无按单据汇总项。');
  } else {
    for (const item of reconciliation.byIssue) {
      const idTag = item.issueId > 0 ? `#${item.issueId}` : '无关联单据';
      const statusPart = item.statusLabelZh ? ` [${escapeMarkdownTableCell(item.statusLabelZh)}]` : '';
      const actPart = item.activities.length > 0 ? `（${item.activities.map(escapeMarkdownTableCell).join(' / ')}）` : '';
      md.push(
        `- **${idTag}** ${escapeMarkdownTableCell(item.issueSubject)}${statusPart} — **${item.totalHours}h** [${escapeMarkdownTableCell(item.projectName)}]${actPart}`
      );
      if (item.commentsSummary.length > 0) {
        md.push(`  - 进展摘要：${item.commentsSummary.map(escapeMarkdownTableCell).join('；')}`);
      }
    }
  }
  md.push('');

  md.push('## 四、每日工时对账');
  md.push('');
  md.push('| 日期 | 星期 | 已填工时 | 基线定额 | 缺口 | 超额 | 状态 |');
  md.push('| --- | --- | ---: | ---: | ---: | ---: | --- |');
  for (const d of reconciliation.days) {
    md.push(
      `| ${d.spentOn} | ${d.weekdayLabel} | ${d.loggedHours}h | ${d.quotaHours}h | ${d.gapHours}h | ${d.overtimeHours}h | ${d.statusLabelZh} |`
    );
  }
  md.push('');

  if (reconciliation.anomalies.length > 0) {
    md.push('## 五、漏填与异常工时提醒');
    md.push('');
    for (const a of reconciliation.anomalies) {
      md.push(`- ${escapeMarkdownTableCell(a.message)}`);
    }
    md.push('');
  }

  return {
    format: 'markdown',
    filename: `${baseFilename}.md`,
    mimeType: 'text/markdown; charset=utf-8',
    content: `${md.join('\n')}\n`,
    summary: reconciliation.summary,
  };
}
