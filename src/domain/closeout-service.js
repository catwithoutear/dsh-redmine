/**
 * 2-Step Safe Closeout Action Pack Orchestrator (`src/domain/closeout-service.js` — v0.2.6).
 *
 * Converges non-atomic closeout mutations to AT MOST 2 steps using Redmine's single atomic
 * `PUT /issues/:id.json` (`status_id` + `custom_fields` + `notes`):
 * - Pre-flight (client-side check + watermark capture):
 *   Validates Profile write guard, `updated_on` CAS, `enabled_modules.time_tracking`,
 *   upstream `allowed_statuses`, and Profile `transitionRequiredFields` (incl. `trackerIds` &
 *   `projectOverrides[]`), then freezes `currentUserId`, `preStepUpdatedOn`,
 *   `preStepMaxTimeEntryId`, and `preStepLastJournalId` in the durable `CloseoutLedgerStore`.
 * - Step 1 (optional when `hours > 0` and `time_tracking` enabled): `POST /time_entries.json`
 *   BEFORE closing the issue (avoiding Redmine plugins that block logging time on closed issues).
 *   On timeout resume, reconciles by original committed tuple
 *   `(spentOn, userId === currentUserId, issueId, activityId, hours, normalizedComments)`
 *   AND `id > preStepMaxTimeEntryId`.
 * - Step 2: Single atomic `PUT /issues/:id.json`. On timeout resume, reconciles via
 *   `journal.id > preStepLastJournalId && journal.user.id === currentUserId` against normalized
 *   `notes` AND `journal.details` (covering both commented and note-less status/field updates).
 *   After `204`, reads back the issue to verify target status and detect silently dropped
 *   readonly custom fields on closed statuses.
 * - Abandoning after Step 1 succeeded surfaces `timeEntryId` and requires explicit double
 *   confirmation (`compensateDeleteTimeEntry: true && confirmCompensationDelete: true`) to call
 *   `DELETE /time_entries/:id.json` (or provides manual cleanup guidance).
 */
import crypto from 'node:crypto';
import { RedmineHttpError } from '../adapters/redmine-client.js';
import { customFieldKey, formatDateInTimezone, parseIsoDateStrict } from '../constants.js';
import { getBranchFieldId, getFieldMetaById, getMatchingTransitionRequiredFieldIds } from '../profile.js';
import { CloseoutLedgerStore, makeCloseoutLedgerKey } from './closeout-ledger.js';
import { DomainValidationError } from './transition-validator.js';

export const CLIENT_PREFLIGHT_DISCLAIMER =
  '提交前提示：系统会按已配置的流转必填规则、允许的目标状态、项目工时能力与单据最新更新时间进行客户端预检，但无法保证覆盖 Redmine 服务端自定义扩展的额外校验。';

export function normalizeTextForReconcile(text) {
  return String(text ?? '')
    .replace(/\r\n|\r/g, '\n')
    .trim();
}

function normalizeCfCompareValue(val) {
  if (Array.isArray(val)) return val.map((x) => String(x ?? '').trim()).filter(Boolean).sort().join(',');
  return String(val ?? '').trim();
}

function isLikelyTransientNetworkError(err) {
  if (!err) return false;
  if (err instanceof DomainValidationError) return false;
  if (err instanceof RedmineHttpError) {
    // 4xx are deterministic server rejections; 502/503/504/network/timeout are uncertain
    return err.statusCode >= 500 || err.code === 'UPSTREAM_TIMEOUT' || err.code === 'UPSTREAM_UNREACHABLE';
  }
  return true;
}

export class CloseoutActionService {
  /**
   * @param {{
   *   guardrails: import('./guardrail-service.js').DomainGuardrailService,
   *   ledger?: CloseoutLedgerStore,
   *   forgeBridge?: import('../adapters/forge-bridge.js').RedmineForgeBridge | null,
   *   branchRecommender?: import('./branch-recommender.js').BranchIssueRecommender | null,
   *   nowFn?: () => number,
   * }} deps
   */
  constructor(deps) {
    this.guardrails = deps.guardrails;
    this.client = deps.guardrails.client;
    this.codec = deps.guardrails.codec;
    this.transitions = deps.guardrails.transitions;
    this.ledger = deps.ledger || new CloseoutLedgerStore({ nowFn: deps.nowFn || deps.guardrails.nowFn });
    this.forgeBridge = deps.forgeBridge || null;
    this.branchRecommender = deps.branchRecommender || null;
    this.nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : deps.guardrails.nowFn || (() => Date.now());
    this._inFlightOps = new Set(); // guards against overlapping execute/abandon on same operationId
  }

