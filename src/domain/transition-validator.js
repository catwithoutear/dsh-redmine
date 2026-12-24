import {
  DEFAULT_STANDARD_STATUS_CATALOG,
  customFieldKey,
  formatDateInTimezone,
  getStatusMetadataById,
  resolveStatusAlias,
  toPublicStatusDto,
} from '../constants.js';
import {
  findFieldMetaByNameOrKey,
  findSubissueTemplate,
  getBranchFieldId,
  getFieldMetaById,
  getMatchingTransitionRequiredFieldIds,
  getMultiAssigneeFieldId,
  resolveProfileForProject,
} from '../profile.js';
import { RedmineHttpError } from '../adapters/redmine-client.js';

export class DomainValidationError extends Error {
  constructor(message, { statusCode = 400, code = 'INVALID_PARAMS', payload = {} } = {}) {
    super(message);
    this.name = 'DomainValidationError';
    this.statusCode = statusCode;
    this.code = code;
    this.payload = payload;
  }
}

export class TransitionValidator {
  /**
   * @param {import('../adapters/redmine-client.js').RedmineClient} client
   * @param {import('../adapters/textile-macro-codec.js').TextileMacroCodec} codec
   * @param {{ assertProfileWriteAllowed?: () => void }} [opts]
   */
  constructor(client, codec, opts = {}) {
    this.client = client;
    this.codec = codec;
    this.assertProfileWriteAllowed =
      typeof opts.assertProfileWriteAllowed === 'function' ? opts.assertProfileWriteAllowed : () => {};
  }

  /**
   * Resolves bilingual `statusId` / `statusName` (e.g. `'Resolved'` or `'已解决'`) against discovered
   * dynamic instance statuses first, then standard semantics. Rejects conflicting pairs with `400 INVALID_STATUS_PARAMS`.
   */
  resolveTargetStatus({ statusId, statusName } = {}) {
    const hasId = statusId !== undefined && statusId !== null && statusId !== '';
    const hasName = statusName !== undefined && statusName !== null && String(statusName).trim() !== '';
    if (!hasId && !hasName) return null;

    const dynamicStatuses = typeof this.client?.getCachedStatuses === 'function' ? this.client.getCachedStatuses() : [];
    const catalogById = new Map(dynamicStatuses.map((s) => [Number(s.id), s]));

    let byIdMeta = null;
    if (hasId) {
      const numericId = typeof statusId === 'boolean' ? NaN : Number(statusId);
      if (!Number.isInteger(numericId) || numericId <= 0) {
        throw new DomainValidationError(`非法的目标状态 ID: ${statusId}`, {
          statusCode: 400,
          code: 'INVALID_STATUS_PARAMS',
        });
      }
      byIdMeta = getStatusMetadataById(numericId, '', { catalogById });
    }

    let byNameMeta = null;
    if (hasName) {
      const matched = resolveStatusAlias(String(statusName), dynamicStatuses);
      if (!matched) {
        throw new DomainValidationError(`无法识别的状态名称: "${statusName}"`, {
          statusCode: 400,
          code: 'INVALID_STATUS_PARAMS',
        });
      }
      byNameMeta = matched;
    }

    if (byIdMeta && byNameMeta && byIdMeta.id !== byNameMeta.id) {
      throw new DomainValidationError(
        `statusId (${byIdMeta.id}) 与 statusName ("${statusName}" -> ${byNameMeta.id}) 指向不同状态`,
        {
          statusCode: 400,
          code: 'INVALID_STATUS_PARAMS',
        }
      );
    }

    return byNameMeta || byIdMeta;
  }

