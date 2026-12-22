import { ScutechRedmineClient } from './adapters/scutech-redmine-client.js';
import { TextileMacroCodec } from './adapters/textile-macro-codec.js';
import {
  buildSchemasteryConfig,
  normalizePluginConfig,
  resolveHostSchemastery,
  tryReadLiveConfig,
} from './config.js';
import {
  CONTAINER_ISSUE_PRESETS,
  DBACKUP2_TRACKERS,
  SCUTECH_STATUS_CATALOG,
  VERIFIED_ACTIVITIES,
  formatShanghaiDate,
  parseIsoDateStrict,
  toPublicStatusDto,
} from './constants.js';
import { DomainGuardrailService } from './domain/guardrail-service.js';
import { HierarchyAggregator } from './domain/hierarchy-aggregator.js';
import { TimesheetLedger } from './domain/timesheet-ledger.js';
import { TransitionValidator } from './domain/transition-validator.js';
import { TriageNoteStore } from './domain/triage-note-store.js';
import { RedmineProjectionService, convertAccumulatedSecToStagedHours } from './projections.js';
import { createRedmineHttpHandler, registerRoutesWithHost } from './routes.js';
import { RouteSecurityGuard, SecurityRejectionError } from './security.js';
import { RedmineToolBridge } from './tools.js';

export const name = 'dsh-redmine';

export const inject = {
  sessionProjections: { required: false },
  tools: { required: false },
  webServer: { required: false },
  agents: { required: false },
  workingDirectory: { required: false },
  settings: { required: false },
};

export const Config = buildSchemasteryConfig(resolveHostSchemastery());

/**
 * Instantiates the self-contained 4-layer `dsh-redmine` runtime graph.
 * Used both by Cordis `apply(ctx, config)` inside DSH 0.3.x and by `node:test` integration suites.
 */
export function createRedminePluginRuntime(rawConfig, options = {}) {
  const config = normalizePluginConfig(rawConfig);
  const nowFn = options.nowFn || (() => Date.now());
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const client = new ScutechRedmineClient(config, { fetchImpl, nowFn });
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
  const httpHandler = createRedmineHttpHandler({
    config,
    guardrails,
    projections,
    securityGuard,
    webRootDir: options.webRootDir,
  });
  const toolBridge = new RedmineToolBridge({
    config,
    guardrails,
    projections,
    resolveWorkspaceRoot: options.resolveWorkspaceRoot,
  });
  const tools = toolBridge.createToolHandlers();

  const dispose = () => {
    client.invalidateCaches();
    guardrails.invalidateHoursCache();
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
    httpHandler,
    toolBridge,
    tools,
    dispose,
  };
}

