import { DomainValidationError } from './domain/transition-validator.js';

export const REDMINE_SESSION_PROJECTION_KEY = 'redmineSession';
export const REDMINE_SESSION_SCHEMA_VERSION = 1;
export const REDMINE_SESSION_CONTRACT_STABILITY = 'v1-provisional';

/**
 * Dual-host read helper for the `redmineSession` (`v1-provisional`) session projection.
 * Supports:
 * - Real DSH `0.2.3+` / `0.3.0-rc.1`: `ctx` or `ctx.sessionProjections.getProjections(session, ['redmineSession']) -> { values: { redmineSession } }`
 * - Async `sessionProjections.register()` handle: `handle.stateOf(session)` or `handle.get(sessionId)`
 * - Legacy registries: `stateOf(sessionOrId, 'redmineSession')` / `getState(sessionOrId, 'redmineSession')`
 * - Local `RedmineProjectionService`: `getProjection(sessionId)`
 * Accepts either a DSH `session` object or a string `sessionId`. Never throws; returns `null` when absent/invalid.
 */
export async function readRedmineSessionProjection(hostOrRegistry, sessionOrId) {
  if (!hostOrRegistry || !sessionOrId) return null;
  const isSessionObj = typeof sessionOrId === 'object' && !Array.isArray(sessionOrId);
  const sid = isSessionObj
    ? String(sessionOrId.id || sessionOrId.sessionId || '').trim()
    : typeof sessionOrId === 'string'
      ? sessionOrId.trim()
      : '';
  if (!isSessionObj && !sid) return null;

  // Safely unwrap Cordis v4 `ctx` via `ctx.get('sessionProjections')` inside try/catch so
  // uninjected/inactive Cordis proxies never throw synchronously.
  const isCordisCtx =
    typeof hostOrRegistry === 'object' &&
    typeof hostOrRegistry.inject === 'function' &&
    typeof hostOrRegistry.effect === 'function';
  let target = null;
  if (isCordisCtx) {
    try {
      target =
        typeof hostOrRegistry.get === 'function'
          ? hostOrRegistry.get('sessionProjections')
          : hostOrRegistry.sessionProjections;
    } catch {
      return null;
    }
    if (!target || typeof target !== 'object') return null;
  } else {
    try {
      target =
        hostOrRegistry.sessionProjections && typeof hostOrRegistry.sessionProjections === 'object'
          ? hostOrRegistry.sessionProjections
          : hostOrRegistry;
    } catch {
      return null;
    }
  }

  const looksLikeProjection = (obj) =>
    Boolean(
      obj &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        ('schemaVersion' in obj ||
          'rev' in obj ||
          'boundIssue' in obj ||
          'issueId' in obj ||
          'projectId' in obj ||
          'timer' in obj ||
          'linkedTaskGroup' in obj ||
          'hasWorkspace' in obj)
    );

  const unwrapProjectionPayload = (res, { containerOnly = false } = {}) => {
    if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
    if (res instanceof Map) {
      return res.get(REDMINE_SESSION_PROJECTION_KEY) ?? null;
    }
    if (res.values && typeof res.values === 'object' && !Array.isArray(res.values)) {
      return res.values[REDMINE_SESSION_PROJECTION_KEY] ?? null;
    }
    if (REDMINE_SESSION_PROJECTION_KEY in res) {
      return res[REDMINE_SESSION_PROJECTION_KEY] ?? null;
    }
    if (containerOnly) return null;
    return looksLikeProjection(res) ? res : null;
  };

  let raw = null;
  // When `getProjections` is present (DSH 0.2.3+ / 0.3.0-rc.1), treat it as authoritative and
  // never fall through to deprecated `ctx.sessionProjections.stateOf()` on empty `{ values: {} }`.
  if (typeof target.getProjections === 'function') {
    try {
      const res = await target.getProjections(sessionOrId, [REDMINE_SESSION_PROJECTION_KEY]);
      raw = unwrapProjectionPayload(res, { containerOnly: true });
    } catch {
      raw = null;
    }
  } else if (typeof target.stateOf === 'function') {
    try {
      const res = await target.stateOf(sessionOrId, REDMINE_SESSION_PROJECTION_KEY);
      raw = unwrapProjectionPayload(res);
    } catch {
      raw = null;
    }
  } else if (typeof target.getState === 'function') {
    try {
      const res = await target.getState(sessionOrId, REDMINE_SESSION_PROJECTION_KEY);
      raw = unwrapProjectionPayload(res);
    } catch {
      raw = null;
    }
  } else if (typeof target.getProjection === 'function' && sid) {
    try {
      raw = await target.getProjection(sid);
    } catch {
      raw = null;
    }
  } else if (typeof target.get === 'function') {
    try {
      const res = await target.get(isSessionObj ? (sid || sessionOrId) : sid);
      raw = unwrapProjectionPayload(res);
    } catch {
      raw = null;
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const parsePosInt = (v) => {
    if (typeof v === 'boolean' || v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const bound = raw.boundIssue && typeof raw.boundIssue === 'object' && !Array.isArray(raw.boundIssue) ? raw.boundIssue : null;
  const issueId = parsePosInt(raw.issueId) ?? parsePosInt(bound?.id);
  const projectId = parsePosInt(raw.projectId) ?? parsePosInt(bound?.projectId);
  const updatedOn =
    typeof raw.updatedOn === 'string' && raw.updatedOn
      ? raw.updatedOn
      : typeof bound?.updatedOnUtc === 'string' && bound.updatedOnUtc
        ? bound.updatedOnUtc
        : null;

  return {
    ...raw,
    schemaVersion: Number(raw.schemaVersion || REDMINE_SESSION_SCHEMA_VERSION),
    contractStability: String(raw.contractStability || REDMINE_SESSION_CONTRACT_STABILITY),
    instanceBaseUrl: typeof raw.instanceBaseUrl === 'string' ? raw.instanceBaseUrl : '',
    projectId,
    issueId,
    updatedOn,
  };
}

/**
 * Converts accumulated timer seconds into staged hours (`INV-6` §7.2):
 * - Zero-duration early exit: `<= 0` returns `{ shouldStage: false, hours: 0 }`.
 * - Positive duration: `Math.min(12.0, Math.max(0.5, Math.round(accumulatedSec / 1800) * 0.5))`.
 */
export function convertAccumulatedSecToStagedHours(accumulatedSec) {
  const sec = Number(accumulatedSec || 0);
  if (!Number.isFinite(sec) || sec <= 0) {
    return {
      shouldStage: false,
      hours: 0,
      reason: '当前累计时长为 0，无需生成待提交工时',
    };
  }
  const roundedHalfHours = Math.round(sec / 1800) * 0.5;
  const hours = Math.min(12.0, Math.max(0.5, Number(roundedHalfHours.toFixed(2))));
  return {
    shouldStage: true,
    hours,
  };
}

/**
 * Zero-dependency Zod-compatible validator for DSH `0.3.x` `@deepseek-ai/dsh-session-projection`.
 */
const REDMINE_PROJECTION_STATE_SCHEMA = Object.freeze({
  parse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('redmineSession projection state must be a plain object');
    }
    return value;
  },
  safeParse(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { success: false, error: new TypeError('redmineSession projection state must be a plain object') };
    }
    return { success: true, data: value };
  },
});

export class RedmineProjectionService {
  /**
   * @param {{
   *   guardrails: import('./domain/guardrail-service.js').DomainGuardrailService,
   *   resolveSession?: (sessionId: string) => { id: string, workspaceRoot?: string | null } | null,
   *   nowFn?: () => number,
   * }} deps
   */
  constructor(deps) {
    this.guardrails = deps.guardrails;
    this.nowFn = deps.nowFn || (() => Date.now());
    this._externalResolveSession = deps.resolveSession || null;
    /** @type {Map<string, { workspaceRoot: string | null, projection: import('./types.js').RedmineSessionProjection }>} */
    this._sessions = new Map();
    this._projectionHandle = null;
  }

  ensureSession(sessionId, { workspaceRoot = null } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    let record = this._sessions.get(sid);
    if (!record) {
      record = {
        workspaceRoot: workspaceRoot || null,
        projection: {
          schemaVersion: REDMINE_SESSION_SCHEMA_VERSION,
          contractStability: REDMINE_SESSION_CONTRACT_STABILITY,
          rev: 1,
          hasWorkspace: Boolean(workspaceRoot),
          instanceBaseUrl: String(this.guardrails?.client?.baseUrl || ''),
          projectId: null,
          issueId: null,
          updatedOn: null,
          boundIssue: null,
          linkedTaskGroup: [],
          timer: {
            running: false,
            accumulatedSec: 0,
            lastResumedAtMs: null,
            serverNowMs: this.nowFn(),
          },
        },
      };
      this._sessions.set(sid, record);
    } else if (workspaceRoot !== undefined && workspaceRoot !== null) {
      record.workspaceRoot = workspaceRoot;
      record.projection.hasWorkspace = true;
    }
    return record;
  }

  resolveSessionRecord(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const existing = this._sessions.get(sid);
    if (existing) {
      if (!existing.workspaceRoot && typeof this._externalResolveSession === 'function') {
        const hostSession = this._externalResolveSession(sid);
        if (hostSession && hostSession.workspaceRoot) {
          return this.ensureSession(sid, { workspaceRoot: hostSession.workspaceRoot });
        }
      }
      return existing;
    }

    if (typeof this._externalResolveSession === 'function') {
      const hostSession = this._externalResolveSession(sid);
      if (hostSession) {
        return this.ensureSession(sid, { workspaceRoot: hostSession.workspaceRoot ?? null });
      }
    }
    return null;
  }

  getWorkspaceRootForSession(sessionId) {
    if (!sessionId) return null;
    const rec = this.resolveSessionRecord(sessionId);
    return rec ? rec.workspaceRoot : null;
  }

  async registerWithHost(ctx) {
    const sp = ctx?.sessionProjections;
    if (!sp || typeof sp.register !== 'function') {
      return null;
    }
    const definition = {
      key: REDMINE_SESSION_PROJECTION_KEY,
      stateVersion: REDMINE_SESSION_SCHEMA_VERSION,
      stateSchema: REDMINE_PROJECTION_STATE_SCHEMA,
      init: (header) => {
        const sid = String(header?.id || header?.sessionId || 'default');
        const ws = header?.workspaceRoot || header?.cwd || null;
        const rec = this.ensureSession(sid, { workspaceRoot: ws });
        return this._snapshotProjection(rec.projection);
      },
      apply: (state) => state,
    };
    this._projectionHandle = await sp.register(definition);
    return this._projectionHandle;
  }

  _snapshotProjection(proj) {
    const bound = proj.boundIssue ? { ...proj.boundIssue } : null;
    // Preserve the instanceBaseUrl recorded when the issue was bound so volatile baseUrl switches
    // never corrupt an already-bound issue's `(instanceBaseUrl, projectId, issueId)` locator.
    const effectiveBaseUrl = bound
      ? String(proj.instanceBaseUrl || this.guardrails?.client?.baseUrl || '')
      : String(this.guardrails?.client?.baseUrl || proj.instanceBaseUrl || '');
    const boundProjectId =
      bound && typeof bound.projectId !== 'boolean' && Number.isInteger(Number(bound.projectId)) && Number(bound.projectId) > 0
        ? Number(bound.projectId)
        : null;
    const boundIssueId =
      bound && typeof bound.id !== 'boolean' && Number.isInteger(Number(bound.id)) && Number(bound.id) > 0
        ? Number(bound.id)
        : null;
    const boundUpdatedOn =
      bound && typeof bound.updatedOnUtc === 'string' && bound.updatedOnUtc
        ? bound.updatedOnUtc
        : proj.updatedOn || null;
    return {
      schemaVersion: REDMINE_SESSION_SCHEMA_VERSION,
      contractStability: REDMINE_SESSION_CONTRACT_STABILITY,
      rev: proj.rev,
      hasWorkspace: proj.hasWorkspace,
      instanceBaseUrl: effectiveBaseUrl,
      projectId: boundProjectId,
      issueId: boundIssueId,
      updatedOn: boundUpdatedOn,
      boundIssue: bound,
      linkedTaskGroup: proj.linkedTaskGroup.map((x) => ({ ...x })),
      timer: {
        ...proj.timer,
        serverNowMs: this.nowFn(),
      },
    };
  }

  _syncHostHandle(sessionId, snapshot) {
    if (!this._projectionHandle) return;
    try {
      if (typeof this._projectionHandle.set === 'function') {
        this._projectionHandle.set(sessionId, snapshot);
      } else if (typeof this._projectionHandle.update === 'function') {
        this._projectionHandle.update(sessionId, () => snapshot);
      }
    } catch {
      // best-effort sync
    }
  }

  /**
   * Non-mutating, non-throwing local snapshot read for synchronous prompt/context assembly.
   */
  peekProjection(sessionId) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const rec = this._sessions.get(sid);
    if (!rec) return null;
    return this._snapshotProjection(rec.projection);
  }

  getProjection(sessionId) {
    const rec = this.resolveSessionRecord(sessionId);
    if (!rec) {
      throw new DomainValidationError(`会话不存在: ${sessionId}`, {
        statusCode: 404,
        code: 'SESSION_NOT_FOUND',
      });
    }
    return this._snapshotProjection(rec.projection);
  }

  _pauseTimerCopy(timerCopy, nowMs) {
    if (!timerCopy.running) return;
    if (typeof timerCopy.lastResumedAtMs === 'number') {
      const deltaSec = Math.max(0, Math.round((nowMs - timerCopy.lastResumedAtMs) / 1000));
      timerCopy.accumulatedSec += deltaSec;
    }
    timerCopy.running = false;
    timerCopy.lastResumedAtMs = null;
    timerCopy.serverNowMs = nowMs;
  }

  _throwStaleRev(proj, message = '会话状态版本已过期，请同步最新投影后重试') {
    throw new DomainValidationError(message, {
      statusCode: 409,
      code: 'STALE_PROJECTION_REV',
      payload: {
        code: 'STALE_PROJECTION_REV',
        projection: this._snapshotProjection(proj),
      },
    });
  }

  /**
   * Atomically mutates session binding and/or timer state under `expectedRev` optimistic concurrency (`INV-6`):
   * - Stages all mutations on shadow copies (`nextTimer`, `nextBoundIssue`, `nextLinkedTaskGroup`) BEFORE any `await`,
   *   so upstream `404`/`502` or validation errors NEVER leave `proj` partially mutated without a `rev` bump.
   * - Re-verifies `proj.rev === expRev` immediately AFTER `await getIssueDetail(...)` to prevent concurrent TOCTOU lost updates.
   * - Auto-pauses active timer on `boundIssueId` switch and triple-guards `timerAction: 'reset'`.
   */
  async updateBinding(sessionId, { expectedRev, boundIssueId, stagedIssueId, includeSubtree = true, timerAction } = {}) {
    const rec = this.resolveSessionRecord(sessionId);
    if (!rec) {
      throw new DomainValidationError(`会话不存在: ${sessionId}`, {
        statusCode: 404,
        code: 'SESSION_NOT_FOUND',
      });
    }

    const proj = rec.projection;
    const expRev = typeof expectedRev === 'number' ? expectedRev : Number(expectedRev);
    if (typeof expectedRev === 'boolean' || !Number.isInteger(expRev) || expRev !== proj.rev) {
      this._throwStaleRev(proj);
    }

    if (boundIssueId === undefined && timerAction === undefined) {
      throw new DomainValidationError('更新会话绑定必须指定 boundIssueId 或 timerAction', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    if (timerAction !== undefined && timerAction !== 'start' && timerAction !== 'pause' && timerAction !== 'reset') {
      throw new DomainValidationError(`非法计时器动作: ${String(timerAction)}`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    const nowMs = this.nowFn();
    const nextTimer = { ...proj.timer };
    let nextBoundIssue = proj.boundIssue ? { ...proj.boundIssue } : null;
    let nextLinkedTaskGroup = proj.linkedTaskGroup.map((x) => ({ ...x }));
    let fetchedBaseUrl = null;

    // 1. Validate `reset` guard on shadow state BEFORE any network await
    if (timerAction === 'reset') {
      const expectedStagedId = typeof stagedIssueId === 'boolean' ? NaN : Number(stagedIssueId);
      if (
        nextTimer.running ||
        !nextBoundIssue ||
        !Number.isInteger(expectedStagedId) ||
        nextBoundIssue.id !== expectedStagedId
      ) {
        this._throwStaleRev(proj, '计时器运行中或关联单据已变更，拒绝清零计时时长');
      }
      nextTimer.accumulatedSec = 0;
      nextTimer.lastResumedAtMs = null;
      nextTimer.serverNowMs = nowMs;
    }

    // 2. Validate & stage `boundIssueId` transition
    if (boundIssueId !== undefined) {
      const currentId = nextBoundIssue ? nextBoundIssue.id : null;
      const nextId =
        boundIssueId === null
          ? null
          : typeof boundIssueId === 'boolean'
            ? NaN
            : Number(boundIssueId);

      if (nextId !== null && (!Number.isInteger(nextId) || nextId <= 0)) {
        throw new DomainValidationError(`非法绑定单据号: ${String(boundIssueId)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }

      // Fail fast BEFORE awaiting or mutating if caller attempts `boundIssueId: null` + `timerAction: 'start'`
      if (nextId === null && timerAction === 'start') {
        throw new DomainValidationError('未绑定任务单据前无法启动会话计时器', {
          statusCode: 400,
          code: 'NO_BOUND_ISSUE',
        });
      }

      if (nextId === null) {
        if (currentId !== null && nextTimer.running) {
          this._pauseTimerCopy(nextTimer, nowMs);
        }
        nextBoundIssue = null;
        nextLinkedTaskGroup = [];
      } else {
        fetchedBaseUrl = String(this.guardrails?.client?.baseUrl || '');
        const { issue, subtree } = await this.guardrails.getIssueDetail(nextId, {
          includeSubtree: Boolean(includeSubtree),
          workspaceRoot: rec.workspaceRoot,
        });

        // Re-check `proj.rev === expRev` AFTER async network call to prevent TOCTOU lost updates!
        if (proj.rev !== expRev) {
          this._throwStaleRev(proj);
        }

        const settledNowMs = this.nowFn();
        if (nextId !== currentId && nextTimer.running) {
          this._pauseTimerCopy(nextTimer, settledNowMs);
        }

        let parentSummary;
        const linkedTaskGroup = [];

        if (subtree) {
          const flatten = (node) => {
            let role = 'sibling';
            if (node.issue.id === issue.id) role = 'self';
            else if (node.depth === 0) role = 'root';
            else if (node.issue.parentId === issue.id) role = 'child';

            if (issue.parentId && node.issue.id === issue.parentId) {
              parentSummary = {
                id: node.issue.id,
                subject: node.issue.subject,
                branch: node.issue.customFields?.branch || '',
              };
            }

            linkedTaskGroup.push({
              id: node.issue.id,
              trackerName: node.issue.tracker.name,
              subject: node.issue.subject,
              statusName: node.issue.status.name,
              statusLabelZh: node.issue.status.displayLabelZh,
              branch: node.issue.customFields?.branch || '',
              relationRole: role,
            });
            for (const ch of node.children) flatten(ch);
          };
          flatten(subtree);
        } else {
          linkedTaskGroup.push({
            id: issue.id,
            trackerName: issue.tracker.name,
            subject: issue.subject,
            statusName: issue.status.name,
            statusLabelZh: issue.status.displayLabelZh,
            branch: issue.customFields?.branch || '',
            relationRole: 'self',
          });
        }

        for (const rel of issue.relations) {
          if (rel.type === 'blocked_by' && !linkedTaskGroup.some((g) => g.id === rel.targetId)) {
            linkedTaskGroup.push({
              id: rel.targetId,
              trackerName: 'Task',
              subject: rel.targetSubject || `单据 #${rel.targetId}`,
              statusName: rel.targetStatusName || '',
              statusLabelZh: rel.targetStatusName || '未知',
              branch: '',
              relationRole: 'blocker',
            });
          }
        }

        const assigneesList = Array.isArray(issue.assignees) ? issue.assignees : [];
        const assigneesSummary = assigneesList
          .map((a) => String(a?.name || '').trim())
          .filter(Boolean)
          .slice(0, 4)
          .join(', ');

        nextBoundIssue = {
          id: issue.id,
          projectId: Number(issue.projectId || 0) || null,
          ...(issue.projectName ? { projectName: issue.projectName } : {}),
          timeTracking: issue.projectCapabilities ? Boolean(issue.projectCapabilities.timeTracking) : true,
          trackerName: issue.tracker.name,
          subject: issue.subject,
          statusId: issue.status.id,
          statusName: issue.status.name,
          statusLabelZh: issue.status.displayLabelZh,
          ...(assigneesSummary ? { assigneesSummary } : {}),
          branch: issue.customFields?.branch || '',
          readiness: issue.triageNote.readiness,
          updatedOnUtc: issue.updatedOnUtc || '',
          ...(parentSummary ? { parentSummary } : {}),
        };
        nextLinkedTaskGroup = linkedTaskGroup;
      }
    }

    const commitNowMs = this.nowFn();
    if (timerAction === 'start') {
      if (!nextBoundIssue) {
        throw new DomainValidationError('未绑定任务单据前无法启动会话计时器', {
          statusCode: 400,
          code: 'NO_BOUND_ISSUE',
        });
      }
      if (!nextTimer.running) {
        nextTimer.running = true;
        nextTimer.lastResumedAtMs = commitNowMs;
      }
      nextTimer.serverNowMs = commitNowMs;
    } else if (timerAction === 'pause') {
      this._pauseTimerCopy(nextTimer, commitNowMs);
    }

    // 3. Atomic synchronous commit + monotonic `rev` increment
    if (fetchedBaseUrl !== null) {
      proj.instanceBaseUrl = fetchedBaseUrl;
    } else if (!nextBoundIssue) {
      proj.instanceBaseUrl = String(this.guardrails?.client?.baseUrl || proj.instanceBaseUrl || '');
    }
    proj.boundIssue = nextBoundIssue;
    proj.projectId = nextBoundIssue?.projectId ?? null;
    proj.issueId = nextBoundIssue?.id ?? null;
    proj.updatedOn = nextBoundIssue?.updatedOnUtc || null;
    proj.linkedTaskGroup = nextLinkedTaskGroup;
    proj.timer = nextTimer;
    proj.rev += 1;

    const snapshot = this._snapshotProjection(proj);
    this._syncHostHandle(String(sessionId), snapshot);
    return snapshot;
  }

  dispose() {
    this._sessions.clear();
    this._projectionHandle = null;
  }
}
