// Generic Redmine standard status semantics, IANA timezone date utilities & secret scrubbing

export const DEFAULT_BASE_URL = '';
export const DEFAULT_PROJECT_ID = 0;
export const DEFAULT_PROJECT_KEY = '';

/**
 * Generic Redmine status semantics matched by normalized name (works across arbitrary instance status IDs).
 * Standard Redmine default numeric IDs (1..5) are used only as last-resort fallback when `/issue_statuses.json` is unreachable.
 */
export const STANDARD_STATUS_SEMANTICS = Object.freeze([
  {
    fallbackId: 1,
    name: 'New',
    displayLabelZh: '新建',
    columnKey: 'todo',
    isClosed: false,
    isOnHold: false,
    aliases: ['new', '新建', '待处理', '未开始', 'open'],
  },
  {
    fallbackId: 2,
    name: 'In Progress',
    displayLabelZh: '进行中',
    columnKey: 'doing',
    isClosed: false,
    isOnHold: false,
    aliases: ['in progress', 'in_progress', 'inprogress', '进行中', '处理中', '开发中'],
  },
  {
    fallbackId: 3,
    name: 'Resolved',
    displayLabelZh: '已解决',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['resolved', '已解决', '待验证', '已修复'],
  },
  {
    fallbackId: 4,
    name: 'Feedback',
    displayLabelZh: '待反馈',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['feedback', '反馈', '待反馈', '需补充'],
  },
  {
    fallbackId: 5,
    name: 'Closed',
    displayLabelZh: '已关闭',
    columnKey: 'done',
    isClosed: true,
    isOnHold: false,
    aliases: ['closed', '已关闭', '关闭', '完成', '已完成'],
  },
  {
    fallbackId: 6,
    name: 'Rejected',
    displayLabelZh: '已拒绝',
    columnKey: 'done',
    isClosed: true,
    isOnHold: false,
    aliases: ['rejected', '已拒绝', '拒绝', '无效'],
  },
  {
    fallbackId: 0,
    name: 'On Hold',
    displayLabelZh: '已挂起',
    columnKey: 'todo',
    isClosed: false,
    isOnHold: true,
    aliases: ['on hold', 'on_hold', 'onhold', '挂起', '已挂起', '暂停', '暂缓'],
  },
  {
    fallbackId: 0,
    name: 'Testable',
    displayLabelZh: '待测试',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['testable', '可提测', '待测试', '可测试'],
  },
  {
    fallbackId: 0,
    name: 'Verified',
    displayLabelZh: '已验证',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['verified', '已验证', '验证通过'],
  },
  {
    fallbackId: 0,
    name: 'Mergable',
    displayLabelZh: '待合入',
    columnKey: 'review',
    isClosed: false,
    isOnHold: false,
    aliases: ['mergable', 'mergeable', '可合入', '待合入', '可合并'],
  },
]);

export const DEFAULT_STANDARD_STATUS_CATALOG = Object.freeze(
  STANDARD_STATUS_SEMANTICS.filter((s) => s.fallbackId >= 1 && s.fallbackId <= 6).map((s) =>
    Object.freeze({
      id: s.fallbackId,
      name: s.name,
      displayLabelZh: s.displayLabelZh,
      columnKey: s.columnKey,
      isClosed: s.isClosed,
      isOnHold: s.isOnHold,
      aliases: s.aliases,
    })
  )
);

