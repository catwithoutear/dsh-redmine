import {
  DEFAULT_BASE_URL,
  DEFAULT_PROJECT_ID,
  DEFAULT_PROJECT_KEY,
} from './constants.js';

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

export function normalizePluginConfig(raw = {}) {
  const rawApiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
  const apiKey = rawApiKey || String(process.env.REDMINE_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new Error('Redmine apiKey is required (provide config.apiKey or REDMINE_API_KEY)');
  }
  const rawBaseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : '';
  const baseUrl = normalizeRedmineBaseUrl(rawBaseUrl || process.env.REDMINE_BASE_URL || DEFAULT_BASE_URL);
  const defaultProjectId = Number(raw.defaultProjectId ?? DEFAULT_PROJECT_ID);
  if (!Number.isInteger(defaultProjectId) || defaultProjectId <= 0) {
    throw new Error('defaultProjectId must be a positive integer');
  }
  const defaultProjectKey = String(raw.defaultProjectKey ?? DEFAULT_PROJECT_KEY).trim();
  if (!defaultProjectKey) {
    throw new Error('defaultProjectKey must not be empty');
  }
  const defaultQaAssigneeId =
    raw.defaultQaAssigneeId !== undefined && raw.defaultQaAssigneeId !== null
      ? Number(raw.defaultQaAssigneeId)
      : undefined;
  if (defaultQaAssigneeId !== undefined && (!Number.isInteger(defaultQaAssigneeId) || defaultQaAssigneeId <= 0)) {
    throw new Error('defaultQaAssigneeId must be a positive integer when provided');
  }

  const cacheTtlMs = Number(raw.cacheTtlMs ?? 60_000);
  const quotaRaw = raw.dailyQuota ?? {};
  const monToThuHours = Number(quotaRaw.monToThuHours ?? 8.0);
  const fridayHours = Number(quotaRaw.fridayHours ?? 6.0);
  const weekendHours = Number(quotaRaw.weekendHours ?? 0.0);

  return Object.freeze({
    baseUrl,
    apiKey,
    defaultProjectId,
    defaultProjectKey,
    defaultQaAssigneeId,
    allowInsecureTls: Boolean(raw.allowInsecureTls ?? process.env.REDMINE_NO_SSL_VERIFY === 'true'),
    krokiBaseUrl: normalizeKrokiBaseUrl(
      (typeof raw.krokiBaseUrl === 'string' ? raw.krokiBaseUrl.trim() : '') || process.env.REDMINE_KROKI_BASE_URL
    ),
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
 * Builds a `@deepseek-ai/schemastery` schema when loaded inside DSH 0.3.x,
 * or returns a lightweight callable validator when running standalone without peerDependencies installed.
 */
export function buildSchemasteryConfig(Schema) {
  if (Schema && typeof Schema.object === 'function') {
    return Schema.object({
      baseUrl: Schema.string().default('').description('Scutech Redmine 基地址（留空时回退 REDMINE_BASE_URL 或默认值，自动保留 /redmine/ 子路径）'),
      apiKey: Schema.string().role('secret').default('').description('Redmine API 访问密钥（为空时回退读取 REDMINE_API_KEY 环境变量）'),
      defaultProjectId: Schema.natural().default(DEFAULT_PROJECT_ID).description('默认项目数值 ID (DBackup=13)'),
      defaultProjectKey: Schema.string().default(DEFAULT_PROJECT_KEY).description('默认项目标识 (dbackup2)'),
      defaultQaAssigneeId: Schema.natural().description('提测子任务默认测试负责人 ID（可选）'),
      allowInsecureTls: Schema.boolean().default(false).description('是否跳过上游 TLS 证书校验（默认关闭）'),
      krokiBaseUrl: Schema.string().description('受控 Kroki 服务端渲染地址（可选，如 https://kroki.internal/）'),
      cacheTtlMs: Schema.natural().default(60_000).description('迭代单据池服务端内存缓存毫秒数'),
      dailyQuota: Schema.object({
        monToThuHours: Schema.number().default(8.0),
        fridayHours: Schema.number().default(6.0),
        weekendHours: Schema.number().default(0.0),
        quotaOverrides: Schema.dict(Schema.number()).default({}),
      }).default({
        monToThuHours: 8.0,
        fridayHours: 6.0,
        weekendHours: 0.0,
        quotaOverrides: {},
      }),
    });
  }
  return (raw) => normalizePluginConfig(raw);
}
