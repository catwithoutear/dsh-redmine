import { RedmineForgeBridge } from './adapters/forge-bridge.js';
import {
  PluginUpdateError,
  applyPluginUpdate,
  checkForUpdate,
  readLocalPluginVersion,
} from './adapters/plugin-updater.js';
import { RedmineClient } from './adapters/redmine-client.js';
import { TextileMacroCodec } from './adapters/textile-macro-codec.js';
import {
  buildSchemasteryConfig,
  extractPlainBaseConfig,
  isValidApiKeyFormat,
  normalizePluginConfig,
  resolveHostSchemastery,
  tryReadLiveConfig,
  unwrapVolatile,
} from './config.js';
import {
  DEFAULT_STANDARD_STATUS_CATALOG,
  computeWeekCalendarRange,
  formatDateInTimezone,
  parseIsoDateStrict,
  shiftCalendarDate,
  toPublicStatusDto,
} from './constants.js';
import {
  DEFAULT_CONTEXT_INJECTION_MAX_BYTES,
  clampContextInjectionMaxBytes,
  registerRedmineContextInjection,
  renderBoundIssueContextSnapshot,
} from './context-injector.js';
import {
  DEFAULT_STANDARD_PROFILE,
  evaluateProfileGuard,
  loadEnvProfileSync,
} from './profile.js';
import { BranchIssueRecommender, extractCandidateIssueIdsFromBranch } from './domain/branch-recommender.js';
import { CloseoutLedgerStore } from './domain/closeout-ledger.js';
import { CloseoutActionService } from './domain/closeout-service.js';
import { DomainGuardrailService } from './domain/guardrail-service.js';
import { HierarchyAggregator } from './domain/hierarchy-aggregator.js';
import { PeriodTimesheetReconciler, escapeCsvCell, renderPeriodReportDraft } from './domain/period-reconcile.js';
import { TimesheetLedger } from './domain/timesheet-ledger.js';
import { DomainValidationError, TransitionValidator } from './domain/transition-validator.js';
import { TriageNoteStore } from './domain/triage-note-store.js';
import {
  REDMINE_SESSION_CONTRACT_STABILITY,
  REDMINE_SESSION_PROJECTION_KEY,
  REDMINE_SESSION_SCHEMA_VERSION,
  RedmineProjectionService,
  convertAccumulatedSecToStagedHours,
  readRedmineSessionProjection,
} from './projections.js';
import { createRedmineHttpHandler, readJsonBody, registerRoutesWithHost, sendJson } from './routes.js';
import { RouteSecurityGuard, SecurityRejectionError } from './security.js';
import { RedmineToolBridge } from './tools.js';
import {
  TRUST_BOUNDARY_NOTICE,
  sanitizeUntrustedField,
  truncateUtf8ByCodePoints,
  wrapUntrustedPayload,
} from './untrusted-data.js';

export const name = 'dsh-redmine';
export const CREDENTIAL_RECORD_KEY = 'dsh-redmine/default';

// Sub-capabilities bind lazily via `ctx.inject(['settings'|'sessionProjections'|'webServer'|'tools'], ...)`
// and optional host services (`agents`, `workingDirectory`) are queried safely via `ctx.get(...)`.
export const inject = [];

export const Config = buildSchemasteryConfig(resolveHostSchemastery());

/**
 * Instantiates the self-contained 4-layer `dsh-redmine` runtime graph.
 * Used both by Cordis `apply(ctx, config)` inside DSH 0.3.x and by `node:test` integration suites.
 */