  /**
   * Strictly extracts `allowed_statuses` from live detail payload (Redmine 5.0+):
   * - Uses `'allowed_statuses' in rawIssue` (own property check) so a legitimate empty array `[]`
   *   (no edit permission or terminal state) is NEVER misclassified as an old Redmine fallback.
   * - Falls back to dynamically fetched `/issue_statuses.json` (or standard statuses) ONLY when
   *   the `allowed_statuses` key is absent from the response.
   */
  extractAllowedStatuses(rawIssue) {
    if (
      rawIssue &&
      Object.prototype.hasOwnProperty.call(rawIssue, 'allowed_statuses') &&
      Array.isArray(rawIssue.allowed_statuses)
    ) {
      return {
        allowedStatuses: rawIssue.allowed_statuses.map((s) => {
          const meta = this.client.resolveStatusMetadata(s);
          return toPublicStatusDto({
            ...meta,
            name: String(s?.name || meta.name),
          });
        }),
        allowedStatusesSource: 'upstream',
      };
    }

    const dynamicStatuses = typeof this.client?.getCachedStatuses === 'function' ? this.client.getCachedStatuses() : [];
    const fallbackList = dynamicStatuses.length > 0 ? dynamicStatuses : DEFAULT_STANDARD_STATUS_CATALOG;
    return {
      allowedStatuses: fallbackList.map(toPublicStatusDto),
      allowedStatusesSource: 'static_fallback',
    };
  }

  /**
   * Converts dynamic custom-field patches (`cf_<id>`, `extraFields`, `byId`) into Redmine's
   * numeric `{ id, value }[]` wire payload with zero hardcoded instance field IDs.
   */
  serializeCustomFieldsForRedmine(customFieldsPatch = {}) {
    if (!customFieldsPatch || typeof customFieldsPatch !== 'object') return [];
    const profile = this.client?.profile;
    const multiAssigneeFieldId = getMultiAssigneeFieldId(profile);
    const serialized = [];
    const seenCfIds = new Set();

    const pushField = (cfId, val) => {
      if (!Number.isInteger(cfId) || cfId <= 0 || val === undefined || seenCfIds.has(cfId)) return;
      seenCfIds.add(cfId);
      const fm = getFieldMetaById(profile, cfId);
      const isMultiple = Boolean(fm?.multiple || cfId === multiAssigneeFieldId);
      serialized.push({
        id: cfId,
        value: isMultiple
          ? Array.isArray(val)
            ? val.map(String)
            : val
              ? [String(val)]
              : []
          : Array.isArray(val)
            ? val.map(String)
            : String(val ?? ''),
      });
    };

    for (const [rawKey, val] of Object.entries(customFieldsPatch)) {
      const m = /^cf_(\d+)$/i.exec(rawKey);
      if (m) {
        pushField(Number(m[1]), val);
      }
    }

    if (customFieldsPatch.byId && typeof customFieldsPatch.byId === 'object') {
      for (const [rawId, entry] of Object.entries(customFieldsPatch.byId)) {
        const cfId = Number(rawId);
        const val = entry && typeof entry === 'object' && !Array.isArray(entry) && 'value' in entry ? entry.value : entry;
        pushField(cfId, val);
      }
    }

    if (customFieldsPatch.extraFields && typeof customFieldsPatch.extraFields === 'object') {
      for (const [rawId, val] of Object.entries(customFieldsPatch.extraFields)) {
        pushField(Number(rawId), val);
      }
    }
    return serialized;
  }