const STATUS_BY_FALLBACK_ID = new Map(DEFAULT_STANDARD_STATUS_CATALOG.map((s) => [s.id, s]));
const STATUS_BY_ALIAS = new Map();
for (const entry of STANDARD_STATUS_SEMANTICS) {
  STATUS_BY_ALIAS.set(entry.name.toLowerCase(), entry);
  STATUS_BY_ALIAS.set(entry.displayLabelZh.toLowerCase(), entry);
  for (const alias of entry.aliases) {
    STATUS_BY_ALIAS.set(alias.toLowerCase(), entry);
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
  const normalizedName = fallbackName ? String(fallbackName).trim().toLowerCase() : '';
  const catalogEntry = opts?.catalogById instanceof Map ? opts.catalogById.get(numericId) : null;

  // 1. Match by explicit upstream status name semantics first (works across arbitrary status IDs)
  const byName = normalizedName ? STATUS_BY_ALIAS.get(normalizedName) : null;
  if (byName) {
    const isClosed = hasExplicitClosed
      ? opts.isClosed
      : catalogEntry
        ? Boolean(catalogEntry.isClosed)
        : byName.isClosed;
    return {
      id: Number.isFinite(numericId) && numericId > 0 ? numericId : byName.fallbackId,
      name: fallbackName || catalogEntry?.name || byName.name,
      displayLabelZh: byName.displayLabelZh,
      columnKey: isClosed ? 'done' : byName.columnKey,
      isClosed,
      isOnHold: byName.isOnHold,
    };
  }

  // 2. Match by discovered dynamic catalog entry when present
  if (catalogEntry) {
    const isClosed = hasExplicitClosed ? opts.isClosed : Boolean(catalogEntry.isClosed);
    return {
      id: catalogEntry.id,
      name: fallbackName || catalogEntry.name,
      displayLabelZh: catalogEntry.displayLabelZh || fallbackName || catalogEntry.name,
      columnKey: isClosed ? 'done' : catalogEntry.columnKey || 'todo',
      isClosed,
      isOnHold: Boolean(catalogEntry.isOnHold),
    };
  }

  // 3. Last-resort fallback to standard Redmine default IDs 1..5 ONLY when no conflicting custom name is given
  if (!normalizedName) {
    const found = STATUS_BY_FALLBACK_ID.get(numericId);
    if (found) {
      const isClosed = hasExplicitClosed ? opts.isClosed : found.isClosed;
      return {
        id: found.id,
        name: found.name,
        displayLabelZh: found.displayLabelZh,
        columnKey: isClosed ? 'done' : found.columnKey,
        isClosed,
        isOnHold: found.isOnHold,
      };
    }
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

export function resolveStatusAlias(nameOrAlias, dynamicStatuses = []) {
  if (typeof nameOrAlias !== 'string') return null;
  const normalized = nameOrAlias.trim().toLowerCase();
  if (!normalized) return null;

  if (Array.isArray(dynamicStatuses) && dynamicStatuses.length > 0) {
    for (const s of dynamicStatuses) {
      if (
        String(s?.name || '').trim().toLowerCase() === normalized ||
        String(s?.displayLabelZh || '').trim().toLowerCase() === normalized
      ) {
        return toPublicStatusDto(s);
      }
    }
    const sem = STATUS_BY_ALIAS.get(normalized);
    if (sem) {
      for (const s of dynamicStatuses) {
        const sName = String(s?.name || '').trim().toLowerCase();
        if (sName === sem.name.toLowerCase() || sem.aliases.includes(sName)) {
          return toPublicStatusDto(s);
        }
      }
    }
  }

  const sem = STATUS_BY_ALIAS.get(normalized);
  if (sem && sem.fallbackId > 0) {
    return {
      id: sem.fallbackId,
      name: sem.name,
      displayLabelZh: sem.displayLabelZh,
      columnKey: sem.columnKey,
      isClosed: sem.isClosed,
      isOnHold: sem.isOnHold,
    };
  }
  return null;
}

export function isIssueStatusResolvedOrClosed(statusId, statusName = '', opts = {}) {
  if (typeof opts?.isClosed === 'boolean' && opts.isClosed) return true;
  const normalizedName = typeof statusName === 'string' ? statusName.trim().toLowerCase() : '';
  if (normalizedName) {
    const sem = STATUS_BY_ALIAS.get(normalizedName);
    if (sem) {
      return Boolean(sem.isClosed || sem.name === 'Resolved');
    }
    return false;
  }
  const num = Number(statusId);
  return num === 3 || num === 5;
}

export const DEFAULT_CONTAINER_ISSUES = Object.freeze([]);

export function getActivityNameById(activityId, fallbackName = '', activityCatalog = []) {
  if (fallbackName && String(fallbackName).trim()) return String(fallbackName).trim();
  const numericId = Number(activityId);
  if (Array.isArray(activityCatalog)) {
    const found = activityCatalog.find((a) => Number(a?.id) === numericId);
    if (found?.name) return String(found.name).trim();
  }
  return `活动 #${activityId}`;
}

export function customFieldKey(fieldId) {
  return `cf_${Number(fieldId)}`;
}

const WEEKDAY_LABELS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

export function isValidIanaTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function getSystemTimezone() {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isValidIanaTimezone(resolved)) return resolved;
  } catch {
    // ignore
  }
  return 'UTC';
}

export function resolveEffectiveTimezone(preferredTz = '') {
  const trimmed = typeof preferredTz === 'string' ? preferredTz.trim() : '';
  if (trimmed && isValidIanaTimezone(trimmed)) {
    return trimmed;
  }
  return getSystemTimezone();
}

/**
 * Formats an epoch timestamp as a strict `YYYY-MM-DD` calendar date in the given IANA timezone.
 * Uses `Intl.DateTimeFormat.prototype.formatToParts` so date order is deterministic across all locales/ICU builds.
 */
export function formatDateInTimezone(epochMs = Date.now(), timeZone = '') {
  const effectiveTz = resolveEffectiveTimezone(timeZone);
  const dateObj = new Date(Number(epochMs));
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: effectiveTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = fmt.formatToParts(dateObj);
  let year = '';
  let month = '';
  let day = '';
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Parses a strict `YYYY-MM-DD` string and returns `{ valid, year, month, day, weekdayIndex, weekdayLabel, utcMidnightMs }`.
 */
export function parseIsoDateStrict(ymd) {
  if (typeof ymd !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    return { valid: false, year: 0, month: 0, day: 0, weekdayIndex: 0, weekdayLabel: '', utcMidnightMs: NaN };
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
    return { valid: false, year: 0, month: 0, day: 0, weekdayIndex: 0, weekdayLabel: '', utcMidnightMs: NaN };
  }
  const weekdayIndex = check.getUTCDay();
  return {
    valid: true,
    year: y,
    month: m,
    day: d,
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

function parseStrictIntegerArg(raw) {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) ? raw : NaN;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : NaN;
    }
  }
  return NaN;
}

/**
 * Shifts a strict calendar `YYYY-MM-DD` date by `deltaDays` using pure Gregorian UTC calendar arithmetic
 * (NEVER adds `deltaDays * 86400_000` in a DST-sensitive timezone).
 */
export function shiftCalendarDate(ymd, deltaDays) {
  const parsed = parseIsoDateStrict(ymd);
  if (!parsed.valid) {
    throw Object.assign(new Error(`非法日期格式: ${String(ymd)}`), {
      statusCode: 400,
      code: 'INVALID_DATE_RANGE',
    });
  }
  const delta = parseStrictIntegerArg(deltaDays);
  if (!Number.isInteger(delta)) {
    throw Object.assign(new Error(`非法日期偏移天数: ${String(deltaDays)}`), {
      statusCode: 400,
      code: 'INVALID_PARAMS',
    });
  }
  const shifted = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + delta));
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Computes the inclusive 7-day calendar week `[from, to]` containing `anchorYmd`
 * for a configurable `weekStartDay` (`0` = Sunday .. `6` = Saturday, default `1` = Monday).
 */
export function computeWeekCalendarRange({ anchorYmd, weekStartDay = 1 } = {}) {
  const parsed = parseIsoDateStrict(anchorYmd);
  if (!parsed.valid) {
    throw Object.assign(new Error(`非法基准日期: ${String(anchorYmd)}`), {
      statusCode: 400,
      code: 'INVALID_DATE_RANGE',
    });
  }
  const startDay = parseStrictIntegerArg(weekStartDay);
  if (!Number.isInteger(startDay) || startDay < 0 || startDay > 6) {
    throw Object.assign(new Error(`非法周起始日 weekStartDay: ${String(weekStartDay)}（必须为 0..6）`), {
      statusCode: 400,
      code: 'INVALID_PARAMS',
    });
  }
  const backDays = (parsed.weekdayIndex - startDay + 7) % 7;
  const from = shiftCalendarDate(anchorYmd, -backDays);
  const to = shiftCalendarDate(from, 6);
  return { from, to, weekStartDay: startDay };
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