export function createRedminePluginRuntime(rawConfig, options = {}) {
  const config =
    options.preNormalizedConfig ||
    normalizePluginConfig(rawConfig, {
      envProfileState: options.envProfileState ?? null,
      envProfilePath: options.envProfilePath,
    });
  const nowFn = options.nowFn || (() => Date.now());
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const client = new RedmineClient(config, { fetchImpl, nowFn });
  const codec = new TextileMacroCodec({
    krokiBaseUrl: config.krokiBaseUrl,
    fetchImpl: options.krokiFetchImpl || fetchImpl,
    krokiTimeoutMs: options.krokiTimeoutMs ?? 3000,
    krokiMaxBytes: options.krokiMaxBytes ?? 2 * 1024 * 1024,
  });

  const hierarchyAggregator = new HierarchyAggregator(client, options.hierarchyLimits);
  const transitionValidator = new TransitionValidator(client, codec);
  const timesheetLedger = new TimesheetLedger(client, { nowFn });
  const triageNoteStore = new TriageNoteStore();

  const guardrails = new DomainGuardrailService({
    client,
    codec,
    hierarchyAggregator,
    transitionValidator,
    timesheetLedger,
    triageNoteStore,
    nowFn,
    getTheme: options.getTheme,
    getLiveMeta: options.getLiveMeta,
  });

  const projections =
    options.sharedProjections ||
    new RedmineProjectionService({
      guardrails,
      resolveSession: options.resolveSession,
      nowFn,
    });
  if (options.sharedProjections) {
    projections.guardrails = guardrails;
  }

  const securityGuard = options.securityGuard || new RouteSecurityGuard(options.securityOptions);
  const forgeBridge = options.forgeBridge || new RedmineForgeBridge();
  const branchRecommender =
    options.branchRecommender ||
    new BranchIssueRecommender({
      client,
      readCurrentBranchFn: options.readCurrentBranchFn,
    });
  const closeoutLedger =
    options.closeoutLedger ||
    new CloseoutLedgerStore({
      ledgerPath: options.closeoutLedgerPath,
      nowFn,
    });
  const closeoutService =
    options.closeoutService ||
    new CloseoutActionService({
      guardrails,
      ledger: closeoutLedger,
      forgeBridge,
      branchRecommender,
      nowFn,
    });
  const periodReconciler =
    options.periodReconciler ||
    new PeriodTimesheetReconciler({
      client,
      nowFn,
    });
  const httpHandler = createRedmineHttpHandler({
    config,
    guardrails,
    projections,
    securityGuard,
    credentialActions: options.credentialActions || null,
    updaterActions: options.updaterActions || null,
    profileActions: options.profileActions || null,
    forgeBridge,
    branchRecommender,
    closeoutService,
    periodReconciler,
    resolveSessionObject: options.resolveSessionObject || null,
    getSecretsToScrub: options.getSecretsToScrub || null,
    webRootDir: options.webRootDir,
  });
  const toolBridge = new RedmineToolBridge({
    config,
    guardrails,
    projections,
    forgeBridge,
    resolveWorkspaceRoot: options.resolveWorkspaceRoot,
    resolveSessionObject: options.resolveSessionObject || null,
  });
  const tools = toolBridge.createToolHandlers();

  const dispose = () => {
    client.invalidateCaches();
    guardrails.invalidateHoursCache();
    forgeBridge.invalidateCaches();
    if (!options.sharedProjections) {
      projections.dispose();
    }
  };

  return {
    config,
    client,
    codec,
    guardrails,
    projections,
    securityGuard,
    forgeBridge,
    branchRecommender,
    closeoutLedger,
    closeoutService,
    periodReconciler,
    httpHandler,
    toolBridge,
    tools,
    dispose,
  };
}

function buildUnconfiguredBootstrap(config, errorMsg, nowMs, liveMeta = {}) {
  const tz = config?.timezone || '';
  const spentOn = formatDateInTimezone(nowMs, tz);
  const parsed = parseIsoDateStrict(spentOn);
  const weekday = parsed.valid ? parsed.weekdayIndex : 1;
  const weekdayLabels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const quotaHours =
    weekday === 5
      ? (config?.dailyQuota?.fridayHours ?? 8.0)
      : weekday === 0 || weekday === 6
        ? (config?.dailyQuota?.weekendHours ?? 0.0)
        : (config?.dailyQuota?.monToThuHours ?? 8.0);
  const hasBaseUrl = Boolean(config?.baseUrl);
  const hasApiKey = Boolean(config?.apiKey || liveMeta?.credentialStorage?.hasStoredRecord);
  const profileSource = config?.profileState?.source || 'builtin-default';
  const profileGuard = evaluateProfileGuard({
    profileState: {
      ...(config?.profileState || {
        source: 'builtin-default',
        locked: false,
        envPath: '',
        valid: true,
        failClosed: false,
        error: '',
      }),
      profile: config?.profile || DEFAULT_STANDARD_PROFILE,
    },
    configBaseUrl: config?.baseUrl || '',
  });

  let defaultMsg =
    '尚未配置 Redmine 服务地址与 API 密钥，请在 DSH「设置 → Redmine 工作台」中填写 baseUrl 与 API 密钥（或配置 REDMINE_BASE_URL / REDMINE_API_KEY 环境变量）。';
  if (hasApiKey && !hasBaseUrl) {
    defaultMsg =
      '已检测到本机保存的 Redmine API 密钥，但尚未配置 Redmine 服务地址（baseUrl）。请在 DSH「设置 → Redmine 工作台」填写 baseUrl（升级自旧版的用户请同步导入或生成自定义 Profile）。';
  } else if (hasBaseUrl && !hasApiKey) {
    defaultMsg =
      '尚未配置 Redmine API 密钥，请在 DSH「设置 → Redmine 工作台」中填写 API 密钥（将保存在本机 DSH 凭据存储，或配置 REDMINE_API_KEY 环境变量）。';
  }

  return {
    configured: false,
    projectConfigured: Boolean(config?.projectConfigured),
    configSource: config?.configSource || 'none',
    configMessage: errorMsg || defaultMsg,
    baseUrl: config?.baseUrl || '',
    theme: config?.theme || 'auto',
    timezone: tz,
    textFormatting: config?.textFormatting || 'auto',
    autoRefreshMinutes: liveMeta.autoRefreshMinutes ?? config?.autoRefreshMinutes ?? 5,
    desktopNotifications: liveMeta.desktopNotifications ?? Boolean(config?.desktopNotifications),
    ...(liveMeta.pluginVersion ? { pluginVersion: liveMeta.pluginVersion } : {}),
    ...(liveMeta.credentialStorage ? { credentialStorage: liveMeta.credentialStorage } : {}),
    defaultProjectId: config?.defaultProjectId || 0,
    defaultProjectKey: config?.defaultProjectKey || '',
    currentUser: null,
    openVersions: [],
    archivedVersionsCount: 0,
    trackers: [],
    statuses: DEFAULT_STANDARD_STATUS_CATALOG.map(toPublicStatusDto),
    activities: [],
    enabledModules: null,
    capabilities: {
      timeTracking: false,
      hasBranchField: false,
      hasMultiAssigneeField: false,
      hasTestSubissueTemplate: false,
    },
    containerIssues: [],
    profileGuard,
    onboarding: {
      showProfileUpgradeBanner: Boolean(
        (hasBaseUrl && profileSource === 'builtin-default') ||
          (hasApiKey && (!hasBaseUrl || profileSource === 'builtin-default'))
      ),
      missingBaseUrl: !hasBaseUrl,
      projectConfigured: Boolean(config?.projectConfigured),
      profileSource,
      probeHintCommand: 'node scripts/probe-redmine-instance.mjs --base-url <REDMINE_URL> --project <PROJECT_ID> --emit-profile',
    },
    activeDaySummary: {
      spentOn,
      weekdayLabel: weekdayLabels[weekday] || '周一',
      quotaHours,
      loggedHours: 0,
      gapHours: quotaHours,
      entries: [],
    },
  };
}

