import {
  enumerateDateRangeInclusive,
  formatShanghaiDate,
  getActivityNameById,
  parseIsoDateStrict,
} from '../constants.js';
import { DomainValidationError } from './transition-validator.js';

const IDEMPOTENCY_TTL_MS = 24 * 3600_000;
const IDEMPOTENCY_MAX_SIZE = 1000;

function roundHours2(h) {
  const n = Number(h);
  return Math.round((n + Math.sign(n) * Number.EPSILON) * 100) / 100;
}

export class TimesheetLedger {
  /**
   * @param {import('../adapters/scutech-redmine-client.js').ScutechRedmineClient} client
   * @param {{ nowFn?: () => number }} [deps]
   */
  constructor(client, deps = {}) {
    this.client = client;
    this.nowFn = deps.nowFn || (() => Date.now());
    this._userLocks = new Map(); // userId -> Promise
    /**
     * Key: `${userId}:${batchIdempotencyKey}:${clientEntryId}`
     * Value: `{ state: 'in_flight', promise: Promise<number> } | { state: 'committed', timeEntryId: number, createdAt: number }`
     */
    this._idempotencyStore = new Map();
  }

  getTodayShanghaiYmd() {
    return formatShanghaiDate(this.nowFn());
  }

  getQuotaForDate(ymd) {
    const overrides = this.client.config.dailyQuota?.quotaOverrides || {};
    if (Object.prototype.hasOwnProperty.call(overrides, ymd)) {
      return Number(overrides[ymd]);
    }
    const parsed = parseIsoDateStrict(ymd);
    if (!parsed.valid) return 0;
    const wd = parsed.weekdayIndex; // 0=Sun..6=Sat
    if (wd >= 1 && wd <= 4) {
      return this.client.config.dailyQuota.monToThuHours;
    }
    if (wd === 5) {
      return this.client.config.dailyQuota.fridayHours;
    }
    return this.client.config.dailyQuota.weekendHours;
  }

  _pruneIdempotencyStore() {
    const now = this.nowFn();
    for (const [k, v] of this._idempotencyStore.entries()) {
      if (v.state === 'committed' && now - v.createdAt > IDEMPOTENCY_TTL_MS) {
        this._idempotencyStore.delete(k);
      }
    }
    while (this._idempotencyStore.size > IDEMPOTENCY_MAX_SIZE) {
      const oldestKey = this._idempotencyStore.keys().next().value;
      if (!oldestKey) break;
      if (this._idempotencyStore.get(oldestKey)?.state === 'in_flight') break;
      this._idempotencyStore.delete(oldestKey);
    }
  }

  async _withUserMutex(userId, taskFn) {
    const prev = this._userLocks.get(userId) || Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate, () => gate);
    this._userLocks.set(userId, chained);