  /**
   * Drafts a structured closeout proposal combining linked MRs, local triage note,
   * current issue metadata, and any existing unfinished ledger entries for resume/abandon.
   */
  async draftProposal({ issueId, workspaceRoot = null, sessionObj = null } = {}) {
    const id = Number(issueId);
    if (typeof issueId === 'boolean' || !Number.isInteger(id) || id <= 0) {
      throw new DomainValidationError(`非法的单据号: ${String(issueId)}`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    const [{ issue }, localBranch, activeLedgers] = await Promise.all([
      this.guardrails.getIssueDetail(id, { includeWiki: false, includeSubtree: false, workspaceRoot }),
      workspaceRoot && this.branchRecommender
        ? this.branchRecommender.readCurrentBranchFn(workspaceRoot).catch(() => '')
        : Promise.resolve(''),
      this.ledger.listRecords({ instanceBaseUrl: this.client.baseUrl, issueId: id, includeTerminal: false }),
    ]);

    const resolvedMrs = this.forgeBridge
      ? await this.forgeBridge
          .resolveLinkedMergeRequests({ issueDetail: issue, session: sessionObj, workspaceRoot })
          .catch(() => null)
      : null;
    const mrItems = Array.isArray(resolvedMrs?.items) ? resolvedMrs.items : [];

    const allowed = Array.isArray(issue.allowedStatuses) ? issue.allowedStatuses : [];
    const suggestedStatus =
      allowed.find((s) => s.columnKey === 'review' && s.id !== issue.status.id) ||
      allowed.find((s) => s.columnKey === 'done' && s.id !== issue.status.id) ||
      allowed.find((s) => s.id !== issue.status.id) ||
      issue.status;

    const suggestedBranch =
      String(mrItems.find((m) => m.headBranch)?.headBranch || '').trim() ||
      String(issue.customFields?.branch || '').trim() ||
      String(localBranch || '').trim();

    const commentParts = [];
    if (mrItems.length > 0) {
      const mrLines = mrItems.slice(0, 5).map((m) => {
        const parts = [`!${m.iid || '?'} ${m.title || m.url}`];
        if (m.state) parts.push(`state=${m.state}`);
        if (m.checksRollup && m.checksRollup !== 'none') parts.push(`ci=${m.checksRollup}`);
        if (m.reviewDecision) parts.push(`review=${m.reviewDecision}`);
        return `- ${parts.join(' / ')} (${m.url})`;
      });
      commentParts.push(`### 关联变更\n${mrLines.join('\n')}`);
    }
    const triageMd = String(issue.triageNote?.contentMd || '').trim();
    if (triageMd) {
      const excerpt = triageMd.length > 1500 ? `${triageMd.slice(0, 1500)}…` : triageMd;
      commentParts.push(`### 排查与修改说明\n${excerpt}`);
    }
    const suggestedCommentMd = commentParts.join('\n\n');
    const textFormatting = this.client.config.textFormatting || 'auto';
    const previewFormatted = suggestedCommentMd
      ? typeof this.codec?.formatOutgoingText === 'function'
        ? this.codec.formatOutgoingText(suggestedCommentMd, { textFormatting, appendAiNote: false })
        : { text: this.codec.markdownToTextile(suggestedCommentMd, { appendAiNote: false }), formatUsed: 'textile', formatWarning: '' }
      : { text: '', formatUsed: textFormatting === 'markdown' ? 'markdown' : 'plain_fallback', formatWarning: '' };

    const todayYmd = formatDateInTimezone(this.nowFn(), this.client.config.timezone);
    const activities = Array.isArray(issue.projectActivities) ? issue.projectActivities : [];
    const timeTracking = issue.projectCapabilities ? Boolean(issue.projectCapabilities.timeTracking) : true;

    return {
      operationId: `closeout-${crypto.randomBytes(8).toString('hex')}`,
      instanceBaseUrl: this.client.baseUrl,
      issue: {
        id: issue.id,
        projectId: issue.projectId,
        projectName: issue.projectName || '',
        tracker: issue.tracker,
        subject: issue.subject,
        status: issue.status,
        updatedOnUtc: issue.updatedOnUtc,
        branch: issue.customFields?.branch || '',
        allowedStatuses: allowed,
        allowedStatusesSource: issue.allowedStatusesSource,
        projectCapabilities: issue.projectCapabilities,
        projectActivities: activities,
      },
      linkedMrs: mrItems.slice(0, 5),
      suggested: {
        targetStatusId: suggestedStatus?.id ?? issue.status.id,
        targetStatusName: suggestedStatus?.name ?? issue.status.name,
        branch: suggestedBranch,
        commentMd: suggestedCommentMd,
        formattedPreview: previewFormatted.text,
        formatUsed: previewFormatted.formatUsed,
        ...(previewFormatted.formatWarning ? { formatWarning: previewFormatted.formatWarning } : {}),
        timeEntry: timeTracking
          ? {
              spentOn: todayYmd,
              hours: 0,
              activityId: activities[0]?.id || 0,
              comments: `结单工时 #${issue.id}`,
            }
          : null,
      },
      activeLedgerEntries: activeLedgers,
      preflightDisclaimer: CLIENT_PREFLIGHT_DISCLAIMER,
    };
  }

  /**
   * Validates and normalizes Step-1 time entry input (returns `null` when hours === 0 / omitted).
   */
  _normalizeTimeEntryInput(rawTimeEntry, issueId) {
    if (!rawTimeEntry || typeof rawTimeEntry !== 'object') return null;
    const rawHours = rawTimeEntry.hours;
    if (rawHours === undefined || rawHours === null || rawHours === '' || Number(rawHours) === 0) {
      return null;
    }
    if (typeof rawHours === 'boolean' || !Number.isFinite(Number(rawHours)) || Number(rawHours) <= 0 || Number(rawHours) > 24) {
      throw new DomainValidationError(`非法工时小时数: ${String(rawHours)}（必须为 (0, 24] 内的数值）`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    const spentOn = String(
      rawTimeEntry.spentOn || formatDateInTimezone(this.nowFn(), this.client.config.timezone)
    ).trim();
    if (!parseIsoDateStrict(spentOn).valid) {
      throw new DomainValidationError(`非法工时日期格式: ${spentOn}（必须为 YYYY-MM-DD）`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    const activityId = Number(rawTimeEntry.activityId);
    if (typeof rawTimeEntry.activityId === 'boolean' || !Number.isInteger(activityId) || activityId <= 0) {
      throw new DomainValidationError('登记工时必须选择有效的活动类型（activityId）', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    const roundedHours = Number(Number(rawHours).toFixed(2));
    if (!Number.isFinite(roundedHours) || roundedHours <= 0 || roundedHours > 24) {
      throw new DomainValidationError(`非法工时小时数: ${String(rawHours)}（四舍五入后必须 > 0 且 <= 24）`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    const comments = String(rawTimeEntry.comments ?? '').trim();
    return {
      spentOn,
      issueId,
      activityId,
      hours: roundedHours,
      comments,
      normalizedComments: normalizeTextForReconcile(comments),
    };
  }

  /**
   * Builds normalized Step-2 issue update spec & checks client-side pre-flight rules
   * (Profile required fields incl. `trackerIds` & `projectOverrides[]`, `allowed_statuses`, CAS).
   */
  _prepareStep2Update({ rawIssue, issueUpdate = {}, expectedUpdatedOnUtc = '' }) {
    const targetStatus = this.transitions.resolveTargetStatus({
      statusId: issueUpdate.statusId,
      statusName: issueUpdate.statusName,
    });

    // Client-side CAS check against live `rawIssue.updated_on`
    const expectedTrimmed = typeof expectedUpdatedOnUtc === 'string' ? expectedUpdatedOnUtc.trim() : '';
    const actualTrimmed = String(rawIssue.updated_on || '').trim();
    if (expectedTrimmed) {
      const expEpoch = Date.parse(expectedTrimmed);
      const actEpoch = Date.parse(actualTrimmed);
      const differs =
        !Number.isNaN(expEpoch) && !Number.isNaN(actEpoch) ? expEpoch !== actEpoch : actualTrimmed !== expectedTrimmed;
      if (differs) {
        throw new DomainValidationError('单据已被他人更新，请核对最新状态后再执行结单', {
          statusCode: 409,
          code: 'STALE_ISSUE',
          payload: { code: 'STALE_ISSUE', latestUpdatedOn: actualTrimmed },
        });
      }
    }

    // Check authoritative upstream `allowed_statuses` when present (Redmine 5.0+)
    if (targetStatus && 'allowed_statuses' in rawIssue && Array.isArray(rawIssue.allowed_statuses)) {
      const currentStatusId = Number(rawIssue.status?.id || 0);
      const allowedIds = new Set(rawIssue.allowed_statuses.map((s) => Number(s?.id)).filter((n) => n > 0));
      if (targetStatus.id !== currentStatusId && !allowedIds.has(targetStatus.id)) {
        throw new DomainValidationError(
          `客户端预检拦截：当前单据 allowed_statuses 不允许流转至 "${targetStatus.displayLabelZh} (${targetStatus.name})"`,
          {
            statusCode: 409,
            code: 'WORKFLOW_TRANSITION_DENIED',
            payload: { code: 'WORKFLOW_TRANSITION_DENIED', preflightBlocked: true },
          }
        );
      }
    }

    // Merge optional `branch` shorthand into `customFields` if Profile defines `branchFieldId`
    const mergedCustomFields = { ...(issueUpdate.customFields || {}) };
    const branchFieldId = getBranchFieldId(this.client.profile);
    if (branchFieldId && typeof issueUpdate.branch === 'string' && issueUpdate.branch.trim()) {
      mergedCustomFields[customFieldKey(branchFieldId)] = issueUpdate.branch.trim();
    }

    // Client-side pre-flight check of Profile `transitionRequiredFields` (including `trackerIds` & `projectOverrides[]`)
    const existingCfs = this.client.normalizeCustomFields(rawIssue.custom_fields);
    const effective = { ...existingCfs, ...mergedCustomFields };
    if (mergedCustomFields.extraFields && typeof mergedCustomFields.extraFields === 'object') {
      effective.extraFields = { ...(existingCfs.extraFields || {}), ...mergedCustomFields.extraFields };
    }
    const isCfValueEmpty = (v) => (Array.isArray(v) ? v.length === 0 : !String(v ?? '').trim());
    const readEffectiveCfVal = (fid) => {
      const key = customFieldKey(fid);
      if (!isCfValueEmpty(mergedCustomFields[key])) return mergedCustomFields[key];
      if (!isCfValueEmpty(mergedCustomFields.extraFields?.[fid])) return mergedCustomFields.extraFields[fid];
      if (!isCfValueEmpty(mergedCustomFields.byId?.[fid]?.value)) return mergedCustomFields.byId[fid].value;
      if (!isCfValueEmpty(effective[key])) return effective[key];
      if (!isCfValueEmpty(effective.extraFields?.[fid])) return effective.extraFields[fid];
      return effective.byId?.[fid]?.value ?? '';
    };
    const requiredIds = getMatchingTransitionRequiredFieldIds(this.client.profile, {
      projectId: rawIssue?.project?.id ? Number(rawIssue.project.id) : null,
      trackerId: rawIssue?.tracker?.id ? Number(rawIssue.tracker.id) : null,
      fromStatusId: rawIssue?.status?.id ? Number(rawIssue.status.id) : null,
      toStatusId: targetStatus?.id ?? Number(rawIssue.status?.id || 0),
    });
    const observedFields =
      typeof this.client.getObservedCustomFieldsMap === 'function'
        ? this.client.getObservedCustomFieldsMap()
        : new Map();
    const missingFields = [];
    for (const fid of requiredIds) {
      const key = customFieldKey(fid);
      const val = readEffectiveCfVal(fid);
      if (isCfValueEmpty(val)) {
        const fm = getFieldMetaById(this.client.profile, fid);
        const obsName = observedFields.get(fid);
        missingFields.push({
          key,
          cfId: fid,
          label: fm?.expectedName || (obsName ? String(obsName).trim() : key),
          ...(fm?.format ? { format: fm.format } : {}),
          ...(Array.isArray(fm?.options) && fm.options.length > 0 ? { options: fm.options } : {}),
        });
      }
    }
    if (missingFields.length > 0) {
      throw new DomainValidationError('客户端预检拦截：目标状态流转缺少必填字段', {
        statusCode: 422,
        code: 'MISSING_REQUIRED_FIELDS',
        payload: { code: 'MISSING_REQUIRED_FIELDS', preflightBlocked: true, missingFields },
      });
    }

    const serializedCustomFields = this.transitions.serializeCustomFieldsForRedmine(mergedCustomFields);
    // Track which submitted custom fields actually differ from the issue's pre-PUT values so
    // note-less Step-2 reconciliation is never tripped by unchanged pre-populated fields (e.g. branch).
    const rawBeforeById = new Map(
      (Array.isArray(rawIssue.custom_fields) ? rawIssue.custom_fields : []).map((cf) => [Number(cf.id), cf.value])
    );
    const expectedChangedCustomFields = serializedCustomFields.filter(
      (cf) => normalizeCfCompareValue(cf.value) !== normalizeCfCompareValue(rawBeforeById.get(Number(cf.id)))
    );
    const commentMd = String(issueUpdate.commentMd ?? '').trim();
    const appendAiNote = Boolean(issueUpdate.appendAiNote ?? false);
    let formattedNotes = '';
    let formatUsed = '';
    let formatWarning = '';
    if (commentMd) {
      const textFormatting = this.client.config.textFormatting || 'auto';
      if (typeof this.codec?.formatOutgoingText === 'function') {
        const formatted = this.codec.formatOutgoingText(commentMd, { textFormatting, appendAiNote });
        formattedNotes = formatted.text;
        formatUsed = formatted.formatUsed;
        formatWarning = formatted.formatWarning || '';
      } else {
        formattedNotes = this.codec.markdownToTextile(commentMd, { appendAiNote });
        formatUsed = 'textile';
      }
    }

    const hasMutation = Boolean(targetStatus || serializedCustomFields.length > 0 || formattedNotes);
    if (!hasMutation) {
      throw new DomainValidationError('结单更新内容为空（状态、字段与说明不能同时为空）', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    return {
      preStatusId: Number(rawIssue.status?.id || 0),
      targetStatusId: targetStatus?.id ?? null,
      targetStatusName: targetStatus?.name ?? '',
      targetStatusLabelZh: targetStatus?.displayLabelZh ?? targetStatus?.name ?? '',
      customFields: mergedCustomFields,
      serializedCustomFields,
      expectedChangedCustomFields,
      commentMd,
      formattedNotes,
      normalizedNotes: normalizeTextForReconcile(formattedNotes),
      formatUsed,
      formatWarning,
      appendAiNote,
    };
  }

  /**
   * Captures watermarks before any mutation occurs (FAIL-CLOSED: never swallows errors into 0):
   * `currentUserId`, `preStepUpdatedOn`, `preStepMaxTimeEntryId`, `preStepLastJournalId`.
   */
  async _captureWatermarks({ rawIssue, timeEntry }) {
    const currentUser = await this.client.getCurrentUser();
    const journals = Array.isArray(rawIssue.journals) ? rawIssue.journals : [];
    let preStepLastJournalId = 0;
    for (const j of journals) {
      const jid = Number(j?.id || 0);
      if (Number.isInteger(jid) && jid > preStepLastJournalId) preStepLastJournalId = jid;
    }

    let preStepMaxTimeEntryId = 0;
    if (timeEntry) {
      // Fail-closed: if Redmine cannot list current time entries in the exact reconciliation scope,
      // abort pre-flight BEFORE any mutation so watermark `0` can never falsely match/delete an old entry!
      const scopedEntries = await this.client.listMyTimeEntriesRaw({
        issueId: timeEntry.issueId,
        fromYmd: timeEntry.spentOn,
        toYmd: timeEntry.spentOn,
        maxPages: 5,
      });
      for (const e of scopedEntries) {
        if (e.id > preStepMaxTimeEntryId) preStepMaxTimeEntryId = e.id;
      }
    }

    return {
      currentUserId: currentUser.id,
      preStepUpdatedOn: String(rawIssue.updated_on || ''),
      preStepMaxTimeEntryId,
      preStepLastJournalId,
    };
  }

  /**
   * Reconciles an uncertain Step-1 `POST /time_entries.json` after a network timeout using
   * the ledger's original committed parameter tuple AND `id > preStepMaxTimeEntryId`.
   */
  async _reconcileStep1(record) {
    const te = record.submitted?.timeEntry;
    const wm = record.watermarks;
    if (!te || !wm) return null;
    const entries = await this.client.listMyTimeEntriesRaw({
      issueId: te.issueId,
      fromYmd: te.spentOn,
      toYmd: te.spentOn,
      maxPages: 5,
    });
    const match = entries.find(
      (e) =>
        e.id > Number(wm.preStepMaxTimeEntryId || 0) &&
        e.userId === Number(wm.currentUserId) &&
        e.issueId === Number(te.issueId) &&
        e.spentOn === String(te.spentOn) &&
        e.activityId === Number(te.activityId) &&
        Math.abs(e.hours - Number(te.hours)) < 1e-6 &&
        normalizeTextForReconcile(e.comments) === String(te.normalizedComments || '')
    );
    return match || null;
  }

  /**
   * Reconciles an uncertain Step-2 `PUT /issues/:id.json` after a network timeout using
   * `journal.id > preStepLastJournalId && journal.user.id === currentUserId`, checking both
   * normalized `notes` AND `journal.details` (covering note-less pure status/field updates and
   * multi-value custom-field journal detail rows).
   */
  _findReconciledStep2Journal(rawIssue, record) {
    const upd = record.submitted?.issueUpdate;
    const wm = record.watermarks;
    if (!upd || !wm) return null;
    const journals = Array.isArray(rawIssue?.journals) ? rawIssue.journals : [];
    const newByMe = journals.filter(
      (j) => Number(j?.id || 0) > Number(wm.preStepLastJournalId || 0) && Number(j?.user?.id || 0) === Number(wm.currentUserId)
    );
    if (newByMe.length === 0) return null;

    const targetStatusChanged =
      Boolean(upd.targetStatusId) && Number(upd.targetStatusId) !== Number(upd.preStatusId || 0);
    const expectedChangedCfs = Array.isArray(upd.expectedChangedCustomFields)
      ? upd.expectedChangedCustomFields
      : Array.isArray(upd.serializedCustomFields)
        ? upd.serializedCustomFields
        : [];
    const rawAfterById = new Map(
      (Array.isArray(rawIssue?.custom_fields) ? rawIssue.custom_fields : []).map((cf) => [Number(cf.id), cf.value])
    );

    const journalMatchesCf = (cf, cfDetails) => {
      const rows = cfDetails.filter((d) => String(d?.name) === String(cf.id));
      if (rows.length === 0) return false;
      const wantedNorm = normalizeCfCompareValue(cf.value);
      if (Array.isArray(cf.value)) {
        // Redmine emits one journal detail row per added/removed value for multi-value CFs;
        // verify both detail presence for this CF and live aggregated value (or added values subset).
        if (normalizeCfCompareValue(rawAfterById.get(Number(cf.id))) === wantedNorm) return true;
        const detailNewVals = rows.map((d) => String(d?.new_value ?? '').trim()).filter(Boolean);
        return normalizeCfCompareValue(detailNewVals) === wantedNorm;
      }
      return rows.some((d) => normalizeCfCompareValue(d?.new_value) === wantedNorm);
    };

    for (const j of newByMe) {
      const details = Array.isArray(j.details) ? j.details : [];
      const notesMatch = upd.normalizedNotes
        ? normalizeTextForReconcile(j.notes) === upd.normalizedNotes
        : normalizeTextForReconcile(j.notes) === '';

      // Enforce notes equality in BOTH commented and note-less paths so a commented journal
      // never falsely reconciles a note-less pure status/field update.
      if (!notesMatch) continue;

      if (upd.normalizedNotes) {
        if (targetStatusChanged) {
          const statusDetailMatch = details.some(
            (d) =>
              d?.property === 'attr' &&
              d?.name === 'status_id' &&
              String(d?.new_value) === String(upd.targetStatusId)
          );
          if (!statusDetailMatch && Number(rawIssue.status?.id) !== Number(upd.targetStatusId)) {
            continue;
          }
        }
        return j;
      }

      // Note-less pure status / custom-field update reconciliation via `journal.details`
      const statusDetailMatch = details.some(
        (d) =>
          d?.property === 'attr' &&
          d?.name === 'status_id' &&
          String(d?.new_value) === String(upd.targetStatusId)
      );
      const cfDetails = details.filter((d) => d?.property === 'cf');

      if (targetStatusChanged) {
        // When target status changed and this note-less journal recorded that exact transition,
        // accept it even if unchanged or closed-status readonly CFs produced no `cf` detail rows.
        if (statusDetailMatch) return j;
        continue;
      }

      // Pure custom-field update (no status change, no notes): require expected changed CF match
      if (expectedChangedCfs.length > 0 && expectedChangedCfs.some((cf) => journalMatchesCf(cf, cfDetails))) {
        return j;
      }
    }
    return null;
  }

  /**
   * Executes a fresh confirmed closeout OR idempotently resumes an existing persisted operationId.
   */
  async executeOrResume({
    issueId,
    operationId = '',
    confirmed = false,
    timeEntry = undefined,
    issueUpdate = undefined,
    expectedUpdatedOnUtc = '',
    workspaceRoot = null,
  } = {}) {
    if (confirmed !== true) {
      throw new DomainValidationError('结单动作包必须经用户预览并显式确认（confirmed: true）后方可执行', {
        statusCode: 400,
        code: 'CONFIRMATION_REQUIRED',
      });
    }
    this.guardrails.assertProfileWriteAllowed();

    const id = Number(issueId);
    if (typeof issueId === 'boolean' || !Number.isInteger(id) || id <= 0) {
      throw new DomainValidationError(`非法的单据号: ${String(issueId)}`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    const opId = String(operationId || '').trim() || `closeout-${crypto.randomBytes(8).toString('hex')}`;
    const ledgerKey = makeCloseoutLedgerKey(this.client.baseUrl, id, opId);

    // Prevent concurrent overlapping execute/abandon calls for the same operationId
    if (this._inFlightOps.has(opId)) {
      throw new DomainValidationError(`结单操作 ${opId} 正在执行中，请勿并发重复提交`, {
        statusCode: 409,
        code: 'CLOSEOUT_IN_PROGRESS',
      });
    }
    this._inFlightOps.add(opId);

    try {
      // Prime status catalog once on cold runtimes so custom status names/IDs resolve accurately
      await this.client.getIssueStatuses().catch(() => []);

      let record = await this.ledger.getByKey(ledgerKey);

      if (record && record.status === 'completed') {
        const rawLatest = await this.client.getRawIssueDetail(id);
        const latestIssue = await this.guardrails._hydrateRawDetail(rawLatest, { workspaceRoot });
        return {
          status: 'completed',
          deduped: true,
          ledger: record,
          issue: latestIssue,
          warnings: record.step2?.warnings || [],
        };
      }

      if (record && String(record.status || '').startsWith('abandoned')) {
        throw new DomainValidationError(`结单操作 ${opId} 已标记放弃，请新建结单提案后重试`, {
          statusCode: 409,
          code: 'CLOSEOUT_ALREADY_ABANDONED',
          payload: { code: 'CLOSEOUT_ALREADY_ABANDONED', ledger: record },
        });
      }

      // Fresh execution: full client-side pre-flight & watermark capture BEFORE any mutation
      if (!record) {
        const normalizedTe = this._normalizeTimeEntryInput(timeEntry, id);
        const rawIssue = await this.client.getRawIssueDetail(id);
        this.guardrails.assertProfileWriteAllowed();

        const issueProjectId = Number(rawIssue?.project?.id || 0);
        if (normalizedTe) {
          await this.guardrails.assertTimeTrackingEnabled({ project: issueProjectId || null });
        }
        const preparedStep2 = this._prepareStep2Update({
          rawIssue,
          issueUpdate: issueUpdate || {},
          expectedUpdatedOnUtc,
        });
        const watermarks = await this._captureWatermarks({ rawIssue, timeEntry: normalizedTe });

        record = await this.ledger.upsert({
          key: ledgerKey,
          operationId: opId,
          instanceBaseUrl: this.client.baseUrl,
          issueId: id,
          projectId: issueProjectId || null,
          status: 'in_progress',
          watermarks,
          submitted: {
            hasTimeEntry: Boolean(normalizedTe),
            timeEntry: normalizedTe,
            issueUpdate: preparedStep2,
          },
          step1: {
            status: normalizedTe ? 'pending' : 'skipped',
            timeEntryId: null,
            reconciled: false,
            error: null,
          },
          step2: {
            status: 'pending',
            journalId: null,
            reconciled: false,
            silentlyDroppedFieldIds: [],
            warnings: [],
            error: null,
          },
        });
      } else {
        // Resuming after deterministic Step-1 failure (NEVER when `uncertain`!): allow patching/clearing `timeEntry`
        if (record.step1.status === 'failed' && timeEntry !== undefined) {
          const normalizedTe = this._normalizeTimeEntryInput(timeEntry, id);
          const rawIssue = await this.client.getRawIssueDetail(id);
          this.guardrails.assertProfileWriteAllowed();
          const issueProjectId = Number(rawIssue?.project?.id || record.projectId || 0);
          if (normalizedTe) {
            await this.guardrails.assertTimeTrackingEnabled({ project: issueProjectId || null });
          }
          const refreshedWm = await this._captureWatermarks({ rawIssue, timeEntry: normalizedTe });
          record.watermarks = { ...record.watermarks, ...refreshedWm };
          record.submitted.hasTimeEntry = Boolean(normalizedTe);
          record.submitted.timeEntry = normalizedTe;
          record.step1 = {
            status: normalizedTe ? 'pending' : 'skipped',
            timeEntryId: null,
            reconciled: false,
            error: null,
          };
          record.status = 'in_progress';
          record = await this.ledger.upsert(record);
        }

        // Resuming after deterministic Step-2 failure: allow patching Step-2 params and refresh `preStepLastJournalId`
        if (record.step2.status === 'failed') {
          const rawIssue = await this.client.getRawIssueDetail(id);
          this.guardrails.assertProfileWriteAllowed();
          const hasPatchedStatusName =
            typeof issueUpdate?.statusName === 'string' && issueUpdate.statusName.trim().length > 0;
          const mergedPatch = {
            ...(issueUpdate?.statusId !== undefined
              ? { statusId: issueUpdate.statusId }
              : hasPatchedStatusName
                ? { statusName: issueUpdate.statusName }
                : { statusId: record.submitted.issueUpdate.targetStatusId }),
            branch: issueUpdate?.branch,
            customFields: {
              ...(record.submitted.issueUpdate.customFields || {}),
              ...(issueUpdate?.customFields || {}),
            },
            commentMd:
              issueUpdate && issueUpdate.commentMd !== undefined
                ? issueUpdate.commentMd
                : record.submitted.issueUpdate.commentMd,
            appendAiNote:
              issueUpdate && issueUpdate.appendAiNote !== undefined
                ? issueUpdate.appendAiNote
                : record.submitted.issueUpdate.appendAiNote,
          };
          const rePrepared = this._prepareStep2Update({
            rawIssue,
            issueUpdate: mergedPatch,
            expectedUpdatedOnUtc,
          });
          let latestJournalId = Number(record.watermarks?.preStepLastJournalId || 0);
          for (const j of Array.isArray(rawIssue.journals) ? rawIssue.journals : []) {
            const jid = Number(j?.id || 0);
            if (Number.isInteger(jid) && jid > latestJournalId) latestJournalId = jid;
          }
          record.watermarks.preStepLastJournalId = latestJournalId;
          record.submitted.issueUpdate = rePrepared;
          record.step2.status = 'pending';
          record.step2.error = null;
          record.status = 'in_progress';
          record = await this.ledger.upsert(record);
        }
      }

      // ==========================
      // STEP 1 (Optional): POST /time_entries.json
      // ==========================
      if (record.submitted.hasTimeEntry && record.step1.status !== 'succeeded' && record.step1.status !== 'skipped') {
        if (record.step1.status === 'uncertain') {
          const reconciled = await this._reconcileStep1(record);
          if (reconciled) {
            record.step1 = {
              status: 'succeeded',
              timeEntryId: reconciled.id,
              reconciled: true,
              error: null,
            };
            record = await this.ledger.upsert(record);
          }
        }

        if (record.step1.status !== 'succeeded') {
          // Persist `uncertain` BEFORE network write so a mid-flight crash/timeout is durably tracked
          record.step1.status = 'uncertain';
          record.step1.error = null;
          record.status = 'step1_uncertain';
          record = await this.ledger.upsert(record);

          const te = record.submitted.timeEntry;
          try {
            const createdTe = await this.client.createTimeEntry({
              issueId: te.issueId,
              spentOn: te.spentOn,
              hours: te.hours,
              activityId: te.activityId,
              comments: te.comments,
            });
            this.guardrails.invalidateHoursCache();
            record.step1 = {
              status: 'succeeded',
              timeEntryId: createdTe.id,
              reconciled: false,
              error: null,
            };
            record.status = 'in_progress';
            record = await this.ledger.upsert(record);
          } catch (err) {
            const transient = isLikelyTransientNetworkError(err);
            record.step1.status = transient ? 'uncertain' : 'failed';
            record.step1.error = err?.message || '登记工时失败';
            record.status = transient ? 'step1_uncertain' : 'step1_failed';
            record = await this.ledger.upsert(record);
            return {
              status: record.status,
              ledger: record,
              canResume: true,
              error: {
                code: err?.code || (transient ? 'STEP1_TIMEOUT_UNCERTAIN' : 'STEP1_FAILED'),
                message: record.step1.error,
              },
            };
          }
        }
      }

      // ==========================
      // STEP 2: Single atomic PUT /issues/:id.json
      // ==========================
      let reconciledRawIssue = null;
      if (record.step2.status === 'uncertain') {
        const rawCheck = await this.client.getRawIssueDetail(id);
        const matchedJournal = this._findReconciledStep2Journal(rawCheck, record);
        if (matchedJournal) {
          reconciledRawIssue = rawCheck;
          record.step2.status = 'succeeded';
          record.step2.journalId = Number(matchedJournal.id);
          record.step2.reconciled = true;
          record.step2.error = null;
          record = await this.ledger.upsert(record);
        }
      }

      if (record.step2.status !== 'succeeded') {
        // Persist `uncertain` BEFORE network write so a timeout/crash can reconcile journals safely
        record.step2.status = 'uncertain';
        record.step2.error = null;
        record.status = 'step2_uncertain';
        record = await this.ledger.upsert(record);

        const upd = record.submitted.issueUpdate;
        const putPayload = {};
        if (upd.targetStatusId) putPayload.status_id = upd.targetStatusId;
        if (Array.isArray(upd.serializedCustomFields) && upd.serializedCustomFields.length > 0) {
          putPayload.custom_fields = upd.serializedCustomFields;
        }
        if (upd.formattedNotes) {
          putPayload.notes = upd.formattedNotes;
        }

        try {
          await this.client.putIssue(id, putPayload);
        } catch (err) {
          if (err instanceof RedmineHttpError && err.statusCode === 422) {
            const rawForDiag = await this.client.getRawIssueDetail(id).catch(() => ({
              project: { id: record.projectId },
              status: { id: upd.preStatusId },
              custom_fields: [],
            }));
            const missingFields = this.transitions.diagnoseMissingFields({
              rawIssue: rawForDiag,
              targetStatusId: upd.targetStatusId,
              submittedCustomFields: upd.customFields,
              upstreamErrors: err.upstreamErrors,
              nowMs: this.nowFn(),
            });
            record.step2.status = 'failed';
            record.step2.error = err.message || '状态流转或保存缺少必填字段';
            record.status = record.step1.timeEntryId ? 'step1_done_step2_failed' : 'step2_failed';
            record = await this.ledger.upsert(record);
            return {
              status: record.status,
              ledger: record,
              canResume: true,
              error: {
                code: 'MISSING_REQUIRED_FIELDS',
                message: record.step2.error,
                missingFields,
              },
            };
          }
          const transient = isLikelyTransientNetworkError(err);
          record.step2.status = transient ? 'uncertain' : 'failed';
          record.step2.error = err?.message || '更新单据失败';
          record.status = transient
            ? 'step2_uncertain'
            : record.step1.timeEntryId
              ? 'step1_done_step2_failed'
              : 'step2_failed';
          record = await this.ledger.upsert(record);
          return {
            status: record.status,
            ledger: record,
            canResume: true,
            error: {
              code: err?.code || (transient ? 'STEP2_TIMEOUT_UNCERTAIN' : 'STEP2_FAILED'),
              message: record.step2.error,
            },
          };
        }
      }

      // Post-PUT (or post-reconcile) authoritative read-back: verify target status (only on fresh PUT,
      // NOT when already reconciled via journal proof after a later QA transition!) and detect dropped readonly fields.
      const rawAfter = reconciledRawIssue || (await this.client.getRawIssueDetail(id));
      const upd = record.submitted.issueUpdate;
      if (!record.step2.reconciled && upd.targetStatusId && Number(rawAfter.status?.id) !== Number(upd.targetStatusId)) {
        record.step2.status = 'failed';
        record.step2.error = `当前账号工作流不允许流转至 "${upd.targetStatusLabelZh || upd.targetStatusId}"`;
        record.status = record.step1.timeEntryId ? 'step1_done_step2_failed' : 'step2_failed';
        record = await this.ledger.upsert(record);
        return {
          status: record.status,
          ledger: record,
          canResume: true,
          error: {
            code: 'WORKFLOW_TRANSITION_DENIED',
            message: record.step2.error,
          },
        };
      }

      const droppedFields = [];
      if (
        Array.isArray(upd.serializedCustomFields) &&
        upd.serializedCustomFields.length > 0 &&
        Array.isArray(rawAfter.custom_fields)
      ) {
        const afterById = new Map(rawAfter.custom_fields.map((cf) => [Number(cf.id), cf.value]));
        for (const sent of upd.serializedCustomFields) {
          const actual = afterById.get(Number(sent.id));
          if (normalizeCfCompareValue(sent.value) !== normalizeCfCompareValue(actual)) {
            droppedFields.push(Number(sent.id));
          }
        }
      }

      const warnings = [];
      if (droppedFields.length > 0) {
        const observedFields =
          typeof this.client.getObservedCustomFieldsMap === 'function'
            ? this.client.getObservedCustomFieldsMap()
            : new Map();
        const fieldLabels = droppedFields.map((fid) => {
          const fm = getFieldMetaById(this.client.profile, fid);
          const obs = observedFields.get(fid);
          return fm?.expectedName || (obs ? String(obs).trim() : customFieldKey(fid));
        });
        warnings.push(
          `写后回读告警：目标状态（可能为关闭只读态）导致自定义字段（${fieldLabels.join('、')}）被服务端静默丢弃，请核对或先在开放态补填。`
        );
      }
      if (upd.formatWarning) {
        warnings.push(upd.formatWarning);
      }

      const journalsAfter = Array.isArray(rawAfter.journals) ? rawAfter.journals : [];
      const lastJournalId =
        record.step2.journalId ||
        (journalsAfter.length > 0 ? Number(journalsAfter[journalsAfter.length - 1]?.id || 0) : null);

      record.step2 = {
        status: 'succeeded',
        journalId: lastJournalId,
        reconciled: Boolean(record.step2.reconciled),
        silentlyDroppedFieldIds: droppedFields,
        warnings,
        error: null,
      };
      record.status = 'completed';
      record = await this.ledger.upsert(record);

      const latestIssue = await this.guardrails._hydrateRawDetail(rawAfter, { workspaceRoot });
      return {
        status: 'completed',
        ledger: record,
        issue: latestIssue,
        warnings,
      };
    } finally {
      this._inFlightOps.delete(opId);
    }
  }

  /**
   * Abandons an unfinished closeout operation.
   * - Fail-closed: NEVER swallows reconciliation errors on `step1_uncertain` or `step2_uncertain`
   *   so a real time entry is never silently orphaned and an already-closed issue is never abandoned.
   * - Idempotent on already `abandoned` / `abandoned_compensated` records.
   * - Requires explicit double confirmation (`compensateDeleteTimeEntry: true && confirmCompensationDelete: true`)
   *   before calling `DELETE /time_entries/:id.json`.
   */
  async abandonOperation({
    operationId,
    issueId = null,
    compensateDeleteTimeEntry = false,
    confirmCompensationDelete = false,
  } = {}) {
    const opId = String(operationId || '').trim();
    if (!opId) {
      throw new DomainValidationError('缺少结单操作标识 operationId', { statusCode: 400, code: 'INVALID_PARAMS' });
    }
    if (this._inFlightOps.has(opId)) {
      throw new DomainValidationError(`结单操作 ${opId} 正在执行中，请稍后再放弃`, {
        statusCode: 409,
        code: 'CLOSEOUT_IN_PROGRESS',
      });
    }
    this._inFlightOps.add(opId);

    try {
      let record = await this.ledger.getByOperationId(this.client.baseUrl, opId, { issueId });
      if (!record) {
        throw new DomainValidationError(`未找到结单账本记录: ${opId}`, { statusCode: 404, code: 'NOT_FOUND' });
      }
      if (record.status === 'completed') {
        throw new DomainValidationError('已完成的结单操作无法放弃', { statusCode: 409, code: 'ALREADY_COMPLETED' });
      }
      if (record.status === 'abandoned' || record.status === 'abandoned_compensated') {
        return {
          status: record.status,
          deduped: true,
          ledger: record,
          orphanTimeEntryId: record.status === 'abandoned_compensated' ? Number(record.step1?.timeEntryId || 0) || null : null,
          compensationExecuted: record.status === 'abandoned_compensated',
          requiresDoubleConfirmation: false,
          message:
            record.status === 'abandoned_compensated'
              ? `该结单操作已放弃并完成工时 #${record.step1?.timeEntryId} 补偿删除。`
              : '该结单操作此前已标记放弃。',
        };
      }

      // Fail-closed reconciliation for uncertain Step 2: if Step 2 already landed on Redmine,
      // mark the closeout completed and block abandoning/deleting its time entry!
      if (record.step2?.status === 'uncertain') {
        let rawCheck;
        try {
          rawCheck = await this.client.getRawIssueDetail(record.issueId);
        } catch (err) {
          throw new DomainValidationError(
            `无法连接 Redmine 核对步骤 2 是否已落地，已拒绝放弃以避免误删已结单工时：${err?.message || '网络异常'}`,
            { statusCode: 503, code: 'RECONCILE_FAILED' }
          );
        }
        const matchedJournal = this._findReconciledStep2Journal(rawCheck, record);
        if (matchedJournal) {
          record.step2 = {
            ...record.step2,
            status: 'succeeded',
            journalId: Number(matchedJournal.id),
            reconciled: true,
            error: null,
          };
          record.status = 'completed';
          record = await this.ledger.upsert(record);
          throw new DomainValidationError(
            `核对发现步骤 2 已在 Redmine 落地（日志 #${matchedJournal.id}），已标记结单完成并阻止放弃。`,
            { statusCode: 409, code: 'ALREADY_COMPLETED', payload: { code: 'ALREADY_COMPLETED', ledger: record } }
          );
        }
      }

      // Fail-closed reconciliation for uncertain Step 1: NEVER swallow errors into `orphanTimeEntryId: null`!
      if (record.step1?.status === 'uncertain') {
        let reconciled;
        try {
          reconciled = await this._reconcileStep1(record);
        } catch (err) {
          throw new DomainValidationError(
            `无法连接 Redmine 核对步骤 1 工时是否已登记，已阻断放弃以防静默遗留工时：${err?.message || '网络异常'}`,
            { statusCode: 503, code: 'RECONCILE_FAILED' }
          );
        }
        if (reconciled) {
          record.step1 = {
            status: 'succeeded',
            timeEntryId: reconciled.id,
            reconciled: true,
            error: null,
          };
          record = await this.ledger.upsert(record);
        }
      }

      const timeEntryId = Number(record.step1?.timeEntryId || 0);
      if (timeEntryId > 0 && record.step1.status !== 'compensated') {
        if (!(compensateDeleteTimeEntry === true && confirmCompensationDelete === true)) {
          record.status = 'abandoned_pending_compensation';
          record = await this.ledger.upsert(record);
          return {
            status: record.status,
            ledger: record,
            orphanTimeEntryId: timeEntryId,
            compensationExecuted: false,
            requiresDoubleConfirmation: true,
            message: `已放弃结单，但步骤 1 已登记工时记录 #${timeEntryId}。如需撤销请二次确认执行补偿删除（DELETE /time_entries/${timeEntryId}.json），或在 Redmine 中手工核销该工时。`,
          };
        }

        try {
          await this.client.deleteTimeEntry(timeEntryId);
          this.guardrails.invalidateHoursCache();
          record.step1.status = 'compensated';
          record.status = 'abandoned_compensated';
          record = await this.ledger.upsert(record);
          return {
            status: record.status,
            ledger: record,
            orphanTimeEntryId: timeEntryId,
            compensationExecuted: true,
            requiresDoubleConfirmation: false,
            message: `已放弃结单并成功补偿删除工时记录 #${timeEntryId}。`,
          };
        } catch (err) {
          record.status = 'abandoned_pending_compensation';
          record.step1.error = err?.message || '补偿删除工时失败';
          record = await this.ledger.upsert(record);
          return {
            status: record.status,
            ledger: record,
            orphanTimeEntryId: timeEntryId,
            compensationExecuted: false,
            requiresDoubleConfirmation: false,
            error: {
              code: err?.code || 'COMPENSATION_DELETE_FAILED',
              message: `补偿删除工时 #${timeEntryId} 失败（${err?.message || '服务端拒绝'}），请前往 Redmine 手工处理该工时记录。`,
            },
          };
        }
      }

      record.status = 'abandoned';
      record = await this.ledger.upsert(record);
      return {
        status: 'abandoned',
        ledger: record,
        orphanTimeEntryId: null,
        compensationExecuted: false,
        requiresDoubleConfirmation: false,
        message: '已放弃本次结单（无遗留工时记录）。',
      };
    } finally {
      this._inFlightOps.delete(opId);
    }
  }
}