function createUnconfiguredHttpHandler({
  securityGuard,
  projections,
  getLiveState,
  getLiveMeta,
  getSecretsToScrub,
  credentialActions,
  updaterActions,
  profileActions,
  webRootDir,
}) {
  // Reuse the static workbench handler from routes.js via a minimal placeholder runtime config
  const staticShimHandler = createRedmineHttpHandler({
    config: { apiKey: '' },
    guardrails: { nowFn: () => Date.now() },
    projections,
    securityGuard,
    getSecretsToScrub,
    webRootDir,
  });

  const collectSecrets = (extra = []) => {
    const base = typeof getSecretsToScrub === 'function' ? getSecretsToScrub() : [];
    return [...(Array.isArray(base) ? base : []), ...extra].filter((s) => typeof s === 'string' && s.length > 0);
  };

  return async function handleUnconfiguredRequest(req, res) {
    const reqSecrets = [];
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers?.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { code: 'INVALID_URL', message: '非法请求路径' }, collectSecrets(reqSecrets));
      return true;
    }

    if (parsedUrl.pathname.startsWith('/redmine-workbench')) {
      return await staticShimHandler(req, res);
    }

    if (parsedUrl.pathname.startsWith('/api/redmine/')) {
      try {
        await securityGuard.assertAuthorized(req);
      } catch (err) {
        if (err instanceof SecurityRejectionError) {
          sendJson(res, err.statusCode, { code: err.code, message: err.message }, collectSecrets(reqSecrets));
          return true;
        }
        throw err;
      }

      const method = String(req.method || 'GET').toUpperCase();

      if (method === 'GET' && parsedUrl.pathname === '/api/redmine/bootstrap') {
        const live = getLiveState();
        const dto = buildUnconfiguredBootstrap(live.config, live.error, Date.now(), getLiveMeta?.() || {});
        sendJson(res, 200, dto, collectSecrets(reqSecrets));
        return true;
      }

      if (parsedUrl.pathname === '/api/redmine/credentials' && credentialActions) {
        try {
          if (method === 'GET') {
            const result = await credentialActions.getStatus();
            sendJson(res, 200, result, collectSecrets(reqSecrets));
            return true;
          }
          if (method === 'PUT') {
            const body = await readJsonBody(req);
            if (typeof body?.apiKey === 'string' && body.apiKey.trim()) {
              reqSecrets.push(body.apiKey, body.apiKey.trim());
            }
            const result = await credentialActions.saveApiKey(body?.apiKey);
            sendJson(res, 200, result, collectSecrets(reqSecrets));
            return true;
          }
          if (method === 'DELETE') {
            const result = await credentialActions.clearApiKey();
            sendJson(res, 200, result, collectSecrets(reqSecrets));
            return true;
          }
        } catch (err) {
          const status = err instanceof DomainValidationError ? err.statusCode : err?.statusCode || 500;
          sendJson(
            res,
            status,
            { code: err?.code || 'CREDENTIAL_ERROR', message: err?.message || '凭据操作失败' },
            collectSecrets(reqSecrets)
          );
          return true;
        }
      }

      if (parsedUrl.pathname === '/api/redmine/update' && updaterActions) {
        try {
          if (method === 'GET') {
            const result = await updaterActions.checkUpdate();
            sendJson(res, 200, result, collectSecrets(reqSecrets));
            return true;
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const result = await updaterActions.applyUpdate(body || {});
            sendJson(res, 200, result, collectSecrets(reqSecrets));
            return true;
          }
        } catch (err) {
          const status =
            err instanceof PluginUpdateError || err instanceof DomainValidationError ? err.statusCode : 500;
          sendJson(
            res,
            status,
            { code: err?.code || 'UPDATE_FAILED', message: err?.message || '检查或应用更新失败' },
            collectSecrets(reqSecrets)
          );
          return true;
        }
      }

      if (parsedUrl.pathname === '/api/redmine/profile' && method === 'GET') {
        const live = getLiveState();
        const guard = evaluateProfileGuard({
          profileState: {
            ...(live.config?.profileState || {
              source: 'builtin-default',
              locked: false,
              envPath: '',
              valid: true,
              failClosed: false,
              error: '',
            }),
            profile: live.config?.profile || DEFAULT_STANDARD_PROFILE,
          },
          configBaseUrl: live.config?.baseUrl || '',
        });
        sendJson(
          res,
          200,
          { profile: live.config?.profile || DEFAULT_STANDARD_PROFILE, ...guard },
          collectSecrets(reqSecrets)
        );
        return true;
      }

      if (parsedUrl.pathname === '/api/redmine/profile/reload' && method === 'POST' && profileActions) {
        const reloaded = await profileActions.reloadEnvProfile();
        sendJson(res, 200, reloaded, collectSecrets(reqSecrets));
        return true;
      }

      const bindingMatch = /^\/api\/redmine\/sessions\/([^/]+)\/binding$/.exec(parsedUrl.pathname);
      if (bindingMatch && method === 'GET') {
        const sid = decodeURIComponent(bindingMatch[1]);
        const rec = projections.resolveSessionRecord(sid) || projections.ensureSession(sid);
        sendJson(
          res,
          200,
          { projection: projections._snapshotProjection(rec.projection) },
          collectSecrets(reqSecrets)
        );
        return true;
      }

      if (/^\/api\/redmine\/sessions\/([^/]+)\/branch-recommend$/.test(parsedUrl.pathname) && method === 'GET') {
        sendJson(
          res,
          200,
          {
            branch: '',
            workspaceRootPresent: false,
            skippedReason: 'not_configured',
            scanBounded: false,
            scanLimit: 100,
            scannedCount: 0,
            scanTruncated: false,
            recommendations: [],
          },
          collectSecrets(reqSecrets)
        );
        return true;
      }

      const live = getLiveState();
      sendJson(
        res,
        503,
        {
          code: 'REDMINE_NOT_CONFIGURED',
          message:
            live.error ||
            '尚未配置 Redmine API 密钥，请在 DSH「设置 → Redmine」中填写 apiKey（或配置 REDMINE_API_KEY 环境变量）。',
        },
        collectSecrets(reqSecrets)
      );
      return true;
    }

    return false;
  };
}

