import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEFAULT_BASE_URL,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_KEY,
} from './constants.js';

const VALID_THEME_MODES = new Set(['auto', 'light', 'dark']);
const VALID_AUTO_REFRESH_MINUTES = new Set([0, 1, 5, 10, 15]);
const VALID_API_KEY_RE = /^[\x21-\x7E]+$/;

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
 * Ensures the Redmine baseUrl uses http/https, contains no embedded credentials,
 * and preserves a trailing slash (so `/redmine` -> `/redmine/`, never dropped by `new URL('issues.json', base)`).
 */
export function normalizeRedmineBaseUrl(rawUrl) {
  const input = String(rawUrl || DEFAULT_BASE_URL).trim();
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

export function normalizePluginConfig(raw = {}, { requireApiKey = true, resolvedCredential = null } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};

  const credRecordKey = typeof resolvedCredential?.recordKey === 'string' ? resolvedCredential.recordKey.trim() : '';
  const credRefKey = typeof resolvedCredential?.refKey === 'string' ? resolvedCredential.refKey.trim() : '';
  const rawApiKeyVal = unwrapVolatile(src.apiKey);
  const rawApiKey = typeof rawApiKeyVal === 'string' ? rawApiKeyVal.trim() : '';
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

  const rawBaseUrlVal = unwrapVolatile(src.baseUrl);
  const rawBaseUrl = typeof rawBaseUrlVal === 'string' ? rawBaseUrlVal.trim() : '';
  const baseUrl = normalizeRedmineBaseUrl(rawBaseUrl || process.env.REDMINE_BASE_URL || DEFAULT_BASE_URL);

  const rawProjectId = unwrapVolatile(src.defaultProjectId);
  const defaultProjectId = Number(
    rawProjectId !== undefined && rawProjectId !== null && rawProjectId !== '' ? rawProjectId : DEFAULT_PROJECT_ID
  );
  if (!Number.isInteger(defaultProjectId) || defaultProjectId <= 0) {
    throw new Error('defaultProjectId must be a positive integer');
  }

  const rawProjectKey = unwrapVolatile(src.defaultProjectKey);
  const defaultProjectKey = String(
    rawProjectKey !== undefined && rawProjectKey !== null && String(rawProjectKey).trim() !== ''
      ? rawProjectKey
      : DEFAULT_PROJECT_KEY
  ).trim();
  if (!defaultProjectKey) {
    throw new Error('defaultProjectKey must not be empty');
  }

  const rawQaId = unwrapVolatile(src.defaultQaAssigneeId);
  const defaultQaAssigneeId =
    rawQaId !== undefined && rawQaId !== null && rawQaId !== '' && Number(rawQaId) !== 0
      ? Number(rawQaId)
      : undefined;
  if (defaultQaAssigneeId !== undefined && (!Number.isInteger(defaultQaAssigneeId) || defaultQaAssigneeId <= 0)) {
    throw new Error('defaultQaAssigneeId must be a positive integer when provided');
  }

  const rawAllowInsecure = unwrapVolatile(src.allowInsecureTls);
  const allowInsecureTls = Boolean(
    rawAllowInsecure !== undefined ? rawAllowInsecure : process.env.REDMINE_NO_SSL_VERIFY === 'true'
  );

  const rawKrokiVal = unwrapVolatile(src.krokiBaseUrl);
  const rawKroki = typeof rawKrokiVal === 'string' ? rawKrokiVal.trim() : '';
  const krokiBaseUrl = normalizeKrokiBaseUrl(rawKroki || process.env.REDMINE_KROKI_BASE_URL);

  const rawCacheTtl = unwrapVolatile(src.cacheTtlMs);
  const cacheTtlMs = Number(rawCacheTtl ?? 60_000);

  const rawThemeVal = unwrapVolatile(src.theme);
  const normalizedTheme = typeof rawThemeVal === 'string' ? rawThemeVal.trim().toLowerCase() : 'auto';
  const theme = VALID_THEME_MODES.has(normalizedTheme) ? normalizedTheme : 'auto';

  const rawAutoRefresh = unwrapVolatile(src.autoRefreshMinutes);
  const parsedAutoRefresh = Number(rawAutoRefresh ?? 5);
  const autoRefreshMinutes = VALID_AUTO_REFRESH_MINUTES.has(parsedAutoRefresh) ? parsedAutoRefresh : 5;

  const rawDesktopNotif = unwrapVolatile(src.desktopNotifications);
  const desktopNotifications = Boolean(rawDesktopNotif);

  const rawUpdateManifestUrl = unwrapVolatile(src.updateManifestUrl);
  const updateManifestUrl = typeof rawUpdateManifestUrl === 'string' ? rawUpdateManifestUrl.trim() : '';

  const rawDefaultGitlabRepo = unwrapVolatile(src.defaultGitlabRepoUrl);
  const candidateGitlabRepo = typeof rawDefaultGitlabRepo === 'string' ? rawDefaultGitlabRepo.trim() : '';
  let defaultGitlabRepoUrl = '';
  if (candidateGitlabRepo) {
    // Accept safe http/https URLs (without credentials) or SCP-style git@host:owner/repo(.git);
    // silently ignore malformed optional fallback URL so it never disables the Redmine runtime.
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

  const quotaRaw = unwrapVolatile(src.dailyQuota) ?? {};
  const monToThuHours = Number(quotaRaw.monToThuHours ?? 8.0);
  const fridayHours = Number(quotaRaw.fridayHours ?? 6.0);
  const weekendHours = Number(quotaRaw.weekendHours ?? 0.0);

  return Object.freeze({
    baseUrl,
    apiKey,
    configured: Boolean(apiKey),
    configSource,
    defaultProjectId,
    defaultProjectKey,
    defaultQaAssigneeId,
    allowInsecureTls,
    krokiBaseUrl,
    theme,
    autoRefreshMinutes,
    desktopNotifications,
    updateManifestUrl,
    defaultGitlabRepoUrl,
    cacheTtlMs: Number.isFinite(cacheTtlMs) && cacheTtlMs >= 0 ? cacheTtlMs : 60_000,
    dailyQuota: Object.freeze({
      monToThuHours: Number.isFinite(monToThuHours) && monToThuHours >= 0 ? monToThuHours : 8.0,
      fridayHours: Number.isFinite(fridayHours) && fridayHours >= 0 ? fridayHours : 6.0,
      weekendHours: Number.isFinite(weekendHours) && weekendHours >= 0 ? weekendHours : 0.0,
      quotaOverrides: Object.freeze({ ...(quotaRaw.quotaOverrides ?? {}) }),
    }),
  });
}

/**
 * Safely reads live configuration without throwing on missing `apiKey` or transiently invalid user edits.
 */
export function tryReadLiveConfig(raw = {}, { resolvedCredential = null } = {}) {
  try {
    const config = normalizePluginConfig(raw, { requireApiKey: false, resolvedCredential });
    const {
      theme: _ignoredTheme,
      autoRefreshMinutes: _ignoredRefresh,
      desktopNotifications: _ignoredNotif,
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
 * Builds a `@deepseek-ai/schemastery` volatile schema when loaded inside DSH 0.3.x,
 * or returns a lightweight callable validator when running standalone without peerDependencies installed.
 */
export function buildSchemasteryConfig(Schema) {
  if (Schema && typeof Schema.object === 'function') {
    const withVolatile = (s) => (typeof s?.volatile === 'function' ? s.volatile() : s);
    return Schema.object({
      baseUrl: withVolatile(
        Schema.string()
          .default('')
          .description('Scutech Redmine 基地址（留空时回退 REDMINE_BASE_URL 或默认值，自动保留 /redmine/ 子路径）')
      ),
      apiKey: withVolatile(
        Schema.string()
          .role('secret')
          .default('')
          .description('Redmine API 访问密钥（留空时回退读取 REDMINE_API_KEY 环境变量）')
      ),
      defaultProjectId: withVolatile(
        Schema.natural().default(DEFAULT_PROJECT_ID).description('默认项目数值 ID (DBackup=13)')
      ),
      defaultProjectKey: withVolatile(
        Schema.string().default(DEFAULT_PROJECT_KEY).description('默认项目标识 (dbackup2)')
      ),
      defaultQaAssigneeId: withVolatile(
        Schema.natural().default(0).description('提测子任务默认测试负责人 ID（0 表示不指定）')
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
      updateManifestUrl: withVolatile(
        Schema.string().default('').description('可选：覆写插件在线更新清单 URL（默认指向 catwithoutear/dsh-plugins）')
      ),
      defaultGitlabRepoUrl: withVolatile(
        Schema.string().default('').description('可选：无 Git 工作区会话下按 cf_56 分支反查 GitLab MR 的默认仓库地址（如 https://gitlab.scutech.com/dbackup/dbackup2）')
      ),
      cacheTtlMs: withVolatile(
        Schema.natural().default(60_000).description('迭代单据池服务端内存缓存毫秒数')
      ),
      dailyQuota: withVolatile(
        Schema.object({
          monToThuHours: Schema.number().default(8.0),
          fridayHours: Schema.number().default(6.0),
          weekendHours: Schema.number().default(0.0),
          quotaOverrides: Schema.dict(Schema.number()).default({}),
        }).default({
          monToThuHours: 8.0,
          fridayHours: 6.0,
          weekendHours: 0.0,
          quotaOverrides: {},
        })
      ),
    }).default({});
  }
  return (raw) => normalizePluginConfig(raw);
}
