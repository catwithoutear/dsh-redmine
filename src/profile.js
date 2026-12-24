import crypto from 'node:crypto';
import fs from 'node:fs';
import { customFieldKey, isValidIanaTimezone } from './constants.js';

export const PROFILE_SCHEMA_VERSION = 2;
export const VALID_TEXT_FORMATTINGS = Object.freeze(['auto', 'textile', 'markdown']);

export const DEFAULT_STANDARD_PROFILE = Object.freeze({
  schemaVersion: PROFILE_SCHEMA_VERSION,
  name: 'standard-redmine',
  instanceBaseUrl: '',
  textFormatting: 'auto',
  timezone: '',
  fieldMapping: Object.freeze({
    branchFieldId: null,
    multiAssigneeFieldId: null,
    completionDateFieldId: null,
    progressNoteFieldId: null,
    reopenReasonFieldId: null,
  }),
  fieldMeta: Object.freeze([]),
  transitionRequiredFields: Object.freeze([]),
  subissueTemplates: Object.freeze([]),
  containerIssues: Object.freeze([]),
  projectOverrides: Object.freeze([]),
  quirks: Object.freeze({
    batchQueryHonorsIncludeChildren: false,
    upgradeSameHostAttachmentHttp: true,
  }),
});

export function normalizeProfileBaseUrl(rawUrl) {
  const input = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!input) return '';
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid profile instanceBaseUrl: ${input}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported profile instanceBaseUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Profile instanceBaseUrl must not contain embedded credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname += '/';
  }
  return parsed.toString();
}

function normalizePositiveIntOrNull(val, fieldName, errors) {
  if (val === undefined || val === null || val === '' || val === 0) return null;
  if (typeof val === 'boolean') {
    errors.push(`${fieldName} must be a positive integer`);
    return null;
  }
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    errors.push(`${fieldName} must be a positive integer`);
    return null;
  }
  return n;
}

