import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEFAULT_CONTEXT_INJECTION_MAX_BYTES,
  MAX_CONTEXT_INJECTION_MAX_BYTES,
  MIN_CONTEXT_INJECTION_MAX_BYTES,
  clampContextInjectionMaxBytes,
} from './context-injector.js';
import {
  DEFAULT_BASE_URL,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_KEY,
  isValidIanaTimezone,
  resolveEffectiveTimezone,
} from './constants.js';
import {
  DEFAULT_STANDARD_PROFILE,
  PROFILE_SCHEMA_VERSION,
  VALID_TEXT_FORMATTINGS,
  loadEnvProfileSync,
  resolveEffectiveProfile,
} from './profile.js';

const VALID_THEME_MODES = new Set(['auto', 'light', 'dark']);
const VALID_AUTO_REFRESH_MINUTES = new Set([0, 1, 5, 10, 15]);
const VALID_API_KEY_RE = /^[\x21-\x7E]+$/;

export const CONFIG_SCHEMA_VERSION = 2;

export function isValidApiKeyFormat(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s.length > 0 && VALID_API_KEY_RE.test(s);
}

/**
 * Resolves `@deepseek-ai/schemastery` from the running DSH Host (including desktop app.asar
 * and global/profile-linked bundles), returning `null` in standalone unit tests without DSH.
 */
export function resolveHostSchemastery() {
  for (const anchor of [process.argv[1], import.meta.url]) {
    if (!anchor) continue;
    try {
      const resolvedAnchor = anchor.startsWith('file:') ? anchor : path.resolve(anchor);
      const mod = createRequire(resolvedAnchor)('@deepseek-ai/schemastery');
      return mod?.default || mod?.Schema || mod || null;
    } catch (cause) {
      if (cause?.code !== 'MODULE_NOT_FOUND' && cause?.code !== 'ERR_MODULE_NOT_FOUND') {
        throw cause;
      }
    }
  }
  return null;
}

/**
 * Unwraps a Cordis `Volatile<T>` cell or returns the raw value directly.
 */
export function unwrapVolatile(value) {
  return value && typeof value.get === 'function' ? value.get() : value;
}

/**
 * Extracts a `structuredClone`-safe plain base config object from `rawConfig` (unwrapping Cordis `Volatile` cells
 * and stripping legacy empty `textFormatting: ""` so Schemastery union defaults apply cleanly in `installSection`).
 */
export function extractPlainBaseConfig(rawConfig) {
  const unwrapped = {};
  if (rawConfig && typeof rawConfig === 'object') {
    for (const [k, v] of Object.entries(rawConfig)) {
      const val = unwrapVolatile(v);
      if (val !== undefined) unwrapped[k] = val;
    }
  }
  if (unwrapped.textFormatting === '') delete unwrapped.textFormatting;
  return structuredClone(unwrapped);
}

/**
 * Pure read-time migrator converting v1 (or unversioned v0.2.0) persisted config objects
 * into canonical v2 shape without clearing existing `baseUrl`, credentials, or quotas.
 */
export function migrateConfigV1ToV2(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawSchemaVersion = Number(unwrapVolatile(src.schemaVersion) ?? 1);
  const migratedFromV1 = rawSchemaVersion !== CONFIG_SCHEMA_VERSION;
  const out = {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    baseUrl: unwrapVolatile(src.baseUrl) ?? '',
    apiKey: unwrapVolatile(src.apiKey) ?? '',
    defaultProjectId: unwrapVolatile(src.defaultProjectId) ?? DEFAULT_PROJECT_ID,
    defaultProjectKey: unwrapVolatile(src.defaultProjectKey) ?? DEFAULT_PROJECT_KEY,
    defaultQaAssigneeId: unwrapVolatile(src.defaultQaAssigneeId) ?? 0,
    allowInsecureTls: unwrapVolatile(src.allowInsecureTls),
    krokiBaseUrl: unwrapVolatile(src.krokiBaseUrl) ?? '',
    theme: unwrapVolatile(src.theme) ?? 'auto',
    autoRefreshMinutes: unwrapVolatile(src.autoRefreshMinutes) ?? 5,
    desktopNotifications: unwrapVolatile(src.desktopNotifications) ?? false,
    contextInjectionEnabled: unwrapVolatile(src.contextInjectionEnabled) ?? true,
    contextInjectionMaxBytes: unwrapVolatile(src.contextInjectionMaxBytes) ?? DEFAULT_CONTEXT_INJECTION_MAX_BYTES,
    updateManifestUrl: unwrapVolatile(src.updateManifestUrl) ?? '',
    defaultGitlabRepoUrl: unwrapVolatile(src.defaultGitlabRepoUrl) ?? '',
    textFormatting: unwrapVolatile(src.textFormatting) ?? '',
    timezone: unwrapVolatile(src.timezone) ?? '',
    profile: unwrapVolatile(src.profile) ?? null,
    cacheTtlMs: unwrapVolatile(src.cacheTtlMs) ?? 60_000,
    dailyQuota: unwrapVolatile(src.dailyQuota) ?? {},
  };
  return { config: out, migratedFromV1 };
}

