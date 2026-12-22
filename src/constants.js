// Live-verified Scutech Redmine (DBackup / dbackup2, project_id=13) domain constants & UTC+8 helpers

export const DEFAULT_BASE_URL = 'https://redmine.scutech.com/redmine/';
export const DEFAULT_PROJECT_ID = 13;
export const DEFAULT_PROJECT_KEY = 'dbackup2';

/**
 * Live-verified statuses from Phase 0 probe (`2026-12-21`):
 * 1=New, 2=In Progress, 3=Resolved, 4=Feedback, 5=Closed, 17=On Hold
 */
export const SCUTECH_STATUS_CATALOG = Object.freeze([
  {
    id: 1,
    name: 'New',
    displayLabelZh: '新建',
    columnKey: 'todo',
    isClosed: false,
    isOnHold: false,
    aliases: ['new', '新建', '待处理', '未开始'],
  },
  {
    id: 2,
    name: 'In Progress',
    displayLabelZh: '进行中',
    columnKey: 'doing',
    isClosed: false,
    isOnHold: false,
    aliases: ['in progress', 'in_progress', 'inprogress', '进行中', '处理中', '开发中'],
  },
  {
    id: 3,
    name: 'Resolved',
    displayLabelZh: '已解决',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['resolved', '已解决', '待验证', '已修复'],
  },
  {
    id: 4,
    name: 'Feedback',
    displayLabelZh: '待反馈',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['feedback', '反馈', '待反馈', '需补充'],
  },
  {
    id: 5,
    name: 'Closed',
    displayLabelZh: '已关闭',
    columnKey: 'done',
    isClosed: true,
    isOnHold: false,
    aliases: ['closed', '已关闭', '关闭', '完成', '已完成'],
  },
  {
    id: 17,
    name: 'On Hold',
    displayLabelZh: '已挂起',
    columnKey: 'todo',
    isClosed: false,
    isOnHold: true,
    aliases: ['on hold', 'on_hold', 'onhold', '挂起', '已挂起', '暂停', '暂缓'],
  },
]);

export const EXTENDED_STATUS_SEMANTICS = Object.freeze([
  {
    name: 'Testable',
    displayLabelZh: '待测试',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['testable', '可提测', '待测试', '可测试'],
  },
  {
    name: 'Verified',
    displayLabelZh: '已验证',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['verified', '已验证', '验证通过'],
  },
  {
    name: 'Mergable',
    displayLabelZh: '待合入',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['mergable', 'mergeable', '可合入', '待合入', '可合并'],
  },
]);

const STATUS_BY_ID = new Map(SCUTECH_STATUS_CATALOG.map((s) => [s.id, s]));
const STATUS_BY_ALIAS = new Map();
for (const entry of SCUTECH_STATUS_CATALOG) {
  STATUS_BY_ALIAS.set(entry.name.toLowerCase(), entry);
  STATUS_BY_ALIAS.set(entry.displayLabelZh.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    STATUS_BY_ALIAS.set(alias.toLowerCase(), entry);
  }
}

const EXTENDED_STATUS_BY_NAME = new Map();
for (const entry of EXTENDED_STATUS_SEMANTICS) {
  EXTENDED_STATUS_BY_NAME.set(entry.name.toLowerCase(), entry);
  EXTENDED_STATUS_BY_NAME.set(entry.displayLabelZh.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    EXTENDED_STATUS_BY_NAME.set(alias.toLowerCase(), entry);
  }
}

export function toPublicStatusDto(meta) {
  return {
    id: Number(meta.id),
    name: String(meta.name || ''),
    displayLabelZh: String(meta.displayLabelZh || meta.name || ''),
    columnKey: meta.columnKey || 'todo',
    isClosed: Boolean(meta.isClosed),
    isOnHold: Boolean(meta.isOnHold),
  };
}