function buildUnconfiguredBootstrap(config, errorMsg, nowMs) {
  const spentOn = formatShanghaiDate(nowMs);
  const parsed = parseIsoDateStrict(spentOn);
  const weekday = parsed.valid ? new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay() : 1;
  const weekdayLabels = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const quotaHours = weekday === 5 ? 6.0 : weekday === 0 || weekday === 6 ? 0.0 : 8.0;
  return {
    configured: false,
    configSource: 'none',
    configMessage:
      errorMsg ||
      '尚未配置 Redmine API 密钥，请在 DSH「设置 → Redmine 工作台」中填写 apiKey（或配置 REDMINE_API_KEY 环境变量）。',
    baseUrl: config?.baseUrl || '',
    defaultProjectId: config?.defaultProjectId || 13,
    defaultProjectKey: config?.defaultProjectKey || 'dbackup2',
    currentUser: null,
    openVersions: [],
    archivedVersionsCount: 0,
    trackers: [...DBACKUP2_TRACKERS],
    statuses: SCUTECH_STATUS_CATALOG.map(toPublicStatusDto),
    activities: [...VERIFIED_ACTIVITIES],
    containerIssues: [...CONTAINER_ISSUE_PRESETS],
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

function createUnconfiguredHttpHandler({ securityGuard, projections, getLiveState, webRootDir }) {
  // Reuse the static workbench handler from routes.js via a minimal placeholder runtime config
  const staticShimHandler = createRedmineHttpHandler({
    config: { apiKey: '' },
    guardrails: { nowFn: () => Date.now() },
    projections,
    securityGuard,
    webRootDir,
  });

  return async function handleUnconfiguredRequest(req, res) {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers?.host || 'localhost'}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 'INVALID_URL', message: '非法请求路径' }));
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
          res.writeHead(err.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ code: err.code, message: err.message }));
          return true;
        }
        throw err;
      }

      if (String(req.method || 'GET').toUpperCase() === 'GET' && parsedUrl.pathname === '/api/redmine/bootstrap') {
        const live = getLiveState();
        const dto = buildUnconfiguredBootstrap(live.config, live.error, Date.now());
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(dto));
        return true;
      }

      const bindingMatch = /^\/api\/redmine\/sessions\/([^/]+)\/binding$/.exec(parsedUrl.pathname);
      if (bindingMatch && String(req.method || 'GET').toUpperCase() === 'GET') {
        const sid = decodeURIComponent(bindingMatch[1]);
        const rec = projections.resolveSessionRecord(sid) || projections.ensureSession(sid);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify({ projection: projections._snapshotProjection(rec.projection) }));
        return true;
      }

      const live = getLiveState();
      res.writeHead(503, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          code: 'REDMINE_NOT_CONFIGURED',
          message:
            live.error ||
            '尚未配置 Redmine API 密钥，请在 DSH「设置 → Redmine」中填写 apiKey（或配置 REDMINE_API_KEY 环境变量）。',
        })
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
  const resolveWorkspaceForAgent = (agent) => {
    if (!agent) return null;
    try {
      const wd = ctx?.workingDirectory;
      if (wd && typeof wd.get === 'function') {
        const dir = wd.get(agent);
        if (typeof dir === 'string' && dir) return dir;
      }
    } catch {
      // ignore optional workingDirectory lookup failures
    }
    return agent.workspaceRoot || agent.cwd || null;
  };

  const resolveSession = (sid) => {
    if (typeof ctx?.agents?.get === 'function') {
      const agent = ctx.agents.get(sid);
      if (agent) return { id: sid, workspaceRoot: resolveWorkspaceForAgent(agent) };
    }
    if (typeof ctx?.sessions?.get === 'function') {
      const s = ctx.sessions.get(sid);
      if (s) return { id: sid, workspaceRoot: s.workspaceRoot || s.cwd || null };
    }
    return null;
  };

  const securityGuard = new RouteSecurityGuard();
  const sharedProjections = new RedmineProjectionService({
    guardrails: null,
    resolveSession,
  });

  let activeRuntime = null;
  let activeFingerprint = null;

  const ensureLiveRuntime = () => {
    const live = tryReadLiveConfig(rawConfig);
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
        resolveSession,
        resolveWorkspaceRoot: resolveWorkspaceForAgent,
        sharedProjections,
        securityGuard,
      });
      activeFingerprint = live.fingerprint;
      // Prime currentUser cache asynchronously (non-blocking if intranet VPN is temporarily offline)
      activeRuntime.client.getCurrentUser().catch(() => {});
    }
    return { runtime: activeRuntime, live };
  };

  const unconfiguredHttpHandler = createUnconfiguredHttpHandler({
    securityGuard,
    projections: sharedProjections,
    getLiveState: () => tryReadLiveConfig(rawConfig),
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

  // Prime runtime immediately if already configured via env or saved profile config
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

  if (typeof ctx?.inject === 'function') {
    // Suppress duplicate auto-generated settings form; `client.js` registers dedicated `settings.section` (`设置 → Redmine`).
    disposers.push(
      ctx.inject(['settings'], (scope) => {
        if (typeof scope?.settings?.configure === 'function' && ctx.fiber) {
          scope.effect(() => scope.settings.configure({ auto: false }, ctx.fiber));
        }
      })
    );
    disposers.push(
      ctx.inject(['sessionProjections'], async (scope) => {
        const handle = await sharedProjections.registerWithHost(scope);
        if (handle && typeof handle.dispose === 'function' && typeof scope.on === 'function') {
          scope.on('dispose', () => {
            void handle.dispose();
          });
        }
      })
    );
    disposers.push(
      ctx.inject(['webServer'], (scope) => {
        const routeDisposers = registerRoutesWithHost(scope, liveHttpHandler);
        if (typeof scope.on === 'function') {
          scope.on('dispose', () => {
            for (const fn of routeDisposers) runDisposer(fn);
          });
        }
      })
    );
    disposers.push(
      ctx.inject(['tools'], (scope) => {
        const { disposers: toolDisposers } = toolShell.registerWithHost(scope);
        if (typeof scope.on === 'function') {
          scope.on('dispose', () => {
            for (const fn of toolDisposers) runDisposer(fn);
          });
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
  }

  const cleanup = () => {
    for (const d of disposers) runDisposer(d);
    if (activeRuntime) {
      activeRuntime.dispose();
      activeRuntime = null;
    }
    sharedProjections.dispose();
  };

  if (typeof ctx?.on === 'function') {
    ctx.on('dispose', cleanup);
  }
}

export {
  ScutechRedmineClient,
  TextileMacroCodec,
  HierarchyAggregator,
  TransitionValidator,
  TimesheetLedger,
  TriageNoteStore,
  DomainGuardrailService,
  RouteSecurityGuard,
  RedmineProjectionService,
  RedmineToolBridge,
  convertAccumulatedSecToStagedHours,
};

export default {
  name,
  inject,
  Config,
  apply,
};