  /**
   * Diagnoses missing required fields from upstream `422` errors + Profile `transitionRequiredFields` rules.
   * Suggestions are returned purely as opt-in `suggestion` hints (NEVER pre-filled into form values).
   */
  diagnoseMissingFields({
    rawIssue = null,
    targetStatusId = null,
    submittedCustomFields = {},
    upstreamErrors = [],
    nowMs = Date.now(),
  }) {
    const profile = this.client?.profile;
    const observedFields = typeof this.client?.getObservedCustomFieldsMap === 'function'
      ? this.client.getObservedCustomFieldsMap()
      : new Map();
    const currentCfs = rawIssue ? this.client.normalizeCustomFields(rawIssue.custom_fields) : {};
    const effective = { ...currentCfs, ...submittedCustomFields };
    const diagnosticsByKey = new Map();

    const addDiag = (meta, suggestion = undefined) => {
      if (!diagnosticsByKey.has(meta.key)) {
        diagnosticsByKey.set(meta.key, {
          key: meta.key,
          cfId: meta.id,
          label: meta.label,
          ...(meta.format ? { format: meta.format } : {}),
          ...(Array.isArray(meta.options) && meta.options.length > 0 ? { options: [...meta.options] } : {}),
          ...(suggestion ? { suggestion } : {}),
        });
      }
    };

    const defaultSuggestionFor = (cfId) => {
      const mapping = profile?.fieldMapping || {};
      const fm = getFieldMetaById(profile, cfId);
      if (cfId === mapping.completionDateFieldId || fm?.format === 'date') {
        return formatDateInTimezone(nowMs, this.client?.config?.timezone);
      }
      if (cfId === mapping.progressNoteFieldId) {
        const branch = String(effective.branch || '').trim();
        return branch ? `已完成代码修改与自测（分支 ${branch}）` : undefined;
      }
      return undefined;
    };

    const resolveMetaById = (cfId) => {
      const fm = getFieldMetaById(profile, cfId);
      const observedName = observedFields.get(cfId);
      return {
        id: cfId,
        key: customFieldKey(cfId),
        label: fm?.expectedName || (observedName ? String(observedName).trim() : customFieldKey(cfId)),
        format: fm?.format || 'string',
        options: fm?.options,
      };
    };

    // 1. Parse explicit upstream 422 error lines (immune to trailing spaces via `.trim().toLowerCase()`)
    for (const errLine of upstreamErrors) {
      const cleaned = String(errLine || '').trim();
      if (!cleaned) continue;
      const prefixMatch = /^(.+?)\s+(?:cannot be blank|不能为空|is required|is invalid|必须填写)/i.exec(cleaned);
      const candidateName = prefixMatch ? prefixMatch[1].trim() : cleaned;
      const matchedMeta = findFieldMetaByNameOrKey(profile, candidateName, observedFields);
      if (matchedMeta) {
        addDiag(matchedMeta, defaultSuggestionFor(matchedMeta.id));
        continue;
      }
      // Scan Profile fieldMeta & observed names as substring fallback
      let foundSub = false;
      for (const fm of profile?.fieldMeta || []) {
        const names = [fm.expectedName, ...(fm.expectedAliases || [])].filter(Boolean);
        if (names.some((n) => cleaned.toLowerCase().includes(String(n).trim().toLowerCase()))) {
          addDiag(resolveMetaById(fm.id), defaultSuggestionFor(fm.id));
          foundSub = true;
          break;
        }
      }
      if (!foundSub) {
        for (const [id, obsName] of observedFields.entries()) {
          if (obsName && cleaned.toLowerCase().includes(obsName.trim().toLowerCase())) {
            addDiag(resolveMetaById(id), defaultSuggestionFor(id));
            break;
          }
        }
      }
    }

    // 2. Complement with Profile `transitionRequiredFields` rules for this (project, tracker, fromStatus, toStatus)
    const ruleFieldIds = getMatchingTransitionRequiredFieldIds(profile, {
      projectId: rawIssue?.project?.id ? Number(rawIssue.project.id) : null,
      trackerId: rawIssue?.tracker?.id ? Number(rawIssue.tracker.id) : null,
      fromStatusId: rawIssue?.status?.id ? Number(rawIssue.status.id) : null,
      toStatusId: targetStatusId ? Number(targetStatusId) : null,
    });
    for (const fid of ruleFieldIds) {
      const key = customFieldKey(fid);
      const val = effective[key] ?? effective.extraFields?.[fid];
      const isEmpty = Array.isArray(val) ? val.length === 0 : !String(val ?? '').trim();
      if (isEmpty) {
        addDiag(resolveMetaById(fid), defaultSuggestionFor(fid));
      }
    }

    if (diagnosticsByKey.size === 0 && upstreamErrors.length > 0) {
      diagnosticsByKey.set('upstream_validation', {
        key: 'upstream_validation',
        label: upstreamErrors.join('；'),
      });
    }

    return [...diagnosticsByKey.values()];
  }