/**
 * Ensures the Redmine baseUrl uses http/https, contains no embedded credentials,
 * and preserves a trailing slash (so `/redmine` -> `/redmine/`, never dropped by `new URL('issues.json', base)`).
 * Returns `''` when `allowEmpty` is true and no URL is provided.
 */
export function normalizeRedmineBaseUrl(rawUrl, { allowEmpty = false } = {}) {
  const input = String(rawUrl ?? DEFAULT_BASE_URL).trim();
  if (!input) {
    if (allowEmpty) return '';
    throw new Error('Redmine baseUrl is required (configure baseUrl in Settings or REDMINE_BASE_URL)');
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`Invalid Redmine baseUrl: ${input}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported Redmine baseUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Redmine baseUrl must not contain embedded credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname += '/';
  }
  return parsed.toString();
}

/**
 * Validates server-configured `krokiBaseUrl` (must be http/https without embedded credentials).
 */
export function normalizeKrokiBaseUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null || String(rawUrl).trim() === '') {
    return undefined;
  }
  let parsed;
  try {
    parsed = new URL(String(rawUrl).trim());
  } catch {
    throw new Error('Invalid krokiBaseUrl format');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported krokiBaseUrl protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('krokiBaseUrl must not contain embedded credentials');
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) {
    parsed.pathname += '/';
  }
  return parsed.toString();
}

export function normalizePluginConfig(
  raw = {},
  {
    requireApiKey = true,
    requireBaseUrl = true,
    resolvedCredential = null,
    envProfileState = null,
    envProfilePath = undefined,
  } = {}
) {
  const { config: src, migratedFromV1 } = migrateConfigV1ToV2(raw);

  const credRecordKey = typeof resolvedCredential?.recordKey === 'string' ? resolvedCredential.recordKey.trim() : '';
  const credRefKey = typeof resolvedCredential?.refKey === 'string' ? resolvedCredential.refKey.trim() : '';
  const rawApiKey = typeof src.apiKey === 'string' ? src.apiKey.trim() : '';
  const envApiKey = String(process.env.REDMINE_API_KEY ?? '').trim();

  let apiKey = '';
  let configSource = 'none';
  if (credRecordKey) {
    apiKey = credRecordKey;
    configSource = 'credentials';
  } else if (rawApiKey) {
    apiKey = rawApiKey;
    configSource = 'settings';
  } else if (credRefKey) {
    apiKey = credRefKey;
    configSource = 'credentials-ref';
  } else if (envApiKey) {
    apiKey = envApiKey;
    configSource = 'env';
  }

  if (requireApiKey && !apiKey) {
    throw new Error('Redmine apiKey is required (provide credentials record, config.apiKey, or REDMINE_API_KEY)');
  }

  const effectiveEnvProfile =
    envProfileState !== null
      ? envProfileState
      : loadEnvProfileSync(envProfilePath !== undefined ? envProfilePath : process.env.DSH_REDMINE_PROFILE_PATH);
  const profileState = resolveEffectiveProfile({
    envProfileState: effectiveEnvProfile,
    configProfile: src.profile,
  });
  const effectiveProfile = profileState.profile || DEFAULT_STANDARD_PROFILE;

  const rawBaseUrl = typeof src.baseUrl === 'string' ? src.baseUrl.trim() : '';
  const envBaseUrl = String(process.env.REDMINE_BASE_URL ?? '').trim();
  const baseUrlCandidate = rawBaseUrl || envBaseUrl || DEFAULT_BASE_URL;
  const baseUrl = normalizeRedmineBaseUrl(baseUrlCandidate, { allowEmpty: !requireBaseUrl });

  const rawProjectId = src.defaultProjectId;
  const defaultProjectId =
    rawProjectId !== undefined && rawProjectId !== null && rawProjectId !== ''
      ? Number(rawProjectId)
      : DEFAULT_PROJECT_ID;
  if (!Number.isInteger(defaultProjectId) || defaultProjectId < 0) {
    throw new Error('defaultProjectId must be a non-negative integer');
  }

  const rawProjectKey = src.defaultProjectKey;
  const defaultProjectKey =
    rawProjectKey !== undefined && rawProjectKey !== null ? String(rawProjectKey).trim() : DEFAULT_PROJECT_KEY;

  const rawQaId = src.defaultQaAssigneeId;
  const defaultQaAssigneeId =
    rawQaId !== undefined && rawQaId !== null && rawQaId !== '' && Number(rawQaId) !== 0
      ? Number(rawQaId)
      : undefined;
  if (defaultQaAssigneeId !== undefined && (!Number.isInteger(defaultQaAssigneeId) || defaultQaAssigneeId <= 0)) {
    throw new Error('defaultQaAssigneeId must be a positive integer when provided');
  }

  const allowInsecureTls = Boolean(
    src.allowInsecureTls !== undefined ? src.allowInsecureTls : process.env.REDMINE_NO_SSL_VERIFY === 'true'
  );

  const rawKroki = typeof src.krokiBaseUrl === 'string' ? src.krokiBaseUrl.trim() : '';
  const krokiBaseUrl = normalizeKrokiBaseUrl(rawKroki || process.env.REDMINE_KROKI_BASE_URL);

  const cacheTtlMs = Number(src.cacheTtlMs ?? 60_000);

  const normalizedTheme = typeof src.theme === 'string' ? src.theme.trim().toLowerCase() : 'auto';
  const theme = VALID_THEME_MODES.has(normalizedTheme) ? normalizedTheme : 'auto';

  const parsedAutoRefresh = Number(src.autoRefreshMinutes ?? 5);
  const autoRefreshMinutes = VALID_AUTO_REFRESH_MINUTES.has(parsedAutoRefresh) ? parsedAutoRefresh : 5;

  const desktopNotifications = Boolean(src.desktopNotifications);
  const contextInjectionEnabled =
    src.contextInjectionEnabled === undefined ? true : Boolean(src.contextInjectionEnabled);
  const contextInjectionMaxBytes = clampContextInjectionMaxBytes(src.contextInjectionMaxBytes);
  const updateManifestUrl = typeof src.updateManifestUrl === 'string' ? src.updateManifestUrl.trim() : '';

  const candidateGitlabRepo = typeof src.defaultGitlabRepoUrl === 'string' ? src.defaultGitlabRepoUrl.trim() : '';
  let defaultGitlabRepoUrl = '';
  if (candidateGitlabRepo) {
    if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+:[a-zA-Z0-9._/-]+$/.test(candidateGitlabRepo)) {
      defaultGitlabRepoUrl = candidateGitlabRepo;
    } else {
      try {
        const parsedGitlab = new URL(candidateGitlabRepo);
        if (
          (parsedGitlab.protocol === 'https:' || parsedGitlab.protocol === 'http:') &&
          !parsedGitlab.username &&
          !parsedGitlab.password
        ) {
          defaultGitlabRepoUrl = parsedGitlab.href;
        }
      } catch {
        defaultGitlabRepoUrl = '';
      }
    }
  }

  // Text formatting priority: explicit Profile setting (if non-auto) -> explicit Config setting -> 'auto'
  const rawCfgFormat = typeof src.textFormatting === 'string' ? src.textFormatting.trim().toLowerCase() : '';
  const cfgTextFormatting = VALID_TEXT_FORMATTINGS.includes(rawCfgFormat) ? rawCfgFormat : '';
  const profileFormat = effectiveProfile.textFormatting || 'auto';
  const textFormatting =
    profileState.source !== 'builtin-default' && profileFormat !== 'auto'
      ? profileFormat
      : cfgTextFormatting || profileFormat || 'auto';

  // IANA timezone priority: Profile timezone -> Config timezone -> system timezone
  const rawCfgTz = typeof src.timezone === 'string' ? src.timezone.trim() : '';
  if (rawCfgTz && !isValidIanaTimezone(rawCfgTz)) {
    throw new Error(`Invalid IANA timezone: ${rawCfgTz}`);
  }
  const timezone = resolveEffectiveTimezone(effectiveProfile.timezone || rawCfgTz);
  const configuredTimezone = effectiveProfile.timezone || rawCfgTz || '';

  const quotaRaw = src.dailyQuota ?? {};
  const monToThuHours = Number(quotaRaw.monToThuHours ?? 8.0);
  const fridayHours = Number(quotaRaw.fridayHours ?? 8.0);
  const weekendHours = Number(quotaRaw.weekendHours ?? 0.0);
  const rawWeekStart = quotaRaw.weekStartDay;
  const weekStartDay =
    typeof rawWeekStart !== 'boolean' &&
    rawWeekStart !== undefined &&
    rawWeekStart !== null &&
    rawWeekStart !== '' &&
    Number.isInteger(Number(rawWeekStart)) &&
    Number(rawWeekStart) >= 0 &&
    Number(rawWeekStart) <= 6
      ? Number(rawWeekStart)
      : 1;

  const projectConfigured = Boolean(defaultProjectId > 0 || defaultProjectKey);

  return Object.freeze({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    migratedFromV1,
    baseUrl,
    apiKey,
    configured: Boolean(apiKey && baseUrl),
    missingBaseUrl: Boolean(!baseUrl),
    missingApiKey: Boolean(!apiKey),
    projectConfigured,
    configSource,
    defaultProjectId,
    defaultProjectKey,
    defaultQaAssigneeId,
    allowInsecureTls,
    krokiBaseUrl,
    theme,
    autoRefreshMinutes,
    desktopNotifications,
    contextInjectionEnabled,
    contextInjectionMaxBytes,
    updateManifestUrl,
    defaultGitlabRepoUrl,
    textFormatting,
    timezone,
    configuredTimezone,
    profile: effectiveProfile,
    profileState: Object.freeze({
      source: profileState.source,
      locked: profileState.locked,
      envPath: profileState.envPath,
      valid: profileState.valid,
      failClosed: profileState.failClosed,
      error: profileState.error,
    }),
    cacheTtlMs: Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : 60_000,
    dailyQuota: Object.freeze({
      monToThuHours: Number.isFinite(monToThuHours) && monToThuHours >= 0 ? monToThuHours : 8.0,
      fridayHours: Number.isFinite(fridayHours) && fridayHours >= 0 ? fridayHours : 8.0,
      weekendHours: Number.isFinite(weekendHours) && weekendHours >= 0 ? weekendHours : 0.0,
      weekStartDay,
      quotaOverrides: Object.freeze({ ...(quotaRaw.quotaOverrides ?? {}) }),
    }),
  });
}

/**
 * Safely reads live configuration without throwing on missing `apiKey`/`baseUrl` or transiently invalid user edits.
 */
export function tryReadLiveConfig(raw = {}, { resolvedCredential = null, envProfileState = null, envProfilePath = undefined } = {}) {
  try {
    const config = normalizePluginConfig(raw, {
      requireApiKey: false,
      requireBaseUrl: false,
      resolvedCredential,
      envProfileState,
      envProfilePath,
    });
    const {
      theme: _ignoredTheme,
      autoRefreshMinutes: _ignoredRefresh,
      desktopNotifications: _ignoredNotif,
      contextInjectionEnabled: _ignoredCtxInj,
      contextInjectionMaxBytes: _ignoredCtxMax,
      updateManifestUrl: _ignoredManifest,
      defaultGitlabRepoUrl: _ignoredGitlabRepo,
      ...runtimeCore
    } = config;
    const fingerprint = crypto
      .createHash('sha256')
      .update(JSON.stringify(runtimeCore))
      .digest('hex');
    return { ok: true, configured: config.configured, config, fingerprint };
  } catch (err) {
    return {
      ok: false,
      configured: false,
      error: err?.message || String(err),
      fingerprint: `invalid:${err?.message || ''}`,
    };
  }
}

/**
 * Builds a `@deepseek-ai/schemastery` volatile schema (Config v2, backwards-compatible with v1 persisted configs).
 * Enforces DSH Schemastery invariants:
 * - Only fixed top-level fields carry `.volatile()` (never nested inside arrays or objects).
 * - Profile collections use object arrays (`fieldMeta[]`, `projectOverrides[]`, etc.) instead of dynamic-key dicts.
 * - `projectOverrides[]` override arrays NEVER declare `.default([])` (`undefined` = inherit, `[]` = disable).
 */
export function buildSchemasteryConfig(Schema) {
  if (Schema && typeof Schema.object === 'function') {
    const withVolatile = (s) => (typeof s?.volatile === 'function' ? s.volatile() : s);

    const transitionRuleSchema = Schema.object({
      trackerIds: Schema.array(Schema.natural()),
      fromStatusIds: Schema.array(Schema.natural()),
      toStatusIds: Schema.array(Schema.natural()),
      requiredFieldIds: Schema.array(Schema.natural()),
    });

    const subissueTemplateSchema = Schema.object({
      key: Schema.string(),
      label: Schema.string(),
      trackerId: Schema.natural(),
      copyFieldIds: Schema.array(Schema.natural()),
      defaultCustomFields: Schema.array(
        Schema.object({
          id: Schema.natural(),
          value: Schema.union([Schema.string(), Schema.array(Schema.string())]),
        })
      ),
      requiredFieldIds: Schema.array(Schema.natural()),
      subjectPrefix: Schema.string(),
    });

    const fieldMetaSchema = Schema.object({
      id: Schema.natural(),
      expectedName: Schema.string(),
      expectedAliases: Schema.array(Schema.string()),
      format: Schema.string(),
      multiple: Schema.boolean(),
      options: Schema.array(Schema.string()),
      filterable: Schema.union([Schema.const(true), Schema.const(false), Schema.const('unknown')]),
    });

    const containerIssueSchema = Schema.object({
      issueId: Schema.natural(),
      title: Schema.string(),
      activityId: Schema.natural(),
      activityName: Schema.string(),
      defaultHours: Schema.number(),
    });

    // IMPORTANT: `transitionRequiredFields` and `subissueTemplates` MUST explicitly clear
    // Schemastery's built-in `Schema.array()` default `[]` via `.default(undefined)` so omission
    // (`undefined`) inherits top-level Profile rules while explicit `[]` disables them.
    const projectOverrideSchema = Schema.object({
      projectId: Schema.natural(),
      transitionRequiredFields: Schema.array(transitionRuleSchema).default(undefined),
      subissueTemplates: Schema.array(subissueTemplateSchema).default(undefined),
    });

    const profileObjectSchema = Schema.object({
      schemaVersion: Schema.const(PROFILE_SCHEMA_VERSION),
      name: Schema.string(),
      instanceBaseUrl: Schema.string(),
      textFormatting: Schema.union(['auto', 'textile', 'markdown']),
      timezone: Schema.string(),
      fieldMapping: Schema.object({
        branchFieldId: Schema.union([Schema.natural(), Schema.const(null)]),
        multiAssigneeFieldId: Schema.union([Schema.natural(), Schema.const(null)]),
        completionDateFieldId: Schema.union([Schema.natural(), Schema.const(null)]),
        progressNoteFieldId: Schema.union([Schema.natural(), Schema.const(null)]),
        reopenReasonFieldId: Schema.union([Schema.natural(), Schema.const(null)]),
      }),
      fieldMeta: Schema.array(fieldMetaSchema),
      transitionRequiredFields: Schema.array(transitionRuleSchema),
      subissueTemplates: Schema.array(subissueTemplateSchema),
      containerIssues: Schema.array(containerIssueSchema),
      projectOverrides: Schema.array(projectOverrideSchema),
      quirks: Schema.object({
        batchQueryHonorsIncludeChildren: Schema.boolean(),
        upgradeSameHostAttachmentHttp: Schema.boolean(),
      }),
    });

    return Schema.object({
      schemaVersion: withVolatile(
        Schema.union([1, 2])
          .default(CONFIG_SCHEMA_VERSION)
          .description('配置结构版本（兼容 v1 持久化形态并自动读时迁移至 v2）')
      ),
      baseUrl: withVolatile(
        Schema.string()
          .default('')
          .description('Redmine 服务基地址（如 https://redmine.example.com/，留空时回退 REDMINE_BASE_URL 环境变量）')
      ),
      apiKey: withVolatile(
        Schema.string()
          .role('secret')
          .default('')
          .description('Redmine API 访问密钥（优先存入本机 DSH 凭据存储，留空时回退 REDMINE_API_KEY 环境变量）')
      ),
      defaultProjectId: withVolatile(
        Schema.natural().default(DEFAULT_PROJECT_ID).description('默认项目数值 ID（0 表示首启通过项目选择器选定）')
      ),
      defaultProjectKey: withVolatile(
        Schema.string().default(DEFAULT_PROJECT_KEY).description('默认项目标识（identifier，可选）')
      ),
      defaultQaAssigneeId: withVolatile(
        Schema.natural().default(0).description('创建测试子任务时的默认指派人 ID（0 表示不指定）')
      ),
      allowInsecureTls: withVolatile(
        Schema.boolean().default(false).description('是否跳过上游 TLS 证书校验（默认关闭）')
      ),
      krokiBaseUrl: withVolatile(
        Schema.string().default('').description('受控 Kroki 服务端渲染地址（可选，如 https://kroki.internal/）')
      ),
      theme: withVolatile(
        Schema.union(['auto', 'light', 'dark'])
          .default('auto')
          .description('工作台界面主题（跟随宿主 / 浅色 / 深色）')
      ),
      autoRefreshMinutes: withVolatile(
        Schema.union([0, 1, 5, 10, 15])
          .default(5)
          .description('新动态后台检测周期（分钟，0 表示关闭自动检测）')
      ),
      desktopNotifications: withVolatile(
        Schema.boolean().default(false).description('检测到新动态时发送系统桌面通知（需浏览器授权）')
      ),
      contextInjectionEnabled: withVolatile(
        Schema.boolean()
          .default(true)
          .description('是否向当前绑定工单的 DSH 会话自动注入精简只读上下文摘要（≤ 2 KB，KV-Cache 友好）')
      ),
      contextInjectionMaxBytes: withVolatile(
        Schema.natural()
          .min(MIN_CONTEXT_INJECTION_MAX_BYTES)
          .max(MAX_CONTEXT_INJECTION_MAX_BYTES)
          .default(DEFAULT_CONTEXT_INJECTION_MAX_BYTES)
          .description('单次自动注入绑定工单摘要的 UTF-8 字节上限（512–2048 字节）')
      ),
      updateManifestUrl: withVolatile(
        Schema.string().default('').description('可选：覆写插件在线更新清单 URL（默认指向 catwithoutear/dsh-plugins）')
      ),
      defaultGitlabRepoUrl: withVolatile(
        Schema.string().default('').description('可选：无 Git 工作区会话下按分支字段反查 GitLab MR 的默认仓库地址（如 https://gitlab.example.com/group/project）')
      ),
      textFormatting: withVolatile(
        Schema.union(['auto', 'textile', 'markdown'])
          .default('auto')
          .description('Redmine 正文格式（auto 自动读取/纯文本安全写入，或显式指定 textile / markdown）')
      ),
      timezone: withVolatile(
        Schema.string()
          .default('')
          .description('IANA 时区（如 Asia/Shanghai、UTC、America/Los_Angeles；留空默认使用系统/浏览器时区）')
      ),
      profile: withVolatile(
        Schema.union([profileObjectSchema, Schema.const(null)])
          .default(null)
          .description('可选自定义 Profile JSON（schemaVersion: 2，用于映射自定义字段、流转必填项与子单模板）')
      ),
      cacheTtlMs: withVolatile(
        Schema.natural().default(60_000).description('单据池服务端内存缓存毫秒数')
      ),
      dailyQuota: withVolatile(
        Schema.object({
          monToThuHours: Schema.number().default(8.0),
          fridayHours: Schema.number().default(8.0),
          weekendHours: Schema.number().default(0.0),
          weekStartDay: Schema.natural().min(0).max(6).default(1),
          quotaOverrides: Schema.dict(Schema.number()).default({}),
        }).default({
          monToThuHours: 8.0,
          fridayHours: 8.0,
          weekendHours: 0.0,
          weekStartDay: 1,
          quotaOverrides: {},
        })
      ),
    }).default({});
  }
  return (raw) => normalizePluginConfig(raw);
}