export function getStatusMetadataById(id, fallbackName = '', opts = {}) {
  const numericId = Number(id);
  const hasExplicitClosed = typeof opts?.isClosed === 'boolean';
  const found = STATUS_BY_ID.get(numericId);
  if (found) {
    const isClosed = hasExplicitClosed ? opts.isClosed : found.isClosed;
    return {
      id: found.id,
      name: fallbackName || found.name,
      displayLabelZh: found.displayLabelZh,
      columnKey: isClosed ? 'done' : found.columnKey,
      isClosed,
      isOnHold: found.isOnHold,
    };
  }
  const normalizedName = fallbackName ? String(fallbackName).trim().toLowerCase() : '';
  const byName = normalizedName ? STATUS_BY_ALIAS.get(normalizedName) : null;
  if (byName) {
    const isClosed = hasExplicitClosed ? opts.isClosed : byName.isClosed;
    return {
      id: Number.isFinite(numericId) && numericId > 0 ? numericId : byName.id,
      name: fallbackName || byName.name,
      displayLabelZh: byName.displayLabelZh,
      columnKey: isClosed ? 'done' : byName.columnKey,
      isClosed,
      isOnHold: byName.isOnHold,
    };
  }
  const byExtended = normalizedName ? EXTENDED_STATUS_BY_NAME.get(normalizedName) : null;
  if (byExtended) {
    const isClosed = hasExplicitClosed ? opts.isClosed : byExtended.isClosed;
    return {
      id: Number.isFinite(numericId) && numericId > 0 ? numericId : 0,
      name: fallbackName || byExtended.name,
      displayLabelZh: byExtended.displayLabelZh,
      columnKey: isClosed ? 'done' : byExtended.columnKey,
      isClosed,
      isOnHold: byExtended.isOnHold,
    };
  }
  const isClosed = hasExplicitClosed ? opts.isClosed : false;
  return {
    id: Number.isFinite(numericId) ? numericId : 0,
    name: fallbackName || `Status #${id}`,
    displayLabelZh: fallbackName || `状态 #${id}`,
    columnKey: isClosed ? 'done' : 'todo',
    isClosed,
    isOnHold: false,
  };
}

export function resolveStatusAlias(nameOrAlias) {
  if (typeof nameOrAlias !== 'string') return null;
  const normalized = nameOrAlias.trim().toLowerCase();
  if (!normalized) return null;
  return STATUS_BY_ALIAS.get(normalized) || null;
}

export function isIssueStatusResolvedOrClosed(statusId, statusName = '') {
  const num = Number(statusId);
  if (num === 3 || num === 5) return true;
  const resolved = resolveStatusAlias(statusName);
  return Boolean(resolved && (resolved.id === 3 || resolved.id === 5));
}

export const DBACKUP2_TRACKERS = Object.freeze([
  { id: 6, name: 'Task' },
  { id: 2, name: 'Feature' },
  { id: 5, name: 'Test' },
  { id: 1, name: 'Bug' },
  { id: 3, name: 'Support' },
  { id: 26, name: 'Change' },
]);

/**
 * Live-verified 15 time-entry activities on Scutech Redmine (`probe-scutech-instance` + `fill-timesheet`)
 */
export const VERIFIED_ACTIVITIES = Object.freeze([
  { id: 27, name: '后端编码' },
  { id: 9, name: '前端编码' },
  { id: 8, name: '概要设计' },
  { id: 32, name: '需求编写' },
  { id: 36, name: '缺陷根因分析' },
  { id: 29, name: '缺陷回归' },
  { id: 17, name: '测试用例执行' },
  { id: 22, name: '研发评审' },
  { id: 34, name: '技术预研' },
  { id: 41, name: '产研会议' },
  { id: 59, name: '公司会议/活动' },
  { id: 31, name: '综合管理' },
  { id: 43, name: '培训' },
  { id: 56, name: '专利撰写' },
  { id: 39, name: '请假' },
]);

const ACTIVITY_NAME_BY_ID = new Map(VERIFIED_ACTIVITIES.map((a) => [a.id, a.name]));

export function getActivityNameById(activityId, fallbackName = '') {
  if (fallbackName && String(fallbackName).trim()) return String(fallbackName).trim();
  return ACTIVITY_NAME_BY_ID.get(Number(activityId)) || `活动 #${activityId}`;
}

/**
 * Shared container issues from `fill-timesheet` skill
 */
export const CONTAINER_ISSUE_PRESETS = Object.freeze([
  { issueId: 157040, title: '技术预研日常池', activityId: 34, activityName: '技术预研', defaultHours: 1.0 },
  { issueId: 73110, title: '代码 Review 公共单', activityId: 22, activityName: '研发评审', defaultHours: 1.0 },
  { issueId: 80743, title: '产研会议（组会等）', activityId: 41, activityName: '产研会议', defaultHours: 1.0 },
  { issueId: 132842, title: '公司会议/活动', activityId: 59, activityName: '公司会议/活动', defaultHours: 1.0 },
  { issueId: 73261, title: '人事与综合管理', activityId: 31, activityName: '综合管理', defaultHours: 0.5 },
  { issueId: 66093, title: '技术与合规培训', activityId: 43, activityName: '培训', defaultHours: 1.0 },
  { issueId: 79279, title: '专利构思与撰写', activityId: 56, activityName: '专利撰写', defaultHours: 2.0 },
  { issueId: 66095, title: '请假登记专用单', activityId: 39, activityName: '请假', defaultHours: 4.0 },
]);

/**
 * Custom field catalog keyed strictly by numeric `cf.id` (immune to trailing spaces like `cf_146` `"Reopened 原因 "`)
 */