  /**
   * Executes a guarded issue update:
   * - Enforces Profile write guard (`instanceBaseUrl` hard block / fail-closed env / unacked drift)
   * - Validates bilingual status params (`400 INVALID_STATUS_PARAMS`)
   * - Checks `expectedUpdatedOnUtc` (`409 STALE_ISSUE`)
   * - Formats `commentMd` via read/write-split `formatOutgoingText`
   * - Maps `422` to structured `MISSING_REQUIRED_FIELDS`
   * - Performs mandatory post-`PUT` `GET` read-back to catch silent workflow rejections (`409 WORKFLOW_TRANSITION_DENIED`)
   *   and silent readonly custom-field drops on closed statuses.
   */
  async updateIssueGuarded({
    issueId,
    statusId,
    statusName,
    customFields,
    commentMd,
    appendAiNote = false,
    uploads,
    expectedUpdatedOnUtc,
    hydrateDetailFn,
    nowMs = Date.now(),
  }) {
    this.assertProfileWriteAllowed();
    const targetStatus = this.resolveTargetStatus({ statusId, statusName });
    const rawBefore = await this.client.getRawIssueDetail(issueId);
    // Re-check after observing live custom field names on a cold runtime before any write
    this.assertProfileWriteAllowed();

    const expectedTrimmed = typeof expectedUpdatedOnUtc === 'string' ? expectedUpdatedOnUtc.trim() : '';
    const actualTrimmed = String(rawBefore.updated_on || '').trim();
    const expectedEpoch = expectedTrimmed ? Date.parse(expectedTrimmed) : NaN;
    const actualEpoch = actualTrimmed ? Date.parse(actualTrimmed) : NaN;
    const timestampsDiffer =
      expectedTrimmed !== '' &&
      (!Number.isNaN(expectedEpoch) && !Number.isNaN(actualEpoch)
        ? expectedEpoch !== actualEpoch
        : actualTrimmed !== expectedTrimmed);
    if (timestampsDiffer) {
      const latestIssue = await hydrateDetailFn(rawBefore);
      throw new DomainValidationError('单据已被他人更新，请核对最新内容后再提交', {
        statusCode: 409,
        code: 'STALE_ISSUE',
        payload: {
          code: 'STALE_ISSUE',
          message: '单据已被他人更新，请核对最新内容后再提交',
          partiallyApplied: false,
          latestIssue,
        },
      });
    }

    const putPayload = {};
    if (targetStatus) {
      putPayload.status_id = targetStatus.id;
    }

    const serializedCfs = this.serializeCustomFieldsForRedmine(customFields);
    if (serializedCfs.length > 0) {
      putPayload.custom_fields = serializedCfs;
    }

    const trimmedComment = typeof commentMd === 'string' ? commentMd.trim() : '';
    let formatWarning = '';
    if (trimmedComment) {
      if (typeof this.codec.formatOutgoingText === 'function') {
        const formatted = this.codec.formatOutgoingText(trimmedComment, {
          textFormatting: this.client?.config?.textFormatting || 'auto',
          appendAiNote,
        });
        putPayload.notes = formatted.text;
        formatWarning = formatted.formatWarning || '';
      } else {
        putPayload.notes = this.codec.markdownToTextile(trimmedComment, { appendAiNote });
      }
    }

    if (Array.isArray(uploads) && uploads.length > 0) {
      putPayload.uploads = uploads.map((u) => ({
        token: String(u.token),
        filename: String(u.filename),
        content_type: String(u.contentType || 'application/octet-stream'),
      }));
    }

    try {
      await this.client.putIssue(issueId, putPayload);
    } catch (err) {
      if (err instanceof RedmineHttpError && err.statusCode === 422) {
        const missingFields = this.diagnoseMissingFields({
          rawIssue: rawBefore,
          targetStatusId: targetStatus?.id ?? null,
          submittedCustomFields: customFields,
          upstreamErrors: err.upstreamErrors,
          nowMs,
        });
        throw new DomainValidationError('状态流转或保存缺少必填字段', {
          statusCode: 422,
          code: 'MISSING_REQUIRED_FIELDS',
          payload: {
            code: 'MISSING_REQUIRED_FIELDS',
            missingFields,
          },
        });
      }
      throw err;
    }

    const rawAfter = await this.client.getRawIssueDetail(issueId);
    const latestIssue = await hydrateDetailFn(rawAfter);

    if (targetStatus && Number(rawAfter.status?.id) !== targetStatus.id) {
      const partiallyApplied = Boolean(
        putPayload.notes || serializedCfs.length > 0 || (Array.isArray(uploads) && uploads.length > 0)
      );
      throw new DomainValidationError(
        `当前账号工作流不允许流转至 "${targetStatus.displayLabelZh} (${targetStatus.name})"`,
        {
          statusCode: 409,
          code: 'WORKFLOW_TRANSITION_DENIED',
          payload: {
            code: 'WORKFLOW_TRANSITION_DENIED',
            message: `当前账号工作流不允许流转至 "${targetStatus.displayLabelZh} (${targetStatus.name})"`,
            partiallyApplied,
            latestIssue,
          },
        }
      );
    }

    // Detect silently dropped custom fields (e.g., readonly fields on closed statuses)
    const droppedFields = [];
    if (serializedCfs.length > 0 && Array.isArray(rawAfter.custom_fields)) {
      const afterById = new Map(rawAfter.custom_fields.map((cf) => [Number(cf.id), cf.value]));
      for (const sent of serializedCfs) {
        const actual = afterById.get(sent.id);
        const sentNorm = Array.isArray(sent.value) ? sent.value.map(String).sort().join(',') : String(sent.value ?? '');
        const actNorm = Array.isArray(actual) ? actual.map(String).sort().join(',') : String(actual ?? '');
        if (sentNorm !== actNorm) {
          droppedFields.push(sent.id);
        }
      }
    }

    if (droppedFields.length > 0 || formatWarning) {
      return {
        ...latestIssue,
        ...(droppedFields.length > 0 ? { silentlyDroppedFieldIds: droppedFields } : {}),
        ...(formatWarning ? { formatWarning } : {}),
      };
    }

    return latestIssue;
  }

