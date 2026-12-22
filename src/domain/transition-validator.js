import {
  CUSTOM_FIELD_CATALOG,
  SCUTECH_STATUS_CATALOG,
  formatShanghaiDate,
  getStatusMetadataById,
  isIssueStatusResolvedOrClosed,
  resolveCustomFieldMetaByNameOrKey,
  resolveStatusAlias,
} from '../constants.js';
import { RedmineHttpError } from '../adapters/scutech-redmine-client.js';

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
   * @param {import('../adapters/scutech-redmine-client.js').ScutechRedmineClient} client
   * @param {import('../adapters/textile-macro-codec.js').TextileMacroCodec} codec
   */
  constructor(client, codec) {
    this.client = client;
    this.codec = codec;
  }

  /**
   * Resolves bilingual `statusId` / `statusName` (e.g. `'Resolved'` or `'已解决'` -> `id: 3`).
   * Rejects conflicting `statusId` + `statusName` pairs with `400 INVALID_STATUS_PARAMS`.
   */
  resolveTargetStatus({ statusId, statusName } = {}) {
    const hasId = statusId !== undefined && statusId !== null && statusId !== '';
    const hasName = statusName !== undefined && statusName !== null && String(statusName).trim() !== '';
    if (!hasId && !hasName) return null;

    let byIdMeta = null;
    if (hasId) {
      const numericId = typeof statusId === "boolean" ? NaN : Number(statusId);
      if (!Number.isInteger(numericId) || numericId <= 0) {
        throw new DomainValidationError(`非法的目标状态 ID: ${statusId}`, {
          statusCode: 400,
          code: 'INVALID_STATUS_PARAMS',
        });
      }
      byIdMeta = getStatusMetadataById(numericId);
    }

    let byNameMeta = null;
    if (hasName) {
      const matched = resolveStatusAlias(String(statusName));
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
   * Extracts `allowed_statuses` from live detail payload (`supportsAllowedStatuses: true`),
   * falling back to `SCUTECH_STATUS_CATALOG` only if upstream omits it.
   */
  extractAllowedStatuses(rawIssue) {
    if (Array.isArray(rawIssue?.allowed_statuses) && rawIssue.allowed_statuses.length > 0) {
      return {
        allowedStatuses: rawIssue.allowed_statuses.map((s) => {
          const meta = getStatusMetadataById(s.id, s.name);
          return {
            id: meta.id,
            name: String(s.name || meta.name),
            displayLabelZh: meta.displayLabelZh,
            columnKey: meta.columnKey,
            isClosed: meta.isClosed,
            isOnHold: meta.isOnHold,
          };
        }),
        allowedStatusesSource: 'upstream',
      };
    }
    return {
      allowedStatuses: SCUTECH_STATUS_CATALOG.map((s) => ({
        id: s.id,
        name: s.name,
        displayLabelZh: s.displayLabelZh,
        columnKey: s.columnKey,
        isClosed: s.isClosed,
        isOnHold: s.isOnHold,
      })),
      allowedStatusesSource: 'static_fallback',
    };
  }

  /**
   * Converts a `Partial<IssueCustomFieldsDto>` object into Redmine's numeric `{ id, value }[]` array.
   */
  serializeCustomFieldsForRedmine(customFieldsPatch = {}) {
    if (!customFieldsPatch || typeof customFieldsPatch !== 'object') return [];
    const serialized = [];
    const seenCfIds = new Set();

    for (const meta of Object.values(CUSTOM_FIELD_CATALOG)) {
      if (Object.prototype.hasOwnProperty.call(customFieldsPatch, meta.key)) {
        const val = customFieldsPatch[meta.key];
        if (val !== undefined) {
          seenCfIds.add(meta.id);
          serialized.push({
            id: meta.id,
            value: meta.multiple
              ? Array.isArray(val)
                ? val.map(String)
                : val
                  ? [String(val)]
                  : []
              : String(val ?? ''),
          });
        }
      }
    }

    if (customFieldsPatch.extraFields && typeof customFieldsPatch.extraFields === 'object') {
      for (const [rawId, val] of Object.entries(customFieldsPatch.extraFields)) {
        const cfId = Number(rawId);
        if (Number.isInteger(cfId) && cfId > 0 && val !== undefined && !seenCfIds.has(cfId)) {
          seenCfIds.add(cfId);
          serialized.push({ id: cfId, value: val });
        }
      }
    }
    return serialized;
  }

  /**
   * Diagnoses missing required fields from upstream `422` errors + live `dbackup2` workflow rules.
   * Suggestions are returned purely as opt-in `suggestion` hints (NEVER pre-filled into form values).
   */
  diagnoseMissingFields({
    rawIssue = null,
    targetStatusId = null,
    submittedCustomFields = {},
    upstreamErrors = [],
    nowMs = Date.now(),
  }) {
    const currentCfs = rawIssue ? this.client.normalizeCustomFields(rawIssue.custom_fields) : {};
    const effective = { ...currentCfs, ...submittedCustomFields };
    const diagnosticsByKey = new Map();

    const addDiag = (meta, suggestion = undefined) => {
      if (!diagnosticsByKey.has(meta.key)) {
        diagnosticsByKey.set(meta.key, {
          key: meta.key,
          cfId: meta.id,
          label: meta.label, // Clean trimmed display label, e.g. 'Reopened 原因'
          ...(suggestion ? { suggestion } : {}),
        });
      }
    };

    const defaultSuggestionFor = (cfId) => {
      if (cfId === 90) return formatShanghaiDate(nowMs);
      if (cfId === 137) {
        const branch = String(effective.cf_56 || '').trim();
        return branch ? `已完成代码修改与自测（分支 ${branch}）` : undefined;
      }
      return undefined;
    };

    // 1. Parse explicit upstream 422 error lines (immune to trailing spaces like `"Reopened 原因  cannot be blank"`)
    for (const errLine of upstreamErrors) {
      const cleaned = String(errLine || '').trim();
      if (!cleaned) continue;
      const prefixMatch = /^(.+?)\s+(?:cannot be blank|不能为空|is required|is invalid|必须填写)/i.exec(cleaned);
      const candidateName = prefixMatch ? prefixMatch[1].trim() : cleaned;
      const matchedMeta = resolveCustomFieldMetaByNameOrKey(candidateName);
      if (matchedMeta) {
        addDiag(matchedMeta, defaultSuggestionFor(matchedMeta.id));
      } else {
        // Also scan if any known upstreamName appears inside the error string
        for (const meta of Object.values(CUSTOM_FIELD_CATALOG)) {
          if (cleaned.toLowerCase().includes(meta.label.toLowerCase())) {
            addDiag(meta, defaultSuggestionFor(meta.id));
          }
        }
      }
    }

    // 2. Complement with known dbackup2 transition requirements if upstream returned a generic 422
    const wasClosedOrResolved = rawIssue
      ? isIssueStatusResolvedOrClosed(rawIssue.status?.id, rawIssue.status?.name)
      : false;
    const isResolvingOrClosing = targetStatusId === 3 || targetStatusId === 5;
    const isReopening =
      wasClosedOrResolved && (targetStatusId === 1 || targetStatusId === 2 || targetStatusId === 4);

    if (isResolvingOrClosing) {
      if (!String(effective.cf_90 || '').trim()) {
        addDiag(CUSTOM_FIELD_CATALOG[90], defaultSuggestionFor(90));
      }
      if (!String(effective.cf_137 || '').trim()) {
        addDiag(CUSTOM_FIELD_CATALOG[137], defaultSuggestionFor(137));
      }
    }

    if (isReopening && !String(effective.cf_146 || '').trim()) {
      addDiag(CUSTOM_FIELD_CATALOG[146]);
    }

    // Fallback if an unknown field caused 422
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
   * - Validates bilingual status params (`400 INVALID_STATUS_PARAMS`)
   * - Checks `expectedUpdatedOnUtc` (`409 STALE_ISSUE`)
   * - Converts `commentMd` via `OpaqueRegions`
   * - Maps `422` to structured `MISSING_REQUIRED_FIELDS`
   * - Performs mandatory post-`PUT` `GET` read-back to catch Redmine `204` silent workflow rejections
   *   (`409 WORKFLOW_TRANSITION_DENIED` with `partiallyApplied` & `latestIssue`).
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
    const targetStatus = this.resolveTargetStatus({ statusId, statusName });
    const rawBefore = await this.client.getRawIssueDetail(issueId);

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
    if (trimmedComment) {
      putPayload.notes = this.codec.markdownToTextile(trimmedComment, { appendAiNote });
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

    // Mandatory post-PUT GET verification (`G2`: catch Redmine 204 silent workflow rejection)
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

    return latestIssue;
  }

  /**
   * Creates a `Test` (`tracker_id = 5`) child sub-issue with pre-flight + upstream `422` missing field validation.
   */
  async createTestSubissueGuarded({
    parentIssueId,
    subject,
    cf_56,
    cf_127,
    assigneeId,
    hydrateDetailFn,
  }) {
    const pid = Number(parentIssueId);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new DomainValidationError('非法的父单据编号', { statusCode: 400, code: 'INVALID_PARAMS' });
    }
    const parentRaw = await this.client.getRawIssueDetail(pid);
    const parentCfs = this.client.normalizeCustomFields(parentRaw.custom_fields);

    const missingFields = [];
    if (!String(subject || '').trim()) {
      missingFields.push({
        key: 'subject',
        label: '提测子任务标题',
        suggestion: `[提测] ${parentRaw.subject || `#${pid}`}`,
      });
    }
    if (!String(cf_56 || '').trim()) {
      missingFields.push({
        key: 'cf_56',
        cfId: 56,
        label: CUSTOM_FIELD_CATALOG[56].label,
        ...(parentCfs.cf_56 ? { suggestion: parentCfs.cf_56 } : {}),
      });
    }
    if (!String(cf_127 || '').trim()) {
      missingFields.push({
        key: 'cf_127',
        cfId: 127,
        label: CUSTOM_FIELD_CATALOG[127].label,
      });
    }

    if (missingFields.length > 0) {
      throw new DomainValidationError('创建提测子任务缺少必填项', {
        statusCode: 422,
        code: 'MISSING_REQUIRED_FIELDS',
        payload: {
          code: 'MISSING_REQUIRED_FIELDS',
          missingFields,
        },
      });
    }

    const effectiveAssignee = assigneeId ?? this.client.config.defaultQaAssigneeId;
    const issuePayload = {
      project_id: Number(parentRaw.project?.id ?? this.client.config.defaultProjectId),
      tracker_id: 5, // Test
      parent_issue_id: pid,
      subject: String(subject).trim(),
      ...(parentRaw.fixed_version?.id ? { fixed_version_id: Number(parentRaw.fixed_version.id) } : {}),
      ...(effectiveAssignee ? { assigned_to_id: Number(effectiveAssignee) } : {}),
      custom_fields: [
        { id: 56, value: String(cf_56).trim() },
        { id: 127, value: String(cf_127).trim() },
      ],
    };

    try {
      const createdRaw = await this.client.createIssue(issuePayload);
      const detailRaw = await this.client.getRawIssueDetail(createdRaw.id);
      return await hydrateDetailFn(detailRaw);
    } catch (err) {
      if (err instanceof RedmineHttpError && err.statusCode === 422) {
        const upstreamMissing = this.diagnoseMissingFields({
          rawIssue: parentRaw,
          submittedCustomFields: { cf_56, cf_127 },
          upstreamErrors: err.upstreamErrors,
        });
        throw new DomainValidationError('创建提测子任务校验未通过', {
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
}