export const CUSTOM_FIELD_CATALOG = Object.freeze({
  56: { id: 56, key: 'cf_56', upstreamName: '分支名称', label: '分支名称', multiple: false },
  90: { id: 90, key: 'cf_90', upstreamName: '实际完成日期', label: '实际完成日期', multiple: false },
  106: { id: 106, key: 'cf_106', upstreamName: '指派给(多人)', label: '指派给(多人)', multiple: true },
  127: { id: 127, key: 'cf_127', upstreamName: '测试任务类型', label: '测试任务类型', multiple: false },
  137: { id: 137, key: 'cf_137', upstreamName: '进度说明', label: '进度说明', multiple: false },
  142: { id: 142, key: 'cf_142', upstreamName: '需求&设计评审时间', label: '需求&设计评审时间', multiple: false },
  143: { id: 143, key: 'cf_143', upstreamName: '测试方案评审时间', label: '测试方案评审时间', multiple: false },
  144: { id: 144, key: 'cf_144', upstreamName: '测试用例评审时间', label: '测试用例评审时间', multiple: false },
  146: { id: 146, key: 'cf_146', upstreamName: 'Reopened 原因 ', label: 'Reopened 原因', multiple: false },
});

const CF_BY_NORMALIZED_NAME = new Map();
for (const meta of Object.values(CUSTOM_FIELD_CATALOG)) {
  CF_BY_NORMALIZED_NAME.set(meta.upstreamName.trim().toLowerCase(), meta);
  CF_BY_NORMALIZED_NAME.set(meta.label.trim().toLowerCase(), meta);
  CF_BY_NORMALIZED_NAME.set(meta.key.toLowerCase(), meta);
}

export function resolveCustomFieldMetaByNameOrKey(rawToken) {
  if (!rawToken) return null;
  const trimmed = String(rawToken).trim().toLowerCase();
  return CF_BY_NORMALIZED_NAME.get(trimmed) || null;
}

export const SHANGHAI_OFFSET_MS = 8 * 3600_000;
const WEEKDAY_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/**
 * Deterministic UTC+8 (`Asia/Shanghai`, fixed +08:00 without DST) `YYYY-MM-DD` formatter.
 * Never relies on `Intl.DateTimeFormat('en-CA')`, which produces `MM/DD/YYYY` on `small-icu` Node builds.
 */
export function formatShanghaiDate(epochMs = Date.now()) {
  const shifted = new Date(epochMs + SHANGHAI_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

/**
 * Parses a strict `YYYY-MM-DD` string and returns `{ valid, weekdayIndex (0=Sun..6=Sat), weekdayLabel, utcMidnightMs }`.
 */
export function parseIsoDateStrict(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    return { valid: false, weekdayIndex: 0, weekdayLabel: '', utcMidnightMs: NaN };
  }
  const [yStr, mStr, dStr] = ymd.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const utcMs = Date.UTC(y, m - 1, d);
  const check = new Date(utcMs);
  if (
    Number.isNaN(utcMs) ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    return { valid: false, weekdayIndex: 0, weekdayLabel: '', utcMidnightMs: NaN };
  }
  const weekdayIndex = check.getUTCDay();
  return {
    valid: true,
    weekdayIndex,
    weekdayLabel: WEEKDAY_LABELS_ZH[weekdayIndex],
    utcMidnightMs: utcMs,
  };
}

export function enumerateDateRangeInclusive(fromYmd, toYmd, maxSpanDays = 31) {
  const start = parseIsoDateStrict(fromYmd);
  const end = parseIsoDateStrict(toYmd);
  if (!start.valid || !end.valid || end.utcMidnightMs < start.utcMidnightMs) {
    throw Object.assign(new Error(`非法日期区间: ${fromYmd} .. ${toYmd}`), {
      statusCode: 400,
      code: 'INVALID_DATE_RANGE',
    });
  }
  const spanDays = Math.round((end.utcMidnightMs - start.utcMidnightMs) / 86_400_000) + 1;
  if (spanDays > maxSpanDays) {
    throw Object.assign(new Error(`查询跨度 ${spanDays} 天超出上限 ${maxSpanDays} 天`), {
      statusCode: 400,
      code: 'DATE_RANGE_TOO_WIDE',
    });
  }
  const dates = [];
  for (let i = 0; i < spanDays; i += 1) {
    const ms = start.utcMidnightMs + i * 86_400_000;
    dates.push(new Date(ms).toISOString().slice(0, 10));
  }
  return dates;
}

export function scrubSecretFromText(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) {
      out = out.split(s).join('[REDACTED]');
      const jsonEscaped = JSON.stringify(s).slice(1, -1);
      if (jsonEscaped.length >= 4 && jsonEscaped !== s) {
        out = out.split(jsonEscaped).join('[REDACTED]');
      }
    }
  }
  return out;
}