  /**
   * Generalized guarded child sub-issue creation driven by Profile `subissueTemplates`
   * (named `templateKey` or explicit `trackerId`). Enforces `copyFieldIds`, `defaultCustomFields`,
   * `requiredFieldIds`, `projectOverrides[]`, and Profile anti-drift write guards.
   */
  async createSubissueGuarded({
    parentIssueId,
    templateKey = '',
    trackerId = null,
    subject,
    customFields = {},
    assigneeId,
    hydrateDetailFn,
    ...legacyFields
  }) {
    this.assertProfileWriteAllowed();
    const pid = Number(parentIssueId);
    if (typeof parentIssueId === 'boolean' || !Number.isInteger(pid) || pid <= 0) {
      throw new DomainValidationError('非法的父单据编号', { statusCode: 400, code: 'INVALID_PARAMS' });
    }
    if (trackerId !== null && trackerId !== undefined && trackerId !== '') {
      const tidCheck = Number(trackerId);
      if (typeof trackerId === 'boolean' || !Number.isInteger(tidCheck) || tidCheck <= 0) {
        throw new DomainValidationError(`非法的 Tracker ID: ${String(trackerId)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }
    if (assigneeId !== null && assigneeId !== undefined && assigneeId !== '') {
      const aidCheck = Number(assigneeId);
      if (typeof assigneeId === 'boolean' || !Number.isInteger(aidCheck) || aidCheck <= 0) {
        throw new DomainValidationError(`非法的指派人 ID: ${String(assigneeId)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }
    const parentRaw = await this.client.getRawIssueDetail(pid);
    // Re-check after observing live custom field names on a cold runtime before creating sub-issue
    this.assertProfileWriteAllowed();

    const parentProjectId = Number(parentRaw?.project?.id || 0);
    const profile = this.client?.profile;
    const effectiveProfile = resolveProfileForProject(profile, parentProjectId || null);
    const availableKeys = (effectiveProfile?.subissueTemplates || []).map((t) => t.key).filter(Boolean);
    const cleanKey = typeof templateKey === 'string' ? templateKey.trim() : '';
    let template = null;
    if (cleanKey) {
      template = findSubissueTemplate(profile, cleanKey, { projectId: parentProjectId || null });
      // When caller explicitly requests a named templateKey that does not exist in this project's Profile,
      // fail explicitly rather than silently dropping the template's requiredFieldIds/copyFieldIds.
      if (!template && !(Number(trackerId) > 0 && cleanKey === 'test')) {
        const availHint =
          availableKeys.length > 0
            ? `当前项目可用模板 key: ${availableKeys.join(', ')}。`
            : '当前项目未配置任何 subissueTemplates。';
        throw new DomainValidationError(`未找到子单模板 "${cleanKey}"。${availHint}`, {
          statusCode: 422,
          code: 'SUBISSUE_TEMPLATE_NOT_CONFIGURED',
          payload: {
            code: 'SUBISSUE_TEMPLATE_NOT_CONFIGURED',
            templateKey: cleanKey,
            availableTemplateKeys: availableKeys,
            projectId: parentProjectId || undefined,
            message: `未找到子单模板 "${cleanKey}"。${availHint}`,
          },
        });
      }
    } else if (!(Number(trackerId) > 0) && availableKeys.length > 0) {
      template = findSubissueTemplate(profile, availableKeys[0], { projectId: parentProjectId || null });
    }
    const resolvedTrackerId =
      Number(trackerId) > 0 ? Number(trackerId) : template?.trackerId ? Number(template.trackerId) : 0;

    if (!resolvedTrackerId) {
      const keyLabel = cleanKey || '(default)';
      const availHint =
        availableKeys.length > 0
          ? `当前项目可用模板 key: ${availableKeys.join(', ')}。`
          : '当前项目未配置任何 subissueTemplates，请传入显式 trackerId 或在 Profile 中配置模板。';
      throw new DomainValidationError(
        `未找到子单模板 "${keyLabel}"（且未指定 trackerId）。${availHint}`,
        {
          statusCode: 422,
          code: 'SUBISSUE_TEMPLATE_NOT_CONFIGURED',
          payload: {
            code: 'SUBISSUE_TEMPLATE_NOT_CONFIGURED',
            templateKey: cleanKey || undefined,
            availableTemplateKeys: availableKeys,
            projectId: parentProjectId || undefined,
            message: `未找到子单模板 "${keyLabel}"。${availHint}`,
          },
        }
      );
    }

    const parentCfs = this.client.normalizeCustomFields(parentRaw.custom_fields);
    const observedFields = typeof this.client?.getObservedCustomFieldsMap === 'function'
      ? this.client.getObservedCustomFieldsMap()
      : new Map();

    // Merge inputs: defaults -> copied parent fields -> explicit customFields / dynamic cf_<id> fields
    const mergedCfMap = new Map();
    for (const def of template?.defaultCustomFields || []) {
      mergedCfMap.set(Number(def.id), def.value);
    }
    for (const copyId of template?.copyFieldIds || []) {
      const parentVal = parentCfs[customFieldKey(copyId)] ?? parentCfs.extraFields?.[copyId];
      if (parentVal !== undefined && parentVal !== '' && !(Array.isArray(parentVal) && parentVal.length === 0)) {
        mergedCfMap.set(Number(copyId), parentVal);
      }
    }

    const applyPatchMap = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      for (const [k, v] of Object.entries(obj)) {
        if (v === undefined) continue;
        const m = /^cf_(\d+)$/i.exec(k);
        if (m) {
          mergedCfMap.set(Number(m[1]), v);
        }
      }
    };
    applyPatchMap(legacyFields);
    applyPatchMap(customFields);
    if (customFields?.extraFields && typeof customFields.extraFields === 'object') {
      for (const [rawId, val] of Object.entries(customFields.extraFields)) {
        const fid = Number(rawId);
        if (Number.isInteger(fid) && fid > 0 && val !== undefined) {
          mergedCfMap.set(fid, val);
        }
      }
    }

    const missingFields = [];
    const subjectTrimmed = String(subject || '').trim();
    if (!subjectTrimmed) {
      const prefix = template?.subjectPrefix || '[Subtask] ';
      missingFields.push({
        key: 'subject',
        label: '子任务标题',
        suggestion: `${prefix}${parentRaw.subject || `#${pid}`}`,
      });
    }

    for (const reqId of template?.requiredFieldIds || []) {
      const val = mergedCfMap.get(Number(reqId));
      const isEmpty = Array.isArray(val) ? val.length === 0 : !String(val ?? '').trim();
      if (isEmpty) {
        const fm = getFieldMetaById(profile, reqId);
        const obsName = observedFields.get(reqId);
        const parentVal = parentCfs[customFieldKey(reqId)];
        missingFields.push({
          key: customFieldKey(reqId),
          cfId: Number(reqId),
          label: fm?.expectedName || (obsName ? String(obsName).trim() : customFieldKey(reqId)),
          ...(parentVal && typeof parentVal === 'string' ? { suggestion: parentVal } : {}),
        });
      }
    }

    if (missingFields.length > 0) {
      throw new DomainValidationError('创建子任务缺少必填项', {
        statusCode: 422,
        code: 'MISSING_REQUIRED_FIELDS',
        payload: {
          code: 'MISSING_REQUIRED_FIELDS',
          missingFields,
        },
      });
    }

    const serializedCfs = [];
    for (const [cfId, val] of mergedCfMap.entries()) {
      serializedCfs.push({
        id: cfId,
        value: Array.isArray(val) ? val.map(String) : String(val ?? '').trim(),
      });
    }

    const effectiveAssignee = assigneeId ?? this.client.config.defaultQaAssigneeId;
    const issuePayload = {
      project_id: Number(parentRaw.project?.id ?? this.client.config.defaultProjectId),
      tracker_id: resolvedTrackerId,
      parent_issue_id: pid,
      subject: subjectTrimmed,
      ...(parentRaw.fixed_version?.id ? { fixed_version_id: Number(parentRaw.fixed_version.id) } : {}),
      ...(effectiveAssignee ? { assigned_to_id: Number(effectiveAssignee) } : {}),
      ...(serializedCfs.length > 0 ? { custom_fields: serializedCfs } : {}),
    };

    try {
      const createdRaw = await this.client.createIssue(issuePayload);
      const detailRaw = await this.client.getRawIssueDetail(createdRaw.id);
      return await hydrateDetailFn(detailRaw);
    } catch (err) {
      if (err instanceof RedmineHttpError && err.statusCode === 422) {
        const submittedPatch = {};
        for (const [cfId, val] of mergedCfMap.entries()) {
          submittedPatch[customFieldKey(cfId)] = val;
        }
        const upstreamMissing = this.diagnoseMissingFields({
          rawIssue: parentRaw,
          submittedCustomFields: submittedPatch,
          upstreamErrors: err.upstreamErrors,
        });
        throw new DomainValidationError('创建子任务校验未通过', {
          statusCode: 422,
          code: 'MISSING_REQUIRED_FIELDS',
          payload: {
            code: 'MISSING_REQUIRED_FIELDS',
            missingFields: upstreamMissing,
          },
        });
      }
      throw err;
    }
  }

  /**
   * Backwards-compatible alias defaulting `templateKey` to `'test'`.
   */
  async createTestSubissueGuarded(params = {}) {
    return await this.createSubissueGuarded({
      ...params,
      templateKey: params.templateKey ?? 'test',
    });
  }
}
