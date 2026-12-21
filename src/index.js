import { ScutechRedmineClient } from './adapters/scutech-redmine-client.js';
import { TextileMacroCodec } from './adapters/textile-macro-codec.js';
import { buildSchemasteryConfig, normalizePluginConfig } from './config.js';
import { DomainGuardrailService } from './domain/guardrail-service.js';
import { HierarchyAggregator } from './domain/hierarchy-aggregator.js';
import { TimesheetLedger } from './domain/timesheet-ledger.js';
import { TransitionValidator } from './domain/transition-validator.js';
import { TriageNoteStore } from './domain/triage-note-store.js';
import { RedmineProjectionService, convertAccumulatedSecToStagedHours } from './projections.js';
import { createRedmineHttpHandler, registerRoutesWithHost } from './routes.js';
import { RouteSecurityGuard } from './security.js';
import { RedmineToolBridge } from './tools.js';

export const name = 'dsh-redmine';

export const inject = {
  sessionProjections: { required: false },
};

// Optional peer-dependency lookup for `@deepseek-ai/schemastery`
let SchemaRef = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  SchemaRef = mod.default || mod.Schema || mod;
} catch {
  SchemaRef = null;
}

export const Config = buildSchemasteryConfig(SchemaRef);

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

  const projections = new RedmineProjectionService({
    guardrails,
    resolveSession: options.resolveSession,
    nowFn,
  });

  const securityGuard = new RouteSecurityGuard(options.securityOptions);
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
  });
  const tools = toolBridge.createToolHandlers();

  const dispose = () => {
    client.invalidateCaches();
    guardrails.invalidateHoursCache();
    projections.dispose();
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

/**
 * Cordis plugin lifecycle entry for DeepSeek Harness (`@deepseek-ai/dsh` `0.3.0-rc.1` / `0.3.0-rc.2`).
 */
export async function apply(ctx, rawConfig = {}) {
  const runtime = createRedminePluginRuntime(rawConfig, {
    resolveSession: (sid) => {
      if (typeof ctx?.sessions?.get === 'function') {
        const s = ctx.sessions.get(sid);
        if (s) return { id: sid, workspaceRoot: s.workspaceRoot || s.cwd || null };
      }
      return null;
    },
  });

  // Prime currentUser cache asynchronously (non-blocking if intranet VPN is temporarily offline at boot)
  runtime.client.getCurrentUser().catch(() => {});

  await runtime.projections.registerWithHost(ctx);
  const routeDisposers = registerRoutesWithHost(ctx, runtime.httpHandler);
  const { disposers: toolDisposers } = runtime.toolBridge.registerWithHost(ctx);

  const cleanup = () => {
    for (const fn of [...routeDisposers, ...toolDisposers]) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    runtime.dispose();
  };

  if (typeof ctx?.on === 'function') {
    ctx.on('dispose', cleanup);
  }

  return runtime;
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