    await prev.catch(() => {});
    try {
      return await taskFn();
    } finally {
      release();
      if (this._userLocks.get(userId) === chained) {
        this._userLocks.delete(userId);
      }
    }
  }

  /**
   * Queries user's timesheet range (`<= 31` days), computes per-day summaries,
   * and generates evidence-based weekly gap backfill suggestions (`G4`).
   */
  async getTimesheetRange(fromYmd, toYmd, { candidateIssues = [] } = {}) {
    const dates = enumerateDateRangeInclusive(fromYmd, toYmd, 31);
    const myEntries = await this.client.listMyTimeEntries(fromYmd, toYmd);

    const subjectByIssueId = new Map();
    for (const iss of candidateIssues) {
      if (iss && typeof iss.id === 'number') {
        subjectByIssueId.set(iss.id, iss.subject);
      }
    }

    const entriesByDate = new Map(dates.map((d) => [d, []]));
    for (const e of myEntries) {
      if (entriesByDate.has(e.spentOn)) {
        entriesByDate.get(e.spentOn).push({
          ...e,
          issueSubject: subjectByIssueId.get(e.issueId),
        });
      }
    }

    const days = dates.map((ymd) => {
      const parsed = parseIsoDateStrict(ymd);
      const quotaHours = roundHours2(this.getQuotaForDate(ymd));
      const dayEntries = entriesByDate.get(ymd) || [];
      const loggedHours = roundHours2(dayEntries.reduce((acc, item) => acc + item.hours, 0));
      const gapHours = roundHours2(Math.max(0, quotaHours - loggedHours));
      return {
        spentOn: ymd,
        weekdayLabel: parsed.weekdayLabel,
        quotaHours,
        loggedHours,
        gapHours,
        entries: dayEntries,
      };
    });

    // Build evidence-based weekly backfill suggestions for days with `gapHours > 0`
    const activeDevIssue =
      candidateIssues.find((iss) => iss.isAccessible && iss.status?.id === 2) ||
      candidateIssues.find((iss) => iss.isAccessible && !iss.status?.isClosed) ||
      null;

    const weeklyBackfillPlan = [];
    for (const day of days) {
      if (day.gapHours <= 0) continue;
      let remaining = day.gapHours;

      // Per `fill-timesheet` convention: reserve 1.0h on #157040 (activity 34 技术预研) if not yet logged today
      const hasPreResearch = day.entries.some((e) => e.issueId === 157040);
      if (!hasPreResearch && remaining >= 1.0) {
        weeklyBackfillPlan.push({
          spentOn: day.spentOn,
          weekdayLabel: day.weekdayLabel,
          issueId: 157040,
          subject: '技术预研日常池',
          hours: 1.0,
          activityId: 34,
          activityName: getActivityNameById(34),
          reason: '按每日惯例预留 1.0h 技术预研',
        });
        remaining = roundHours2(remaining - 1.0);
      }

      if (remaining > 0 && activeDevIssue) {
        const defaultActivityId = activeDevIssue.tracker?.id === 5 ? 17 : 27;
        weeklyBackfillPlan.push({
          spentOn: day.spentOn,
          weekdayLabel: day.weekdayLabel,
          issueId: activeDevIssue.id,
          subject: activeDevIssue.subject,
          hours: remaining,
          activityId: defaultActivityId,
          activityName: getActivityNameById(defaultActivityId),
          reason: `补齐当日剩余 ${remaining}h 定额至当前主开发任务`,
        });
      }
    }

    return {
      days,
      weeklyBackfillPlan,
    };
  }

  /**
   * Executes the 4-step create-only timesheet commit pipeline (`INV-4`):
   * 1. Separate already-committed retry entries (including awaiting any `in_flight` Promise for concurrent duplicate requests!).
   * 2. Separate `potentialDuplicates` (matching `(spentOn, issueId, round(hours,2), activityId)`) unless `forceCreate: true`.
   * 3. Atomic pre-POST `409 OVER_DAILY_QUOTA` check ONLY on remaining `toPost` entries.
   * 4. Sequential `POST /time_entries.json` + mandatory post-write `from/to` paginated read-back.
   */
  async commitTimesheetBatch({ batchIdempotencyKey, allowOverQuota = false, entries }) {
    const batchKey = String(batchIdempotencyKey || '').trim();
    if (!batchKey) {
      throw new DomainValidationError('缺少 batchIdempotencyKey', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      throw new DomainValidationError('待提交工时列表不能为空', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    if (entries.length > 50) {
      throw new DomainValidationError('单次批量提交工时不能超过 50 笔', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    for (const item of entries) {
      if (!item || typeof item.clientEntryId !== 'string' || !item.clientEntryId.trim()) {
        throw new DomainValidationError('每笔待提交工时必须携带 clientEntryId', {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      if (!parseIsoDateStrict(item.spentOn).valid) {
        throw new DomainValidationError(`非法工时日期: ${item.spentOn}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      const hours = typeof item.hours === "boolean" ? NaN : roundHours2(item.hours);
      if (!Number.isFinite(hours) || hours < 0.01 || hours > 24) {
        throw new DomainValidationError(`非法工时数额: ${item.hours}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      if (typeof item.issueId === "boolean" || !Number.isInteger(Number(item.issueId)) || Number(item.issueId) <= 0) {
        throw new DomainValidationError(`非法单据号: ${item.issueId}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      if (typeof item.activityId === "boolean" || !Number.isInteger(Number(item.activityId)) || Number(item.activityId) <= 0) {
        throw new DomainValidationError(`非法工时活动 ID: ${item.activityId}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }

    const currentUser = await this.client.getCurrentUser();
    this._pruneIdempotencyStore();

    // Fast-path pre-await for any currently `in_flight` Promise matching the exact `(user, batchKey, clientEntryId)`
    for (const item of entries) {
      const idemKey = JSON.stringify([currentUser.id, batchKey, item.clientEntryId.trim()]);
      const existing = this._idempotencyStore.get(idemKey);
      if (existing?.state === 'in_flight') {
        await existing.promise.catch(() => {});
      }
    }

    return await this._withUserMutex(currentUser.id, async () => {
      const sortedDates = [...new Set(entries.map((e) => e.spentOn))].sort();
      const minDate = sortedDates[0];
      const maxDate = sortedDates[sortedDates.length - 1];

      const remoteEntries = await this.client.listMyTimeEntries(minDate, maxDate);

      /** @type {import('../types.js').CommitTimesheetResponse['committed']} */
      const committed = [];
      /** @type {import('../types.js').CommitTimesheetResponse['potentialDuplicates']} */
      const potentialDuplicates = [];
      /** @type {import('../types.js').CommitTimesheetResponse['failed']} */
      const failed = [];
      const toPost = [];

      // Track accepted signatures within this batch so two identical unforced entries in the same batch also flag duplicate
      const remoteSignatures = new Map();
      for (const re of remoteEntries) {
        const sig = `${re.spentOn}:${re.issueId}:${Math.round(re.hours * 100)}:${re.activityId}`;
        if (!remoteSignatures.has(sig)) {
          remoteSignatures.set(sig, { id: re.id, comments: re.comments });
        }
      }
      const intraBatchSignatures = new Map();
      const seenClientEntryIdsInRequest = new Set();

      // Step 1 & Step 2: Separate idempotency hits & potentialDuplicates
      for (const item of entries) {
        const clientEntryId = item.clientEntryId.trim();
        if (seenClientEntryIdsInRequest.has(clientEntryId)) {
          continue;
        }
        seenClientEntryIdsInRequest.add(clientEntryId);

        const idemKey = JSON.stringify([currentUser.id, batchKey, clientEntryId]);
        const cached = this._idempotencyStore.get(idemKey);
        if (cached?.state === 'committed') {
          committed.push({
            clientEntryId,
            timeEntryId: cached.timeEntryId,
            dedupedRetry: true,
          });
          continue;
        }

        const normHours = roundHours2(item.hours);
        const sig = `${item.spentOn}:${Number(item.issueId)}:${Math.round(normHours * 100)}:${Number(item.activityId)}`;

        if (item.forceCreate !== true) {
          const matchedRemote = remoteSignatures.get(sig);
          const matchedIntra = intraBatchSignatures.get(sig);
          if (matchedRemote || matchedIntra) {
            potentialDuplicates.push({
              clientEntryId,
              existingTimeEntryId: matchedRemote ? matchedRemote.id : 0,
              spentOn: item.spentOn,
              issueId: Number(item.issueId),
              hours: normHours,
              activityId: Number(item.activityId),
              existingComments: matchedRemote ? matchedRemote.comments : matchedIntra.comments,
            });
            continue;
          }
        }

        intraBatchSignatures.set(sig, { comments: String(item.comments || '') });
        toPost.push({
          clientEntryId,
          idemKey,
          spentOn: item.spentOn,
          issueId: Number(item.issueId),
          hours: normHours,
          activityId: Number(item.activityId),
          comments: String(item.comments || ''),
        });
      }

      // Step 3: Atomic daily quota pre-check ONLY on `toPost` entries
      if (toPost.length > 0 && allowOverQuota !== true) {
        const loggedByDay = new Map();
        for (const re of remoteEntries) {
          loggedByDay.set(re.spentOn, roundHours2((loggedByDay.get(re.spentOn) || 0) + re.hours));
        }
        const proposedByDay = new Map();
        for (const tp of toPost) {
          proposedByDay.set(tp.spentOn, roundHours2((proposedByDay.get(tp.spentOn) || 0) + tp.hours));
        }

        const violatingDays = [];
        for (const [spentOn, proposedHours] of proposedByDay.entries()) {
          const quotaHours = roundHours2(this.getQuotaForDate(spentOn));
          const loggedHours = loggedByDay.get(spentOn) || 0;
          const projectedHours = roundHours2(loggedHours + proposedHours);
          if (projectedHours > quotaHours + 1e-6) {
            violatingDays.push({
              spentOn,
              quotaHours,
              loggedHours,
              proposedHours,
              projectedHours,
            });
          }
        }

        if (violatingDays.length > 0) {
          throw new DomainValidationError('待提交工时超出当日定额上限', {
            statusCode: 409,
            code: 'OVER_DAILY_QUOTA',
            payload: {
              code: 'OVER_DAILY_QUOTA',
              message: `共 ${violatingDays.length} 个日期超出每日工时定额，请核对数量或显式确认超额提交`,
              days: violatingDays,
            },
          });
        }
      }

      // Step 4: Sequential POST with in-flight registration + unconditional post-write `from/to` read-back
      for (const tp of toPost) {
        const writePromise = this.client.createTimeEntry({
          issueId: tp.issueId,
          spentOn: tp.spentOn,
          hours: tp.hours,
          activityId: tp.activityId,
          comments: tp.comments,
        });
        this._idempotencyStore.set(tp.idemKey, { state: 'in_flight', promise: writePromise });

        try {
          const created = await writePromise;
          this._idempotencyStore.set(tp.idemKey, {
            state: 'committed',
            timeEntryId: created.id,
            createdAt: this.nowFn(),
          });
          committed.push({
            clientEntryId: tp.clientEntryId,
            timeEntryId: created.id,
            dedupedRetry: false,
          });
        } catch (err) {
          // NEVER cache failed writes in idempotency store so retries can succeed!
          this._idempotencyStore.delete(tp.idemKey);
          failed.push({
            clientEntryId: tp.clientEntryId,
            httpStatus: typeof err?.statusCode === 'number' ? err.statusCode : undefined,
            errorCode: String(err?.code || 'UPSTREAM_ERROR'),
            message: String(err?.message || '工时创建失败'),
          });
        }
      }

      // Mandatory `from/to` verification read-back (`INV-4`)
      const verifiedEntries = await this.client.listMyTimeEntries(minDate, maxDate);
      const verifiedDayTotals = {};
      for (const ymd of sortedDates) {
        const quotaHours = roundHours2(this.getQuotaForDate(ymd));
        const loggedHours = roundHours2(
          verifiedEntries
            .filter((e) => e.spentOn === ymd)
            .reduce((sum, e) => sum + e.hours, 0)
        );
        verifiedDayTotals[ymd] = {
          loggedHours,
          quotaHours,
          gapHours: roundHours2(Math.max(0, quotaHours - loggedHours)),
        };
      }

      return {
        committed,
        potentialDuplicates,
        failed,
        verifiedDayTotals,
      };
    });
  }
}