/**
 * Cordis plugin lifecycle entry for DeepSeek Harness (`@deepseek-ai/dsh` `0.3.x`, verified on `0.3.0-rc.1` / `0.3.0-rc.4`).
 * Activates cleanly even before `apiKey` is configured so users can configure credentials inside DSH Settings,
 * and hot-reloads the Redmine client transparently whenever volatile settings change.
 */
export async function apply(ctx, rawConfig = {}) {
  const readOptionalService = (targetCtx, serviceName) => {
    if (!targetCtx) return undefined;
    try {
      if (typeof targetCtx.get === 'function') {
        return targetCtx.get(serviceName);
      }
      return targetCtx[serviceName];
    } catch {
      return undefined;
    }
  };

  const resolveWorkspaceForAgent = (agentOrSession) => {
    if (!agentOrSession) return null;
    try {
      const wd = readOptionalService(ctx, 'workingDirectory');
      if (wd && typeof wd.get === 'function') {
        // Real `@deepseek-ai/dsh-working-directory` expects `agent.session` (Session object);
        // try `agent.session` first and fall back to `agentOrSession` for mock/custom hosts.
        const candidates = [];
        if (agentOrSession.session && typeof agentOrSession.session === 'object') {
          candidates.push(agentOrSession.session);
        }
        candidates.push(agentOrSession);
        for (const cand of candidates) {
          try {
            const dir = wd.get(cand);
            if (typeof dir === 'string' && dir) return dir;
          } catch {
            // try next candidate
          }
        }
      }
    } catch {
      // ignore optional workingDirectory lookup failures
    }
    return (
      agentOrSession.session?.workspaceRoot ||
      agentOrSession.session?.cwd ||
      agentOrSession.workspaceRoot ||
      agentOrSession.cwd ||
      null
    );
  };

  const resolveSession = (sid) => {
    try {
      const agents = readOptionalService(ctx, 'agents');
      if (agents && typeof agents.get === 'function') {
        const agent = agents.get(sid);
        if (agent) return { id: sid, workspaceRoot: resolveWorkspaceForAgent(agent) };
      }
      const sessions = readOptionalService(ctx, 'sessions');
      if (sessions && typeof sessions.get === 'function') {
        const s = sessions.get(sid);
        if (s) return { id: sid, workspaceRoot: resolveWorkspaceForAgent(s) };
      }
    } catch {
      // Never leak Cordis inactive-context or missing-inject errors into HTTP responses
    }
    return null;
  };

  const resolveRawSession = (sid) => {
    try {
      const agents = readOptionalService(ctx, 'agents');
      if (agents && typeof agents.get === 'function') {
        const agent = agents.get(sid);
        if (agent) return agent.session || agent;
      }
      const sessions = readOptionalService(ctx, 'sessions');
      if (sessions && typeof sessions.get === 'function') {
        const s = sessions.get(sid);
        if (s) return s;
      }
    } catch {
      // ignore optional service lookup errors
    }
    return null;
  };

  const securityGuard = new RouteSecurityGuard();
  const sharedProjections = new RedmineProjectionService({
    guardrails: null,
    resolveSession,
  });

  let isDisposed = false;
  let injectedCredentialsService = null;
  let getRawConfig = () => rawConfig;
  const pluginVersion = readLocalPluginVersion();
  const credentialState = {
    available: false,
    writable: false,
    hasStoredRecord: false,
    recordKey: '',
    refKey: '',
    error: '',
  };

  const getCredentialService = () => injectedCredentialsService || readOptionalService(ctx, 'credentials');
  const getActiveSecrets = () =>
    [credentialState.recordKey, credentialState.refKey, unwrapVolatile(getRawConfig()?.apiKey), process.env.REDMINE_API_KEY]
      .flatMap((s) => (typeof s === 'string' && s.trim().length > 0 ? [s, s.trim()] : []));

  const syncCredentialsFromHost = async ({ allowAutoMigrate = false } = {}) => {
    const creds = getCredentialService();
    credentialState.available = Boolean(creds && typeof creds.readRecord === 'function');
    credentialState.writable = Boolean(
      creds && typeof creds.modifyRecord === 'function' && typeof creds.deleteRecord === 'function'
    );
    credentialState.error = '';

    if (!credentialState.available) {
      credentialState.hasStoredRecord = false;
      credentialState.recordKey = '';
      credentialState.refKey = '';
      return;
    }

    try {
      const rec = await creds.readRecord(CREDENTIAL_RECORD_KEY);
      if (rec && rec.kind === 'api-key' && typeof rec.key === 'string' && rec.key.trim()) {
        credentialState.recordKey = rec.key.trim();
        credentialState.hasStoredRecord = true;
      } else {
        credentialState.recordKey = '';
        credentialState.hasStoredRecord = false;
      }
    } catch (err) {
      credentialState.recordKey = '';
      credentialState.hasStoredRecord = false;
      credentialState.error = String(err?.message || '读取 DSH 凭据存储失败');
    }

    // One-time silent migration of legacy volatile config apiKey into `~/.dsh/.credentials.yaml`
    if (allowAutoMigrate && credentialState.writable && !credentialState.hasStoredRecord) {
      const legacyVal = unwrapVolatile(getRawConfig()?.apiKey);
      const legacyKey = typeof legacyVal === 'string' ? legacyVal.trim() : '';
      if (isValidApiKeyFormat(legacyKey)) {
        try {
          await creds.modifyRecord(CREDENTIAL_RECORD_KEY, async (cur) => cur ?? { kind: 'api-key', key: legacyKey });
          credentialState.recordKey = legacyKey;
          credentialState.hasStoredRecord = true;
        } catch (err) {
          credentialState.error = String(err?.message || '自动迁移密钥至 DSH 凭据存储失败');
        }
      }
    }

    if (typeof creds.resolve === 'function') {
      try {
        const resolvedRef = await creds.resolve('REDMINE_API_KEY');
        credentialState.refKey = typeof resolvedRef === 'string' ? resolvedRef.trim() : '';
      } catch {
        credentialState.refKey = '';
      }
    } else {
      credentialState.refKey = '';
    }
  };

  let activeRuntime = null;
  let activeFingerprint = null;
  let cachedEnvProfileState = loadEnvProfileSync();
  let liveTheme = 'auto';
  let liveAutoRefreshMinutes = 5;
  let liveDesktopNotifications = false;
  let liveContextInjectionEnabled = true;
  let liveContextInjectionMaxBytes = DEFAULT_CONTEXT_INJECTION_MAX_BYTES;
  let liveUpdateManifestUrl = '';
  let liveDefaultGitlabRepoUrl = '';

  const getContextInjectionConfig = () => {
    const cfg = getRawConfig();
    const rawEnabled = unwrapVolatile(cfg?.contextInjectionEnabled);
    const rawMax = unwrapVolatile(cfg?.contextInjectionMaxBytes);
    const enabled =
      rawEnabled === undefined ? liveContextInjectionEnabled : Boolean(rawEnabled);
    const maxBytes =
      rawMax === undefined ? liveContextInjectionMaxBytes : clampContextInjectionMaxBytes(rawMax);
    return { enabled, maxBytes };
  };

  const sharedForgeBridge = new RedmineForgeBridge({
    getForge: () => readOptionalService(ctx, 'forge'),
    getForgeStatus: () => readOptionalService(ctx, 'forge:status'),
    getForgeSession: () => readOptionalService(ctx, 'forgeSession'),
    getDefaultGitlabRepoUrl: () => liveDefaultGitlabRepoUrl,
  });

  const getLiveMeta = () => ({
    pluginVersion,
    autoRefreshMinutes: liveAutoRefreshMinutes,
    desktopNotifications: liveDesktopNotifications,
    credentialStorage: {
      available: credentialState.available,
      writable: credentialState.writable,
      hasStoredRecord: credentialState.hasStoredRecord,
      recordKey: CREDENTIAL_RECORD_KEY,
      ...(credentialState.error ? { error: credentialState.error } : {}),
    },
  });

  const credentialActions = {
    saveApiKey: async (rawKey) => {
      const trimmed = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!isValidApiKeyFormat(trimmed)) {
        throw new DomainValidationError('Redmine API 密钥格式非法（仅允许无空格可打印 ASCII 字符）', {
          statusCode: 400,
          code: 'INVALID_API_KEY',
        });
      }
      const creds = getCredentialService();
      if (!creds || typeof creds.modifyRecord !== 'function') {
        throw new DomainValidationError('当前 DSH 环境未提供可写的 credentials 凭据服务', {
          statusCode: 503,
          code: 'CREDENTIALS_UNAVAILABLE',
        });
      }
      await creds.modifyRecord(CREDENTIAL_RECORD_KEY, async () => ({ kind: 'api-key', key: trimmed }));
      await syncCredentialsFromHost({ allowAutoMigrate: false });
      ensureLiveRuntime();
      const live = tryReadLiveConfig(getRawConfig(), { resolvedCredential: credentialState });
      return {
        saved: true,
        pluginVersion,
        configSource: live.config?.configSource || 'none',
        credentialStorage: getLiveMeta().credentialStorage,
      };
    },
    clearApiKey: async () => {
      const creds = getCredentialService();
      if (creds && typeof creds.deleteRecord === 'function') {
        await creds.deleteRecord(CREDENTIAL_RECORD_KEY);
      }
      await syncCredentialsFromHost({ allowAutoMigrate: false });
      ensureLiveRuntime();
      const live = tryReadLiveConfig(getRawConfig(), { resolvedCredential: credentialState });
      return {
        cleared: true,
        pluginVersion,
        configSource: live.config?.configSource || 'none',
        credentialStorage: getLiveMeta().credentialStorage,
      };
    },
    getStatus: async () => {
      if (!credentialState.available && getCredentialService()) {
        await syncCredentialsFromHost({ allowAutoMigrate: false });
      }
      const live = tryReadLiveConfig(getRawConfig(), { resolvedCredential: credentialState });
      return {
        pluginVersion,
        configured: Boolean(live.ok && live.configured),
        configSource: live.config?.configSource || 'none',
        credentialStorage: getLiveMeta().credentialStorage,
      };
    },
  };

  const updaterActions = {
    checkUpdate: async () => {
      ensureLiveRuntime();
      const pluginManager = readOptionalService(ctx, 'pluginManager');
      return await checkForUpdate({
        currentVersion: pluginVersion,
        pluginManager,
        manifestUrl: liveUpdateManifestUrl,
      });
    },
    applyUpdate: async (body = {}) => {
      ensureLiveRuntime();
      const pluginManager = readOptionalService(ctx, 'pluginManager');
      return await applyPluginUpdate({
        currentVersion: pluginVersion,
        expectedVersion: body?.expectedVersion,
        pluginManager,
        manifestUrl: liveUpdateManifestUrl,
      });
    },
  };

  const profileActions = {
    reloadEnvProfile: async () => {
      cachedEnvProfileState = loadEnvProfileSync();
      ensureLiveRuntime();
      if (activeRuntime) {
        return { reloaded: true, ...activeRuntime.guardrails.getProfileStatus() };
      }
      const live = tryReadLiveConfig(getRawConfig(), {
        resolvedCredential: credentialState,
        envProfileState: cachedEnvProfileState,
      });
      const guard = evaluateProfileGuard({
        profileState: {
          ...(live.config?.profileState || {
            source: 'builtin-default',
            locked: false,
            envPath: '',
            valid: true,
            failClosed: false,
            error: '',
          }),
          profile: live.config?.profile || DEFAULT_STANDARD_PROFILE,
        },
        configBaseUrl: live.config?.baseUrl || '',
      });
      return { reloaded: true, profile: live.config?.profile || DEFAULT_STANDARD_PROFILE, ...guard };
    },
  };

  const ensureLiveRuntime = () => {
    if (isDisposed) {
      if (activeRuntime) {
        activeRuntime.dispose();
        activeRuntime = null;
        activeFingerprint = null;
      }
      return { runtime: null, live: { ok: false, configured: false, error: '插件已卸载' } };
    }
    const live = tryReadLiveConfig(getRawConfig(), {
      resolvedCredential: credentialState,
      envProfileState: cachedEnvProfileState,
    });
    if (live.ok && live.config) {
      liveTheme = live.config.theme || 'auto';
      liveAutoRefreshMinutes = live.config.autoRefreshMinutes ?? 5;
      liveDesktopNotifications = Boolean(live.config.desktopNotifications);
      liveContextInjectionEnabled = live.config.contextInjectionEnabled !== false;
      liveContextInjectionMaxBytes = clampContextInjectionMaxBytes(live.config.contextInjectionMaxBytes);
      liveUpdateManifestUrl = live.config.updateManifestUrl || '';
      liveDefaultGitlabRepoUrl = live.config.defaultGitlabRepoUrl || '';
    }
    if (!live.ok || !live.configured) {
      if (activeRuntime) {
        activeRuntime.dispose();
        activeRuntime = null;
        activeFingerprint = null;
      }
      return { runtime: null, live };
    }
    if (!activeRuntime || activeFingerprint !== live.fingerprint) {
      if (activeRuntime) activeRuntime.dispose();
      activeRuntime = createRedminePluginRuntime(live.config, {
        preNormalizedConfig: live.config,
        envProfileState: cachedEnvProfileState,
        resolveSession,
        resolveSessionObject: resolveRawSession,
        resolveWorkspaceRoot: resolveWorkspaceForAgent,
        sharedProjections,
        securityGuard,
        forgeBridge: sharedForgeBridge,
        getTheme: () => liveTheme,
        getLiveMeta,
        getSecretsToScrub: getActiveSecrets,
        credentialActions,
        updaterActions,
        profileActions,
      });
      activeFingerprint = live.fingerprint;
      activeRuntime.client.getCurrentUser().catch(() => {});
    }
    return { runtime: activeRuntime, live };
  };

  const unconfiguredHttpHandler = createUnconfiguredHttpHandler({
    securityGuard,
    projections: sharedProjections,
    getLiveState: () =>
      tryReadLiveConfig(getRawConfig(), {
        resolvedCredential: credentialState,
        envProfileState: cachedEnvProfileState,
      }),
    getLiveMeta,
    getSecretsToScrub: getActiveSecrets,
    credentialActions,
    updaterActions,
    profileActions,
  });

  const liveHttpHandler = async (req, res) => {
    const { runtime } = ensureLiveRuntime();
    if (!runtime) return await unconfiguredHttpHandler(req, res);
    return await runtime.httpHandler(req, res);
  };

  // Build live-dispatching tool bridge so all 5 tools stay registered across volatile config updates
  const toolShell = new RedmineToolBridge({
    config: { apiKey: '' },
    guardrails: null,
    projections: sharedProjections,
    resolveWorkspaceRoot: resolveWorkspaceForAgent,
  });
  const baseCreateHandlers = toolShell.createToolHandlers.bind(toolShell);
  toolShell.createToolHandlers = () => {
    const templateHandlers = baseCreateHandlers();
    const wrapped = {};
    for (const toolName of Object.keys(templateHandlers)) {
      wrapped[toolName] = async (input = {}, toolCtx = {}) => {
        const { runtime, live } = ensureLiveRuntime();
        if (!runtime) {
          return {
            ok: false,
            code: 'NOT_CONFIGURED',
            message:
              live.error ||
              '尚未配置 Redmine API 密钥，请在 DSH「设置 → Redmine」中填写 apiKey（或配置 REDMINE_API_KEY 环境变量）。',
          };
        }
        return await runtime.tools[toolName](input, toolCtx);
      };
    }
    return wrapped;
  };

  // Initial credential sync + optional silent migration before priming runtime
  await syncCredentialsFromHost({ allowAutoMigrate: true });
  ensureLiveRuntime();

  const disposers = [];
  const runDisposer = (d) => {
    try {
      if (typeof d === 'function') return d();
      if (d && typeof d.dispose === 'function') return d.dispose();
    } catch {
      // ignore
    }
    return undefined;
  };

  const registerCleanup = (targetCtx, fn) => {
    if (typeof targetCtx?.effect === 'function') {
      return targetCtx.effect(() => fn);
    }
    if (typeof targetCtx?.on === 'function') {
      targetCtx.on('dispose', fn);
    }
    return null;
  };

  // Hot-reload client whenever ~/.dsh/.credentials.yaml changes across desktop/web profiles
  if (typeof ctx?.on === 'function') {
    const unsubRecord = ctx.on('credentials/record-updated', (key) => {
      if (isDisposed) return;
      if (!key || key === CREDENTIAL_RECORD_KEY) {
        void syncCredentialsFromHost({ allowAutoMigrate: false })
          .then(() => {
            if (!isDisposed) ensureLiveRuntime();
          })
          .catch(() => {});
      }
    });
    const unsubRef = ctx.on('credentials/reference-updated', (ref) => {
      if (isDisposed) return;
      if (!ref || ref === 'REDMINE_API_KEY') {
        void syncCredentialsFromHost({ allowAutoMigrate: false })
          .then(() => {
            if (!isDisposed) ensureLiveRuntime();
          })
          .catch(() => {});
      }
    });
    if (typeof unsubRecord === 'function') disposers.push(unsubRecord);
    if (typeof unsubRef === 'function') disposers.push(unsubRef);
  }

  if (typeof ctx?.inject === 'function') {
    // Late-bind `credentials` if host mounts it after plugin activation
    disposers.push(
      ctx.inject(['credentials'], (scope) => {
        injectedCredentialsService = scope?.credentials || readOptionalService(scope, 'credentials') || null;
        if (!isDisposed && injectedCredentialsService) {
          void syncCredentialsFromHost({ allowAutoMigrate: true })
            .then(() => {
              if (!isDisposed) ensureLiveRuntime();
            })
            .catch(() => {});
        }
        if (typeof scope?.effect === 'function') {
          scope.effect(() => () => {
            injectedCredentialsService = null;
          });
        }
      })
    );
    // Suppress duplicate auto-generated settings form on 0.3.0-rc.4 (`configure`),
    // or register the `dsh-redmine` settings section on `settingsScope`-based hosts (`installSection`).
    disposers.push(
      ctx.inject(['settings'], (scope) => {
        if (typeof scope?.settings?.configure === 'function' && ctx.fiber) {
          scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber));
        } else if (
          typeof scope?.settings?.installSection === 'function' &&
          typeof Config?.toJSON === 'function'
        ) {
          const plainBaseEntry = extractPlainBaseConfig(rawConfig);
          scope.settings.installSection(ctx, name, Config, plainBaseEntry, {
            setSource: (nextGetter) => {
              getRawConfig = typeof nextGetter === 'function' ? nextGetter : () => rawConfig;
            },
            onChange: () => {
              if (!isDisposed) ensureLiveRuntime();
            },
          });
        }
      })
    );
    disposers.push(
      ctx.inject(['sessionProjections'], (scope) => {
        if (typeof scope?.effect === 'function') {
          scope.effect(async () => {
            const handle = await sharedProjections.registerWithHost(scope);
            return () => {
              if (handle && typeof handle.dispose === 'function') {
                return handle.dispose();
              }
            };
          });
        } else {
          void sharedProjections.registerWithHost(scope).then((handle) => {
            if (handle && typeof handle.dispose === 'function' && typeof scope?.on === 'function') {
              scope.on('dispose', () => {
                void handle.dispose();
              });
            }
          });
        }
      })
    );
    disposers.push(
      ctx.inject(['webServer'], (scope) => {
        if (typeof scope?.effect === 'function') {
          scope.effect(() => {
            const routeDisposers = registerRoutesWithHost(scope, liveHttpHandler);
            return () => {
              for (const fn of routeDisposers) runDisposer(fn);
            };
          });
        } else {
          const routeDisposers = registerRoutesWithHost(scope, liveHttpHandler);
          if (typeof scope?.on === 'function') {
            scope.on('dispose', () => {
              for (const fn of routeDisposers) runDisposer(fn);
            });
          }
        }
      })
    );
    disposers.push(
      ctx.inject(['tools'], (scope) => {
        if (typeof scope?.effect === 'function') {
          scope.effect(() => {
            const { disposers: toolDisposers } = toolShell.registerWithHost(scope);
            return () => {
              for (const fn of toolDisposers) runDisposer(fn);
            };
          });
        } else {
          const { disposers: toolDisposers } = toolShell.registerWithHost(scope);
          if (typeof scope?.on === 'function') {
            scope.on('dispose', () => {
              for (const fn of toolDisposers) runDisposer(fn);
            });
          }
        }
      })
    );
    disposers.push(
      ctx.inject(['systemPrompt'], (scope) => {
        const sp = scope?.systemPrompt || readOptionalService(scope, 'systemPrompt');
        if (!sp) return;
        if (typeof scope?.effect === 'function') {
          scope.effect(() => {
            const reg = registerRedmineContextInjection(sp, {
              projections: sharedProjections,
              getContextConfig: getContextInjectionConfig,
            });
            return () => runDisposer(reg.dispose);
          });
        } else {
          const reg = registerRedmineContextInjection(sp, {
            projections: sharedProjections,
            getContextConfig: getContextInjectionConfig,
          });
          if (typeof scope?.on === 'function') {
            scope.on('dispose', () => runDisposer(reg.dispose));
          }
        }
      })
    );
  } else {
    const handle = await sharedProjections.registerWithHost(ctx);
    if (handle && typeof handle.dispose === 'function') {
      disposers.push(() => handle.dispose());
    }
    disposers.push(...registerRoutesWithHost(ctx, liveHttpHandler));
    const { disposers: toolDisposers } = toolShell.registerWithHost(ctx);
    disposers.push(...toolDisposers);
    const sp = readOptionalService(ctx, 'systemPrompt');
    if (sp) {
      const reg = registerRedmineContextInjection(sp, {
        projections: sharedProjections,
        getContextConfig: getContextInjectionConfig,
      });
      disposers.push(reg.dispose);
    }
  }

  const cleanup = () => {
    isDisposed = true;
    injectedCredentialsService = null;
    for (const d of disposers) runDisposer(d);
    if (activeRuntime) {
      activeRuntime.dispose();
      activeRuntime = null;
      activeFingerprint = null;
    }
    sharedForgeBridge.invalidateCaches();
    sharedProjections.dispose();
  };

  registerCleanup(ctx, cleanup);
}

export {
  RedmineClient,
  RedmineForgeBridge,
  TextileMacroCodec,
  HierarchyAggregator,
  TransitionValidator,
  TimesheetLedger,
  TriageNoteStore,
  BranchIssueRecommender,
  extractCandidateIssueIdsFromBranch,
  CloseoutLedgerStore,
  CloseoutActionService,
  PeriodTimesheetReconciler,
  renderPeriodReportDraft,
  escapeCsvCell,
  shiftCalendarDate,
  computeWeekCalendarRange,
  DomainGuardrailService,
  RouteSecurityGuard,
  RedmineProjectionService,
  RedmineToolBridge,
  convertAccumulatedSecToStagedHours,
  readRedmineSessionProjection,
  registerRedmineContextInjection,
  renderBoundIssueContextSnapshot,
  sanitizeUntrustedField,
  truncateUtf8ByCodePoints,
  wrapUntrustedPayload,
  TRUST_BOUNDARY_NOTICE,
  REDMINE_SESSION_PROJECTION_KEY,
  REDMINE_SESSION_SCHEMA_VERSION,
  REDMINE_SESSION_CONTRACT_STABILITY,
};

export default {
  name,
  inject,
  Config,
  apply,
};