function normalizePositiveIntArray(arr, fieldName, errors) {
  if (!Array.isArray(arr)) {
    errors.push(`${fieldName} must be an array of positive integers`);
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const n = typeof item === 'boolean' ? NaN : Number(item);
    if (!Number.isInteger(n) || n <= 0) {
      errors.push(`${fieldName} contains invalid id: ${String(item)}`);
      continue;
    }
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function normalizeTransitionRules(rawRules, fieldPath, errors) {
  if (!Array.isArray(rawRules)) {
    errors.push(`${fieldPath} must be an array`);
    return [];
  }
  const out = [];
  for (let i = 0; i < rawRules.length; i += 1) {
    const r = rawRules[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      errors.push(`${fieldPath}[${i}] must be an object`);
      continue;
    }
    const rule = {
      requiredFieldIds: normalizePositiveIntArray(r.requiredFieldIds, `${fieldPath}[${i}].requiredFieldIds`, errors),
    };
    if (r.trackerIds !== undefined) {
      rule.trackerIds = normalizePositiveIntArray(r.trackerIds, `${fieldPath}[${i}].trackerIds`, errors);
    }
    if (r.fromStatusIds !== undefined) {
      rule.fromStatusIds = normalizePositiveIntArray(r.fromStatusIds, `${fieldPath}[${i}].fromStatusIds`, errors);
    }
    if (r.toStatusIds !== undefined) {
      rule.toStatusIds = normalizePositiveIntArray(r.toStatusIds, `${fieldPath}[${i}].toStatusIds`, errors);
    }
    out.push(Object.freeze(rule));
  }
  return Object.freeze(out);
}

function normalizeSubissueTemplates(rawTemplates, fieldPath, errors) {
  if (!Array.isArray(rawTemplates)) {
    errors.push(`${fieldPath} must be an array`);
    return [];
  }
  const out = [];
  const seenKeys = new Set();
  for (let i = 0; i < rawTemplates.length; i += 1) {
    const t = rawTemplates[i];
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      errors.push(`${fieldPath}[${i}] must be an object`);
      continue;
    }
    const key = typeof t.key === 'string' ? t.key.trim() : '';
    const label = typeof t.label === 'string' ? t.label.trim() : '';
    const trackerId = normalizePositiveIntOrNull(t.trackerId, `${fieldPath}[${i}].trackerId`, errors);
    if (!key) {
      errors.push(`${fieldPath}[${i}].key must be a non-empty string`);
      continue;
    }
    if (seenKeys.has(key)) {
      errors.push(`${fieldPath}[${i}].key duplicate: ${key}`);
      continue;
    }
    seenKeys.add(key);
    if (!trackerId) continue;

    const copyFieldIds =
      t.copyFieldIds !== undefined
        ? normalizePositiveIntArray(t.copyFieldIds, `${fieldPath}[${i}].copyFieldIds`, errors)
        : [];
    const requiredFieldIds =
      t.requiredFieldIds !== undefined
        ? normalizePositiveIntArray(t.requiredFieldIds, `${fieldPath}[${i}].requiredFieldIds`, errors)
        : [];
    const defaultCustomFields = [];
    if (t.defaultCustomFields !== undefined) {
      if (!Array.isArray(t.defaultCustomFields)) {
        errors.push(`${fieldPath}[${i}].defaultCustomFields must be an array`);
      } else {
        for (let j = 0; j < t.defaultCustomFields.length; j += 1) {
          const cf = t.defaultCustomFields[j];
          const cfId = normalizePositiveIntOrNull(cf?.id, `${fieldPath}[${i}].defaultCustomFields[${j}].id`, errors);
          if (!cfId) continue;
          const val = Array.isArray(cf.value)
            ? cf.value.map((x) => String(x ?? ''))
            : String(cf.value ?? '');
          defaultCustomFields.push(Object.freeze({ id: cfId, value: val }));
        }
      }
    }
    out.push(
      Object.freeze({
        key,
        label: label || key,
        trackerId,
        copyFieldIds: Object.freeze(copyFieldIds),
        defaultCustomFields: Object.freeze(defaultCustomFields),
        requiredFieldIds: Object.freeze(requiredFieldIds),
        subjectPrefix: typeof t.subjectPrefix === 'string' ? t.subjectPrefix : '',
      })
    );
  }
  return Object.freeze(out);
}

/**
 * Validates and normalizes a `schemaVersion: 2` Profile JSON object.
 * Accepts arbitrary unknown `fieldMeta[].format` strings gracefully and preserves
 * `projectOverrides[]` omission semantics (`undefined` = inherit, `[]` = disable).
 */
export function validateAndNormalizeProfile(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Profile must be a JSON object'] };
  }
  const errors = [];

  const sv = raw.schemaVersion;
  if (sv !== PROFILE_SCHEMA_VERSION) {
    errors.push(`Profile schemaVersion must be ${PROFILE_SCHEMA_VERSION} (got ${String(sv)})`);
  }

  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'custom-profile';

  let instanceBaseUrl = '';
  if (raw.instanceBaseUrl !== undefined && raw.instanceBaseUrl !== null && String(raw.instanceBaseUrl).trim() !== '') {
    try {
      instanceBaseUrl = normalizeProfileBaseUrl(String(raw.instanceBaseUrl));
    } catch (err) {
      errors.push(err.message);
    }
  }

  let textFormatting = 'auto';
  if (raw.textFormatting !== undefined && raw.textFormatting !== null && raw.textFormatting !== '') {
    const tf = String(raw.textFormatting).trim().toLowerCase();
    if (!VALID_TEXT_FORMATTINGS.includes(tf)) {
      errors.push(`textFormatting must be one of ${VALID_TEXT_FORMATTINGS.join(', ')}`);
    } else {
      textFormatting = tf;
    }
  }

  let timezone = '';
  if (raw.timezone !== undefined && raw.timezone !== null && String(raw.timezone).trim() !== '') {
    const tz = String(raw.timezone).trim();
    if (!isValidIanaTimezone(tz)) {
      errors.push(`Invalid IANA timezone: ${tz}`);
    } else {
      timezone = tz;
    }
  }

  const rawMap = raw.fieldMapping && typeof raw.fieldMapping === 'object' && !Array.isArray(raw.fieldMapping)
    ? raw.fieldMapping
    : {};
  if (raw.fieldMapping !== undefined && (typeof raw.fieldMapping !== 'object' || Array.isArray(raw.fieldMapping) || raw.fieldMapping === null)) {
    errors.push('fieldMapping must be an object');
  }
  const fieldMapping = Object.freeze({
    branchFieldId: normalizePositiveIntOrNull(rawMap.branchFieldId, 'fieldMapping.branchFieldId', errors),
    multiAssigneeFieldId: normalizePositiveIntOrNull(rawMap.multiAssigneeFieldId, 'fieldMapping.multiAssigneeFieldId', errors),
    completionDateFieldId: normalizePositiveIntOrNull(rawMap.completionDateFieldId, 'fieldMapping.completionDateFieldId', errors),
    progressNoteFieldId: normalizePositiveIntOrNull(rawMap.progressNoteFieldId, 'fieldMapping.progressNoteFieldId', errors),
    reopenReasonFieldId: normalizePositiveIntOrNull(rawMap.reopenReasonFieldId, 'fieldMapping.reopenReasonFieldId', errors),
  });

  const fieldMeta = [];
  if (raw.fieldMeta !== undefined) {
    if (!Array.isArray(raw.fieldMeta)) {
      errors.push('fieldMeta must be an array');
    } else {
      const seenIds = new Set();
      for (let i = 0; i < raw.fieldMeta.length; i += 1) {
        const fm = raw.fieldMeta[i];
        if (!fm || typeof fm !== 'object' || Array.isArray(fm)) {
          errors.push(`fieldMeta[${i}] must be an object`);
          continue;
        }
        const id = normalizePositiveIntOrNull(fm.id, `fieldMeta[${i}].id`, errors);
        if (!id) continue;
        if (seenIds.has(id)) {
          errors.push(`fieldMeta[${i}].id duplicate: ${id}`);
          continue;
        }
        seenIds.add(id);

        const expectedName = typeof fm.expectedName === 'string' ? fm.expectedName.trim() : '';
        const expectedAliases = Array.isArray(fm.expectedAliases)
          ? fm.expectedAliases.map((s) => String(s ?? '').trim()).filter(Boolean)
          : [];
        const format = typeof fm.format === 'string' && fm.format.trim() ? fm.format.trim() : 'string';
        const multiple = Boolean(fm.multiple);
        const options = Array.isArray(fm.options)
          ? fm.options.map((s) => String(s ?? '')).filter((s) => s.length > 0)
          : undefined;
        let filterable = 'unknown';
        if (fm.filterable === true || fm.filterable === false || fm.filterable === 'unknown') {
          filterable = fm.filterable;
        } else if (fm.filterable !== undefined) {
          errors.push(`fieldMeta[${i}].filterable must be true, false, or "unknown"`);
        }

        fieldMeta.push(
          Object.freeze({
            id,
            ...(expectedName ? { expectedName } : {}),
            ...(expectedAliases.length > 0 ? { expectedAliases: Object.freeze(expectedAliases) } : {}),
            format,
            multiple,
            ...(options ? { options: Object.freeze(options) } : {}),
            filterable,
          })
        );
      }
    }
  }

  const transitionRequiredFields =
    raw.transitionRequiredFields !== undefined
      ? normalizeTransitionRules(raw.transitionRequiredFields, 'transitionRequiredFields', errors)
      : Object.freeze([]);

  const subissueTemplates =
    raw.subissueTemplates !== undefined
      ? normalizeSubissueTemplates(raw.subissueTemplates, 'subissueTemplates', errors)
      : Object.freeze([]);

  const containerIssues = [];
  if (raw.containerIssues !== undefined) {
    if (!Array.isArray(raw.containerIssues)) {
      errors.push('containerIssues must be an array');
    } else {
      for (let i = 0; i < raw.containerIssues.length; i += 1) {
        const ci = raw.containerIssues[i];
        const issueId = normalizePositiveIntOrNull(ci?.issueId, `containerIssues[${i}].issueId`, errors);
        const activityId = normalizePositiveIntOrNull(ci?.activityId, `containerIssues[${i}].activityId`, errors);
        if (!issueId || !activityId) continue;
        const defaultHours = Number(ci?.defaultHours ?? 1.0);
        containerIssues.push(
          Object.freeze({
            issueId,
            title: String(ci?.title || `#${issueId}`).trim(),
            activityId,
            activityName: String(ci?.activityName || '').trim(),
            defaultHours: Number.isFinite(defaultHours) && defaultHours > 0 ? defaultHours : 1.0,
          })
        );
      }
    }
  }

  // Validate and store `projectOverrides[]` preserving omission (`undefined` = inherit) vs explicit `[]` (= disable)
  const projectOverrides = [];
  if (raw.projectOverrides !== undefined) {
    if (!Array.isArray(raw.projectOverrides)) {
      errors.push('projectOverrides must be an array');
    } else {
      const seenProjIds = new Set();
      for (let i = 0; i < raw.projectOverrides.length; i += 1) {
        const po = raw.projectOverrides[i];
        if (!po || typeof po !== 'object' || Array.isArray(po)) {
          errors.push(`projectOverrides[${i}] must be an object`);
          continue;
        }
        const projectId = normalizePositiveIntOrNull(po.projectId, `projectOverrides[${i}].projectId`, errors);
        if (!projectId) continue;
        if (seenProjIds.has(projectId)) {
          errors.push(`projectOverrides[${i}].projectId duplicate: ${projectId}`);
          continue;
        }
        seenProjIds.add(projectId);
        const normalizedOverride = { projectId };
        if (Object.prototype.hasOwnProperty.call(po, 'transitionRequiredFields') && po.transitionRequiredFields !== undefined) {
          normalizedOverride.transitionRequiredFields = normalizeTransitionRules(
            po.transitionRequiredFields,
            `projectOverrides[${i}].transitionRequiredFields`,
            errors
          );
        }
        if (Object.prototype.hasOwnProperty.call(po, 'subissueTemplates') && po.subissueTemplates !== undefined) {
          normalizedOverride.subissueTemplates = normalizeSubissueTemplates(
            po.subissueTemplates,
            `projectOverrides[${i}].subissueTemplates`,
            errors
          );
        }
        projectOverrides.push(Object.freeze(normalizedOverride));
      }
    }
  }

  const rawQuirks = raw.quirks && typeof raw.quirks === 'object' && !Array.isArray(raw.quirks) ? raw.quirks : {};
  const quirks = Object.freeze({
    batchQueryHonorsIncludeChildren: Boolean(rawQuirks.batchQueryHonorsIncludeChildren ?? false),
    upgradeSameHostAttachmentHttp: Boolean(rawQuirks.upgradeSameHostAttachmentHttp ?? true),
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    profile: Object.freeze({
      schemaVersion: PROFILE_SCHEMA_VERSION,
      name,
      instanceBaseUrl,
      textFormatting,
      timezone,
      fieldMapping,
      fieldMeta: Object.freeze(fieldMeta),
      transitionRequiredFields,
      subissueTemplates,
      containerIssues: Object.freeze(containerIssues),
      projectOverrides: Object.freeze(projectOverrides),
      quirks,
    }),
  };
}

/**
 * Loads and validates a Profile JSON file pointed to by `DSH_REDMINE_PROFILE_PATH`.
 * Strictly fail-closed: missing, unreadable, malformed, or schema-invalid files set
 * `{ active: true, locked: true, valid: false, failClosed: true }` so writes are blocked
 * instead of silently downgrading to unguarded defaults.
 */
export function loadEnvProfileSync(envPath = process.env.DSH_REDMINE_PROFILE_PATH) {
  const trimmedPath = typeof envPath === 'string' ? envPath.trim() : '';
  if (!trimmedPath) {
    return {
      active: false,
      locked: false,
      source: 'none',
      envPath: '',
      valid: true,
      failClosed: false,
      error: '',
      profile: null,
    };
  }
  let rawText;
  try {
    rawText = fs.readFileSync(trimmedPath, 'utf8');
  } catch (err) {
    return {
      active: true,
      locked: true,
      source: 'env',
      envPath: trimmedPath,
      valid: false,
      failClosed: true,
      error: `无法读取环境变量 DSH_REDMINE_PROFILE_PATH 指定的 Profile 文件（${trimmedPath}）：${err?.message || String(err)}`,
      profile: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      active: true,
      locked: true,
      source: 'env',
      envPath: trimmedPath,
      valid: false,
      failClosed: true,
      error: `环境变量 DSH_REDMINE_PROFILE_PATH 指定的 Profile 文件 JSON 格式无效：${err?.message || String(err)}`,
      profile: null,
    };
  }
  const validated = validateAndNormalizeProfile(parsed);
  if (!validated.ok) {
    return {
      active: true,
      locked: true,
      source: 'env',
      envPath: trimmedPath,
      valid: false,
      failClosed: true,
      error: `环境变量 DSH_REDMINE_PROFILE_PATH 指定的 Profile 校验失败：${validated.errors.join('；')}`,
      profile: null,
    };
  }
  return {
    active: true,
    locked: true,
    source: 'env',
    envPath: trimmedPath,
    valid: true,
    failClosed: false,
    error: '',
    profile: validated.profile,
  };
}

/**
 * Resolves the effective Profile by priority:
 * 1. `DSH_REDMINE_PROFILE_PATH` (read-only locked; fail-closed on error)
 * 2. Local custom Profile imported in plugin Settings
 * 3. Built-in zero-config Standard Redmine Profile
 */
export function resolveEffectiveProfile({ envProfileState = null, configProfile = null } = {}) {
  if (envProfileState?.active) {
    if (!envProfileState.valid || !envProfileState.profile) {
      return {
        source: 'env',
        locked: true,
        envPath: envProfileState.envPath || '',
        valid: false,
        failClosed: true,
        error: envProfileState.error || '环境变量 Profile 加载失败',
        profile: DEFAULT_STANDARD_PROFILE,
      };
    }
    return {
      source: 'env',
      locked: true,
      envPath: envProfileState.envPath || '',
      valid: true,
      failClosed: false,
      error: '',
      profile: envProfileState.profile,
    };
  }

  if (configProfile && typeof configProfile === 'object') {
    const validated = validateAndNormalizeProfile(configProfile);
    if (!validated.ok) {
      return {
        source: 'custom',
        locked: false,
        envPath: '',
        valid: false,
        failClosed: true,
        error: `本地自定义 Profile 校验失败：${validated.errors.join('；')}`,
        profile: DEFAULT_STANDARD_PROFILE,
      };
    }
    return {
      source: 'custom',
      locked: false,
      envPath: '',
      valid: true,
      failClosed: false,
      error: '',
      profile: validated.profile,
    };
  }

  return {
    source: 'builtin-default',
    locked: false,
    envPath: '',
    valid: true,
    failClosed: false,
    error: '',
    profile: DEFAULT_STANDARD_PROFILE,
  };
}

/**
 * Two-tier Profile anti-drift guard:
 * - Fail-closed env/custom Profile load error -> hard write block (`PROFILE_LOAD_FAILED`).
 * - Tier 1: `profile.instanceBaseUrl` vs configured `baseUrl` (origin + trailing-slash path) mismatch -> hard write block (`PROFILE_INSTANCE_MISMATCH`).
 * - Tier 2: `fieldMeta[].expectedName` / `expectedAliases[]` (`.trim()` case-insensitive) mismatch -> warning + session-level temporary acknowledgement (`PROFILE_FIELD_DRIFT_UNACKNOWLEDGED`).
 *   Missing observed field names (non-admin mode before issue sampling) stay `unverified` and never deadlock.
 */
export function evaluateProfileGuard({
  profileState,
  configBaseUrl = '',
  observedFieldsById = new Map(),
  acknowledgedDriftKey = '',
} = {}) {
  const effective = profileState || resolveEffectiveProfile();
  const profile = effective.profile || DEFAULT_STANDARD_PROFILE;

  if (effective.failClosed) {
    return {
      source: effective.source,
      locked: Boolean(effective.locked),
      envPath: effective.envPath || '',
      failClosed: true,
      writeBlocked: true,
      blockCode: 'PROFILE_LOAD_FAILED',
      blockMessage: effective.error || 'Profile 加载或校验失败，已阻止写操作以防误写。',
      instanceUrlMismatch: false,
      fieldChecks: [],
      driftedFields: [],
      unverifiedFields: [],
      driftFingerprint: '',
      driftAcknowledged: false,
    };
  }

  let instanceUrlMismatch = false;
  let normalizedConfigBase = '';
  if (configBaseUrl) {
    try {
      normalizedConfigBase = normalizeProfileBaseUrl(configBaseUrl);
    } catch {
      normalizedConfigBase = String(configBaseUrl).trim();
    }
  }
  if (profile.instanceBaseUrl && normalizedConfigBase && profile.instanceBaseUrl !== normalizedConfigBase) {
    instanceUrlMismatch = true;
  }

  const fieldChecks = [];
  const driftedFields = [];
  const unverifiedFields = [];

  for (const fm of profile.fieldMeta || []) {
    if (!fm.expectedName) continue;
    if (!(observedFieldsById instanceof Map) || !observedFieldsById.has(fm.id)) {
      const entry = {
        id: fm.id,
        expectedName: fm.expectedName,
        observedName: null,
        status: 'unverified',
      };
      fieldChecks.push(entry);
      unverifiedFields.push(entry);
      continue;
    }
    const observedName = String(observedFieldsById.get(fm.id) || '').trim();
    const accepted = [fm.expectedName, ...(fm.expectedAliases || [])].map((s) => String(s).trim().toLowerCase());
    if (accepted.includes(observedName.toLowerCase())) {
      fieldChecks.push({
        id: fm.id,
        expectedName: fm.expectedName,
        observedName,
        status: 'verified',
      });
    } else {
      const entry = {
        id: fm.id,
        expectedName: fm.expectedName,
        observedName,
        status: 'drifted',
      };
      fieldChecks.push(entry);
      driftedFields.push(entry);
    }
  }

  const driftFingerprint =
    driftedFields.length > 0
      ? crypto
          .createHash('sha256')
          .update(
            JSON.stringify(
              driftedFields.map((d) => [d.id, d.expectedName, d.observedName]).sort((a, b) => a[0] - b[0])
            )
          )
          .digest('hex')
          .slice(0, 16)
      : '';
  const driftAcknowledged = Boolean(driftFingerprint && acknowledgedDriftKey === driftFingerprint);

  if (instanceUrlMismatch) {
    return {
      source: effective.source,
      locked: Boolean(effective.locked),
      envPath: effective.envPath || '',
      failClosed: false,
      writeBlocked: true,
      blockCode: 'PROFILE_INSTANCE_MISMATCH',
      blockMessage: `当前 Profile 绑定地址（${profile.instanceBaseUrl}）与已配置 Redmine 地址（${normalizedConfigBase}）不一致，已阻断写映射以防跨实例误写。`,
      instanceUrlMismatch: true,
      fieldChecks,
      driftedFields,
      unverifiedFields,
      driftFingerprint,
      driftAcknowledged: false,
    };
  }

  const driftBlocksWrite = driftedFields.length > 0 && !driftAcknowledged;
  return {
    source: effective.source,
    locked: Boolean(effective.locked),
    envPath: effective.envPath || '',
    failClosed: false,
    writeBlocked: driftBlocksWrite,
    blockCode: driftBlocksWrite ? 'PROFILE_FIELD_DRIFT_UNACKNOWLEDGED' : '',
    blockMessage: driftBlocksWrite
      ? `检测到 ${driftedFields.length} 个 Profile 自定义字段名称漂移（${driftedFields.map((d) => `#${d.id}: 预期 "${d.expectedName}"，实际 "${d.observedName}"`).join('；')}），请在设置页或横幅中确认本会话继续使用。`
      : '',
    instanceUrlMismatch: false,
    fieldChecks,
    driftedFields,
    unverifiedFields,
    driftFingerprint,
    driftAcknowledged,
  };
}

export function getFieldMetaById(profile, fieldId) {
  const num = Number(fieldId);
  if (!Number.isInteger(num) || num <= 0) return null;
  const list = profile?.fieldMeta || [];
  return list.find((fm) => Number(fm.id) === num) || null;
}

export function getBranchFieldId(profile) {
  const id = Number(profile?.fieldMapping?.branchFieldId || 0);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function getMultiAssigneeFieldId(profile) {
  const id = Number(profile?.fieldMapping?.multiAssigneeFieldId || 0);
  return Number.isInteger(id) && id > 0 ? id : null;
}

export function findFieldMetaByNameOrKey(profile, rawToken, observedFieldsById = null) {
  if (!rawToken) return null;
  const trimmed = String(rawToken).trim().toLowerCase();
  if (!trimmed) return null;

  const cfKeyMatch = /^cf_(\d+)$/i.exec(trimmed);
  if (cfKeyMatch) {
    const id = Number(cfKeyMatch[1]);
    const fm = getFieldMetaById(profile, id);
    const liveName = observedFieldsById instanceof Map ? observedFieldsById.get(id) : '';
    return {
      id,
      key: customFieldKey(id),
      label: fm?.expectedName || (liveName ? String(liveName).trim() : customFieldKey(id)),
      multiple: Boolean(fm?.multiple || id === getMultiAssigneeFieldId(profile)),
      format: fm?.format || 'string',
      options: fm?.options,
    };
  }

  for (const fm of profile?.fieldMeta || []) {
    const candidates = [fm.expectedName, ...(fm.expectedAliases || [])]
      .filter(Boolean)
      .map((s) => String(s).trim().toLowerCase());
    if (candidates.includes(trimmed)) {
      return {
        id: fm.id,
        key: customFieldKey(fm.id),
        label: fm.expectedName || customFieldKey(fm.id),
        multiple: Boolean(fm.multiple || fm.id === getMultiAssigneeFieldId(profile)),
        format: fm.format || 'string',
        options: fm.options,
      };
    }
  }

  if (observedFieldsById instanceof Map) {
    for (const [id, rawName] of observedFieldsById.entries()) {
      if (String(rawName || '').trim().toLowerCase() === trimmed) {
        const fm = getFieldMetaById(profile, id);
        return {
          id,
          key: customFieldKey(id),
          label: String(rawName).trim(),
          multiple: Boolean(fm?.multiple || id === getMultiAssigneeFieldId(profile)),
          format: fm?.format || 'string',
          options: fm?.options,
        };
      }
    }
  }

  return null;
}

/**
 * Resolves effective Profile rules for a specific numeric `projectId` using `projectOverrides[]`:
 * - Omitted override arrays (`undefined`) inherit top-level Profile rules.
 * - Explicit empty arrays (`[]`) disable those rules for the matched project.
 */
export function resolveProfileForProject(profile, projectId = null) {
  if (!profile || typeof profile !== 'object') return DEFAULT_STANDARD_PROFILE;
  const pid = Number(projectId || 0);
  if (!Number.isInteger(pid) || pid <= 0) return profile;
  const overrides = Array.isArray(profile.projectOverrides) ? profile.projectOverrides : [];
  const matched = overrides.find((po) => po && Number(po.projectId) === pid);
  if (!matched) return profile;

  const hasTransitionOverride =
    Object.prototype.hasOwnProperty.call(matched, 'transitionRequiredFields') &&
    matched.transitionRequiredFields !== undefined;
  const hasTemplateOverride =
    Object.prototype.hasOwnProperty.call(matched, 'subissueTemplates') &&
    matched.subissueTemplates !== undefined;

  return {
    ...profile,
    transitionRequiredFields: hasTransitionOverride
      ? matched.transitionRequiredFields
      : profile.transitionRequiredFields,
    subissueTemplates: hasTemplateOverride
      ? matched.subissueTemplates
      : profile.subissueTemplates,
  };
}

export function getMatchingTransitionRequiredFieldIds(
  profile,
  { projectId = null, trackerId = null, fromStatusId = null, toStatusId = null } = {}
) {
  const effectiveProfile = resolveProfileForProject(profile, projectId);
  const rules = effectiveProfile?.transitionRequiredFields || [];
  const required = [];
  const seen = new Set();
  for (const rule of rules) {
    if (Array.isArray(rule.trackerIds) && rule.trackerIds.length > 0) {
      if (!trackerId || !rule.trackerIds.includes(Number(trackerId))) continue;
    }
    if (Array.isArray(rule.fromStatusIds) && rule.fromStatusIds.length > 0) {
      if (!fromStatusId || !rule.fromStatusIds.includes(Number(fromStatusId))) continue;
    }
    if (Array.isArray(rule.toStatusIds) && rule.toStatusIds.length > 0) {
      if (!toStatusId || !rule.toStatusIds.includes(Number(toStatusId))) continue;
    }
    for (const fid of rule.requiredFieldIds || []) {
      if (!seen.has(fid)) {
        seen.add(fid);
        required.push(fid);
      }
    }
  }
  return required;
}

export function findSubissueTemplate(profile, key, { projectId = null } = {}) {
  const effectiveProfile = resolveProfileForProject(profile, projectId);
  const list = effectiveProfile?.subissueTemplates || [];
  if (!key) return list[0] || null;
  const trimmed = String(key).trim().toLowerCase();
  return list.find((t) => String(t.key).toLowerCase() === trimmed) || null;
}
