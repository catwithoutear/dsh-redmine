import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PluginUpdateError } from './adapters/plugin-updater.js';
import { RedmineHttpError } from './adapters/redmine-client.js';
import { formatDateInTimezone, scrubSecretFromText } from './constants.js';
import { DomainValidationError } from './domain/transition-validator.js';
import { SecurityRejectionError } from './security.js';

const JSON_BODY_LIMIT_BYTES = 1024 * 1024; // 1MB
const UPLOAD_BODY_LIMIT_BYTES = 20 * 1024 * 1024; // 20MB

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT_DIR = path.resolve(__dirname, '../web');

const STATIC_MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
});

async function readStreamBuffer(req, maxBytes) {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      throw new DomainValidationError(`请求体超出 ${maxBytes} 字节上限`, {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }
    return req.rawBody;
  }
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      if (req.body.length > maxBytes) {
        throw new DomainValidationError(`请求体超出 ${maxBytes} 字节上限`, {
          statusCode: 413,
          code: 'PAYLOAD_TOO_LARGE',
        });
      }
      return req.body;
    }
    if (typeof req.body === 'string') {
      const buf = Buffer.from(req.body, 'utf8');
      if (buf.length > maxBytes) {
        throw new DomainValidationError(`请求体超出 ${maxBytes} 字节上限`, {
          statusCode: 413,
          code: 'PAYLOAD_TOO_LARGE',
        });
      }
      return buf;
    }
    if (typeof req.body === 'object') {
      const buf = Buffer.from(JSON.stringify(req.body), 'utf8');
      if (buf.length > maxBytes) {
        throw new DomainValidationError(`请求体超出 ${maxBytes} 字节上限`, {
          statusCode: 413,
          code: 'PAYLOAD_TOO_LARGE',
        });
      }
      return buf;
    }
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new DomainValidationError(`请求体超出 ${maxBytes} 字节上限`, {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, maxBytes = JSON_BODY_LIMIT_BYTES) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    const sizeCheck = Buffer.byteLength(JSON.stringify(req.body), 'utf8');
    if (sizeCheck > maxBytes) {
      throw new DomainValidationError('JSON 请求体超过 1MB 上限', {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }
    return req.body;
  }
  const buf = await readStreamBuffer(req, maxBytes);
  const rawText = buf.toString('utf8').trim();
  if (!rawText) return {};
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON root must be an object');
    }
    return parsed;
  } catch {
    throw new DomainValidationError('JSON 请求体格式非法', {
      statusCode: 400,
      code: 'INVALID_JSON',
    });
  }
}

function safeDecodePathParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new DomainValidationError('路径参数编码非法', {
      statusCode: 400,
      code: 'INVALID_PARAMS',
    });
  }
}

export function sendJson(res, statusCode, payload, secretsToScrub = []) {
  const safeBody = scrubSecretFromText(JSON.stringify(payload), secretsToScrub);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(safeBody);
}

/**
 * Creates the unified HTTP route controller for all 13 `/api/redmine/*` endpoints
 * plus static `/redmine-workbench/*` frontend module delivery.
 */
export function createRedmineHttpHandler({
  config,
  guardrails,
  projections,
  securityGuard,
  credentialActions = null,
  updaterActions = null,
  profileActions = null,
  forgeBridge = null,
  branchRecommender = null,
  closeoutService = null,
  periodReconciler = null,
  resolveSessionObject = null,
  getSecretsToScrub = null,
  webRootDir = WEB_ROOT_DIR,
}) {
  const baseSecrets = [config.apiKey];
  const collectSecrets = (extra = []) => {
    const dynamic = typeof getSecretsToScrub === 'function' ? getSecretsToScrub() : [];
    return [...baseSecrets, ...(Array.isArray(dynamic) ? dynamic : []), ...extra].filter(
      (s) => typeof s === 'string' && s.length > 0
    );
  };

  const handleApiRequest = async (req, res, parsedUrl, reqSecrets) => {
    await securityGuard.assertAuthorized(req);

    const method = String(req.method || 'GET').toUpperCase();
    const pathname = parsedUrl.pathname;
    const sp = parsedUrl.searchParams;
    const secrets = collectSecrets(reqSecrets);

    const resolveProjectParam = (explicitRaw, sessionIdRaw) => {
      if (explicitRaw !== undefined && explicitRaw !== null && explicitRaw !== '') {
        if (typeof explicitRaw === 'boolean') {
          throw new DomainValidationError(`非法的项目标识参数: ${String(explicitRaw)}`, {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
        if (typeof explicitRaw === 'number') return explicitRaw;
        const trimmed = typeof explicitRaw === 'string' ? explicitRaw.trim() : '';
        if (trimmed) return trimmed;
        if (typeof explicitRaw !== 'string') {
          throw new DomainValidationError('非法的项目标识参数', {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
      }
      const sid = typeof sessionIdRaw === 'string' ? sessionIdRaw.trim() : '';
      if (sid && projections) {
        const rec = projections.resolveSessionRecord(sid);
        const boundPid = Number(rec?.projection?.boundIssue?.projectId || rec?.projection?.projectId || 0);
        if (Number.isInteger(boundPid) && boundPid > 0) return boundPid;
      }
      return undefined;
    };

    // 1. GET /api/redmine/bootstrap
    if (method === 'GET' && pathname === '/api/redmine/bootstrap') {
      const project = resolveProjectParam(sp.get('project'), sp.get('sessionId'));
      const dto = await guardrails.getBootstrap({
        project,
        activeDay: sp.get('activeDay') || undefined,
        includeClosedVersions: sp.get('includeClosedVersions') === '1',
      });
      sendJson(res, 200, dto, secrets);
      return true;
    }

    // 2. GET /api/redmine/issues
    if (method === 'GET' && pathname === '/api/redmine/issues') {
      const project = resolveProjectParam(sp.get('project'), sp.get('sessionId'));
      const versionId = sp.get('versionId') || sp.get('version') || 'all';
      const scope = sp.get('scope') || 'sole';
      const q = sp.get('q') || '';
      const includeHierarchy = sp.get('includeHierarchy') === '1';
      const includeClosedParam = sp.get('includeClosed');
      const includeClosed =
        includeClosedParam === null ? true : includeClosedParam !== '0' && includeClosedParam !== 'false';
      const rawStatusIds = sp.get('statusIds');
      let statusIds = [];
      if (rawStatusIds !== null && rawStatusIds.trim() !== '') {
        const tokens = rawStatusIds.split(',').map((t) => t.trim());
        for (const tok of tokens) {
          if (!/^[1-9]\d*$/.test(tok)) {
            throw new DomainValidationError(`非法 statusIds 参数: ${rawStatusIds}`, {
              statusCode: 400,
              code: 'INVALID_PARAMS',
            });
          }
          statusIds.push(Number(tok));
        }
      }
      const statusColumn = (sp.get('statusColumn') || '').trim();
      const dto = await guardrails.listIssues({
        project,
        versionId,
        scope,
        q,
        includeHierarchy,
        includeClosed,
        statusIds,
        statusColumn,
      });
      sendJson(res, 200, dto, secrets);
      return true;
    }

    // 3 & 4. GET / PUT /api/redmine/issues/:id
    const issueExactMatch = /^\/api\/redmine\/issues\/(\d+)$/.exec(pathname);
    if (issueExactMatch) {
      const issueId = Number(issueExactMatch[1]);
      if (method === 'GET') {
        const sessionId = sp.get('sessionId') || undefined;
        const workspaceRoot = sessionId ? projections.getWorkspaceRootForSession(sessionId) : null;
        const result = await guardrails.getIssueDetail(issueId, {
          wikiPage: sp.get('wikiPage') || undefined,
          includeWiki: true,
          includeSubtree: sp.get('includeSubtree') === '1',
          workspaceRoot,
        });
        sendJson(res, 200, result, secrets);
        return true;
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const workspaceRoot = body.sessionId
          ? projections.getWorkspaceRootForSession(String(body.sessionId))
          : null;
        const updated = await guardrails.updateIssue(issueId, body, { workspaceRoot });
        sendJson(res, 200, { issue: updated }, secrets);
        return true;
      }
    }

    // 5. POST /api/redmine/issues/:id/test-subissue
    const testSubMatch = /^\/api\/redmine\/issues\/(\d+)\/test-subissue$/.exec(pathname);
    if (method === 'POST' && testSubMatch) {
      const parentId = Number(testSubMatch[1]);
      const body = await readJsonBody(req);
      const workspaceRoot = body.sessionId
        ? projections.getWorkspaceRootForSession(String(body.sessionId))
        : null;
      const createdIssue = await guardrails.createTestSubissue(parentId, body, { workspaceRoot });
      sendJson(res, 201, { createdIssue }, secrets);
      return true;
    }

    // 6 & 7. GET / PUT /api/redmine/issues/:id/triage-note
    const triageMatch = /^\/api\/redmine\/issues\/(\d+)\/triage-note$/.exec(pathname);
    if (triageMatch) {
      const issueId = Number(triageMatch[1]);
      if (method === 'GET') {
        const sessionId = sp.get('sessionId') || undefined;
        const workspaceRoot = sessionId ? projections.getWorkspaceRootForSession(sessionId) : null;
        const triageNote = await guardrails.getTriageNote(issueId, { workspaceRoot });
        sendJson(res, 200, { triageNote }, secrets);
        return true;
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const workspaceRoot = body.sessionId
          ? projections.getWorkspaceRootForSession(String(body.sessionId))
          : null;
        const triageNote = await guardrails.saveTriageNote(issueId, body, { workspaceRoot });
        sendJson(res, 200, { triageNote }, secrets);
        return true;
      }
    }

    // 8. POST /api/redmine/uploads
    if (method === 'POST' && pathname === '/api/redmine/uploads') {
      guardrails.assertProfileWriteAllowed();
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (!contentType.startsWith('application/octet-stream')) {
        throw new DomainValidationError('上传附件必须使用 Content-Type: application/octet-stream', {
          statusCode: 415,
          code: 'UNSUPPORTED_MEDIA_TYPE',
        });
      }
      const filename = sp.get('filename') || 'attachment.bin';
      const binaryBuf = await readStreamBuffer(req, UPLOAD_BODY_LIMIT_BYTES);
      const uploaded = await guardrails.client.uploadBinary(filename, binaryBuf, {
        maxBytes: UPLOAD_BODY_LIMIT_BYTES,
      });
      sendJson(res, 201, uploaded, secrets);
      return true;
    }

    // 9. GET /api/redmine/attachments/:id
    const attMatch = /^\/api\/redmine\/attachments\/(\d+)$/.exec(pathname);
    if (method === 'GET' && attMatch) {
      const attId = Number(attMatch[1]);
      const downloaded = await guardrails.client.downloadAttachment(attId);
      res.writeHead(downloaded.statusCode, downloaded.headers);
      res.end(downloaded.buffer);
      return true;
    }

    // 10. POST /api/redmine/preview
    if (method === 'POST' && pathname === '/api/redmine/preview') {
      const body = await readJsonBody(req, JSON_BODY_LIMIT_BYTES);
      const preview = await guardrails.previewMarkdown(body);
      sendJson(res, 200, preview, secrets);
      return true;
    }

    // 11. GET /api/redmine/timesheet
    if (method === 'GET' && pathname === '/api/redmine/timesheet') {
      const project = resolveProjectParam(sp.get('project'), sp.get('sessionId'));
      const todayYmd = formatDateInTimezone(guardrails.nowFn(), config.timezone);
      const rawFrom = (sp.get('from') || '').trim();
      const rawTo = (sp.get('to') || '').trim();
      const from = rawFrom || rawTo || todayYmd;
      const to = rawTo || rawFrom || todayYmd;
      const rangeDto = await guardrails.getTimesheet(from, to, { project });
      sendJson(res, 200, rangeDto, secrets);
      return true;
    }

    // 12. POST /api/redmine/timesheet/commit
    if (method === 'POST' && pathname === '/api/redmine/timesheet/commit') {
      const body = await readJsonBody(req);
      const project = resolveProjectParam(body?.project, body?.sessionId);
      const result = await guardrails.commitTimesheet({
        ...body,
        ...(project !== undefined ? { project } : {}),
      });
      sendJson(res, 200, result, secrets);
      return true;
    }

    // 13. GET / PUT /api/redmine/sessions/:sid/binding
    const bindingMatch = /^\/api\/redmine\/sessions\/([^/]+)\/binding$/.exec(pathname);
    if (bindingMatch) {
      const sid = safeDecodePathParam(bindingMatch[1]);
      if (method === 'GET') {
        projections.resolveSessionRecord(sid) || projections.ensureSession(sid);
        const projection = projections.getProjection(sid);
        sendJson(res, 200, { projection }, secrets);
        return true;
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const projection = await projections.updateBinding(sid, body);
        sendJson(res, 200, { projection }, secrets);
        return true;
      }
    }

    // 14. GET /api/redmine/activity-digest
    if (method === 'GET' && pathname === '/api/redmine/activity-digest') {
      const project = resolveProjectParam(sp.get('project'), sp.get('sessionId'));
      const since = sp.get('since') || '';
      const digest = await guardrails.getActivityDigest({ project, since });
      sendJson(res, 200, digest, secrets);
      return true;
    }

    // 15. GET / PUT / DELETE /api/redmine/credentials
    if (pathname === '/api/redmine/credentials' && credentialActions) {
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
    }

    // 16. GET / POST /api/redmine/update
    if (pathname === '/api/redmine/update' && updaterActions) {
      if (method === 'GET') {
        const result = await updaterActions.checkUpdate();
        sendJson(res, 200, result, secrets);
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const result = await updaterActions.applyUpdate(body || {});
        sendJson(res, 200, result, secrets);
        return true;
      }
    }

    // 17. GET /api/redmine/issues/:id/linked-mrs
    const linkedMrsMatch = /^\/api\/redmine\/issues\/(\d+)\/linked-mrs$/.exec(pathname);
    if (method === 'GET' && linkedMrsMatch) {
      const issueId = Number(linkedMrsMatch[1]);
      const sessionId = sp.get('sessionId') || undefined;
      const workspaceRoot = sessionId ? projections.getWorkspaceRootForSession(sessionId) : null;
      const sessionObj = sessionId && typeof resolveSessionObject === 'function' ? resolveSessionObject(sessionId) : null;
      const { issue } = await guardrails.getIssueDetail(issueId, {
        includeWiki: false,
        includeSubtree: false,
        workspaceRoot,
      });
      if (!forgeBridge) {
        sendJson(
          res,
          200,
          {
            issueId,
            branch: String(issue?.customFields?.branch || ''),
            forgeState: 'disabled',
            forgeHint: '官方「变更请求与工作树」桥接未启用。',
            items: [],
          },
          secrets
        );
        return true;
      }
      const linked = await forgeBridge.resolveLinkedMergeRequests({
        issueDetail: issue,
        session: sessionObj,
        workspaceRoot,
      });
      sendJson(res, 200, linked, secrets);
      return true;
    }

    // 18. POST /api/redmine/sessions/:sid/track-mr
    const trackMrMatch = /^\/api\/redmine\/sessions\/([^/]+)\/track-mr$/.exec(pathname);
    if (method === 'POST' && trackMrMatch) {
      if (!forgeBridge) {
        throw new DomainValidationError('当前 DSH 环境未启用官方「变更请求与工作树」服务', {
          statusCode: 503,
          code: 'FORGE_UNAVAILABLE',
        });
      }
      const sid = safeDecodePathParam(trackMrMatch[1]);
      const body = await readJsonBody(req);
      const sessionObj = typeof resolveSessionObject === 'function' ? resolveSessionObject(sid) : null;
      const tracked = await forgeBridge.trackMergeRequestInSession({
        session: sessionObj,
        url: body?.url,
      });
      sendJson(res, 200, tracked, secrets);
      return true;
    }

    // 19. GET /api/redmine/projects (for zero-config first-run project picker)
    if (method === 'GET' && pathname === '/api/redmine/projects') {
      const projects = await guardrails.listProjects({ forceRefresh: sp.get('refresh') === '1' });
      sendJson(res, 200, { projects }, secrets);
      return true;
    }

    // 20. GET /api/redmine/profile
    if (method === 'GET' && pathname === '/api/redmine/profile') {
      const status = guardrails.getProfileStatus();
      sendJson(res, 200, status, secrets);
      return true;
    }

    // 21. POST /api/redmine/profile/reload (reloads DSH_REDMINE_PROFILE_PATH from disk)
    if (method === 'POST' && pathname === '/api/redmine/profile/reload') {
      if (profileActions && typeof profileActions.reloadEnvProfile === 'function') {
        const reloaded = await profileActions.reloadEnvProfile();
        sendJson(res, 200, reloaded, secrets);
        return true;
      }
      sendJson(res, 200, { reloaded: false, ...guardrails.getProfileStatus() }, secrets);
      return true;
    }

    // 22. POST /api/redmine/profile/acknowledge-drift (in-memory session acknowledgement only)
    if (method === 'POST' && pathname === '/api/redmine/profile/acknowledge-drift') {
      const body = await readJsonBody(req);
      const resPayload = guardrails.acknowledgeProfileDrift(body?.driftFingerprint || '');
      sendJson(res, 200, resPayload, secrets);
      return true;
    }

    // 23. GET /api/redmine/sessions/:sid/branch-recommend (v0.2.6 per-session Git branch auto-recommend)
    const branchRecMatch = /^\/api\/redmine\/sessions\/([^/]+)\/branch-recommend$/.exec(pathname);
    if (method === 'GET' && branchRecMatch) {
      const sid = safeDecodePathParam(branchRecMatch[1]);
      const workspaceRoot = projections.getWorkspaceRootForSession(sid);
      const project = resolveProjectParam(sp.get('project'), sid);
      if (!branchRecommender) {
        sendJson(
          res,
          200,
          {
            branch: '',
            workspaceRootPresent: Boolean(workspaceRoot),
            skippedReason: 'recommender_unavailable',
            scanBounded: false,
            scanLimit: 100,
            scannedCount: 0,
            scanTruncated: false,
            recommendations: [],
          },
          secrets
        );
        return true;
      }
      const rec = await branchRecommender.recommendForWorkspace({ workspaceRoot, project });
      sendJson(res, 200, rec, secrets);
      return true;
    }

    // 24. POST /api/redmine/issues/:id/closeout/draft (v0.2.6 closeout proposal draft)
    const closeoutDraftMatch = /^\/api\/redmine\/issues\/(\d+)\/closeout\/draft$/.exec(pathname);
    if (method === 'POST' && closeoutDraftMatch && closeoutService) {
      const issueId = Number(closeoutDraftMatch[1]);
      const body = await readJsonBody(req);
      const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      const workspaceRoot = sid ? projections.getWorkspaceRootForSession(sid) : null;
      const sessionObj = sid && typeof resolveSessionObject === 'function' ? resolveSessionObject(sid) : null;
      const draft = await closeoutService.draftProposal({ issueId, workspaceRoot, sessionObj });
      sendJson(res, 200, draft, secrets);
      return true;
    }

    // 25. POST /api/redmine/issues/:id/closeout/execute (v0.2.6 confirmed 2-step execution & idempotent resume)
    const closeoutExecMatch = /^\/api\/redmine\/issues\/(\d+)\/closeout\/execute$/.exec(pathname);
    if (method === 'POST' && closeoutExecMatch && closeoutService) {
      const issueId = Number(closeoutExecMatch[1]);
      const body = await readJsonBody(req);
      const sid = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
      const workspaceRoot = sid ? projections.getWorkspaceRootForSession(sid) : null;
      const result = await closeoutService.executeOrResume({
        issueId,
        operationId: body?.operationId,
        confirmed: body?.confirmed === true,
        timeEntry:
          body && Object.prototype.hasOwnProperty.call(body, 'timeEntry') ? body.timeEntry : undefined,
        issueUpdate:
          body && Object.prototype.hasOwnProperty.call(body, 'issueUpdate') ? body.issueUpdate : undefined,
        expectedUpdatedOnUtc: body?.expectedUpdatedOnUtc || '',
        workspaceRoot,
      });
      sendJson(res, 200, result, secrets);
      return true;
    }

    // 26. POST /api/redmine/closeout/:operationId/abandon (v0.2.6 abandon + double-confirmed compensation delete)
    const closeoutAbandonMatch = /^\/api\/redmine\/closeout\/([^/]+)\/abandon$/.exec(pathname);
    if (method === 'POST' && closeoutAbandonMatch && closeoutService) {
      const operationId = safeDecodePathParam(closeoutAbandonMatch[1]);
      const body = await readJsonBody(req);
      let issueId = null;
      if (body?.issueId !== undefined && body?.issueId !== null && String(body.issueId).trim() !== '') {
        if (!/^[1-9]\d*$/.test(String(body.issueId).trim())) {
          throw new DomainValidationError(`非法的单据号参数 issueId: ${String(body.issueId)}`, {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
        issueId = Number(String(body.issueId).trim());
      }
      const result = await closeoutService.abandonOperation({
        operationId,
        issueId,
        compensateDeleteTimeEntry: body?.compensateDeleteTimeEntry === true,
        confirmCompensationDelete: body?.confirmCompensationDelete === true,
      });
      sendJson(res, 200, result, secrets);
      return true;
    }

    // 27. GET / DELETE /api/redmine/closeout/ledger (v0.2.6 durable closeout ledger inspection & manual cleanup)
    if (pathname === '/api/redmine/closeout/ledger' && closeoutService) {
      if (method === 'GET') {
        const rawIssueId = sp.get('issueId');
        let issueId = null;
        if (rawIssueId !== null && String(rawIssueId).trim() !== '') {
          const trimmed = String(rawIssueId).trim();
          if (!/^[1-9]\d*$/.test(trimmed)) {
            throw new DomainValidationError(`非法的查询参数 issueId: ${trimmed}`, {
              statusCode: 400,
              code: 'INVALID_PARAMS',
            });
          }
          issueId = Number(trimmed);
        }
        const includeTerminal = sp.get('includeTerminal') !== '0';
        const records = await closeoutService.ledger.listRecords({
          instanceBaseUrl: guardrails.client.baseUrl,
          issueId,
          includeTerminal,
        });
        sendJson(res, 200, { records }, secrets);
        return true;
      }
      if (method === 'DELETE') {
        const operationId = sp.get('operationId') || '';
        const mode = sp.get('mode') || 'finished';
        const result = await closeoutService.ledger.cleanup({
          instanceBaseUrl: guardrails.client.baseUrl,
          operationId,
          mode,
        });
        sendJson(res, 200, result, secrets);
        return true;
      }
    }

    // 28. GET /api/redmine/timesheet/reconcile (v0.2.7 read-only personal period timesheet reconciliation)
    if (method === 'GET' && pathname === '/api/redmine/timesheet/reconcile' && periodReconciler) {
      const rawProject = sp.get('project');
      const project = rawProject !== null && rawProject.trim() !== '' ? rawProject.trim() : null;
      const rawWeekStart = sp.get('weekStartDay');
      let weekStartDay;
      if (rawWeekStart !== null && rawWeekStart.trim() !== '') {
        if (!/^[0-6]$/.test(rawWeekStart.trim())) {
          throw new DomainValidationError(`非法的周起始日 weekStartDay: ${rawWeekStart}（必须为 0..6）`, {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
        weekStartDay = Number(rawWeekStart.trim());
      }
      const rawBaseline = sp.get('dailyBaselineHours');
      const dailyBaselineHours = rawBaseline !== null && rawBaseline.trim() !== '' ? rawBaseline.trim() : undefined;
      const result = await periodReconciler.reconcilePeriod({
        preset: sp.get('preset') || 'this_week',
        from: sp.get('from') || '',
        to: sp.get('to') || '',
        weekStartDay,
        dailyBaselineHours,
        project,
      });
      sendJson(res, 200, result, secrets);
      return true;
    }

    // 29. GET /api/redmine/timesheet/report (v0.2.7 read-only Markdown / CSV / JSON weekly report draft export)
    if (method === 'GET' && pathname === '/api/redmine/timesheet/report' && periodReconciler) {
      const rawProject = sp.get('project');
      const project = rawProject !== null && rawProject.trim() !== '' ? rawProject.trim() : null;
      const rawWeekStart = sp.get('weekStartDay');
      let weekStartDay;
      if (rawWeekStart !== null && rawWeekStart.trim() !== '') {
        if (!/^[0-6]$/.test(rawWeekStart.trim())) {
          throw new DomainValidationError(`非法的周起始日 weekStartDay: ${rawWeekStart}（必须为 0..6）`, {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
        weekStartDay = Number(rawWeekStart.trim());
      }
      const rawBaseline = sp.get('dailyBaselineHours');
      const dailyBaselineHours = rawBaseline !== null && rawBaseline.trim() !== '' ? rawBaseline.trim() : undefined;
      const draft = await periodReconciler.exportReportDraft({
        preset: sp.get('preset') || 'this_week',
        from: sp.get('from') || '',
        to: sp.get('to') || '',
        weekStartDay,
        dailyBaselineHours,
        project,
        format: sp.get('format') || 'markdown',
      });
      if (sp.get('download') === '1') {
        const safeContent = scrubSecretFromText(draft.content, secrets);
        const bodyBuf = Buffer.from(safeContent, 'utf8');
        const safeFilename = String(draft.filename || 'redmine-timesheet-report.txt').replace(/[^a-zA-Z0-9._-]/g, '_');
        res.writeHead(200, {
          'Content-Type': draft.mimeType,
          'Content-Length': String(bodyBuf.length),
          'Content-Disposition': `attachment; filename="${safeFilename}"`,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        });
        res.end(bodyBuf);
        return true;
      }
      sendJson(res, 200, draft, secrets);
      return true;
    }

    return false;
  };

  const handleStaticWebAsset = async (req, res, parsedUrl) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return false;
    const prefix = '/redmine-workbench';
    if (parsedUrl.pathname !== prefix && !parsedUrl.pathname.startsWith(`${prefix}/`)) {
      return false;
    }
    await securityGuard.assertAuthorized(req);

    // Redirect `/redmine-workbench` (no trailing slash) -> `/redmine-workbench/` so relative `./` assets resolve
    if (parsedUrl.pathname === prefix) {
      res.writeHead(302, {
        Location: `${prefix}/${parsedUrl.search}`,
        'Cache-Control': 'no-cache',
      });
      res.end();
      return true;
    }

    const relPath =
      parsedUrl.pathname === `${prefix}/`
        ? 'index.html'
        : parsedUrl.pathname.slice(prefix.length + 1);

    const candidate = path.resolve(webRootDir, relPath);
    if (candidate !== webRootDir && !candidate.startsWith(`${webRootDir}${path.sep}`)) {
      sendJson(res, 403, { code: 'FORBIDDEN_PATH', message: '拒绝越界静态资源访问' }, collectSecrets());
      return true;
    }

    try {
      const lst = await fs.lstat(candidate);
      if (!lst.isFile() || lst.isSymbolicLink()) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: '静态资源不存在' }, collectSecrets());
        return true;
      }
      const ext = path.extname(candidate).toLowerCase();
      const mime = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
      const content = await fs.readFile(candidate);
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': String(content.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-cache',
      });
      res.end(method === 'HEAD' ? undefined : content);
      return true;
    } catch {
      sendJson(res, 404, { code: 'NOT_FOUND', message: '静态资源不存在' }, collectSecrets());
      return true;
    }
  };

  return async function handleHttpRequest(req, res) {
    const reqSecrets = [];
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${req.headers?.host || 'localhost'}`);
    } catch {
      sendJson(res, 400, { code: 'INVALID_URL', message: '非法请求路径' }, collectSecrets(reqSecrets));
      return true;
    }

    try {
      if (parsedUrl.pathname.startsWith('/api/redmine/')) {
        const matched = await handleApiRequest(req, res, parsedUrl, reqSecrets);
        if (!matched) {
          sendJson(res, 404, { code: 'ROUTE_NOT_FOUND', message: `未知接口: ${parsedUrl.pathname}` }, collectSecrets(reqSecrets));
        }
        return true;
      }
      if (parsedUrl.pathname.startsWith('/redmine-workbench')) {
        return await handleStaticWebAsset(req, res, parsedUrl);
      }
      return false;
    } catch (err) {
      const allSecrets = collectSecrets(reqSecrets);
      if (err instanceof SecurityRejectionError) {
        sendJson(res, err.statusCode, { code: err.code, message: err.message }, allSecrets);
        return true;
      }
      if (err instanceof DomainValidationError) {
        const payload =
          err.payload && Object.keys(err.payload).length > 0
            ? err.payload
            : { code: err.code, message: err.message };
        sendJson(res, err.statusCode, payload, allSecrets);
        return true;
      }
      if (err instanceof RedmineHttpError) {
        sendJson(res, err.statusCode, { code: err.code, message: err.message }, allSecrets);
        return true;
      }
      if (err instanceof PluginUpdateError) {
        sendJson(res, err.statusCode, { code: err.code, message: err.message }, allSecrets);
        return true;
      }
      const safeMessage = scrubSecretFromText(err?.message || '内部服务错误', allSecrets);
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: safeMessage }, allSecrets);
      return true;
    }
  };
}

/**
 * Declarative route table descriptor for DSH 0.3.x host router registration (`requestBody: 'buffered'` / `'raw'`).
 */
export const DSH_ROUTE_DESCRIPTORS = Object.freeze([
  { method: 'GET', path: '/api/redmine/bootstrap' },
  { method: 'GET', path: '/api/redmine/issues' },
  { method: 'GET', path: '/api/redmine/issues/:id' },
  { method: 'PUT', path: '/api/redmine/issues/:id', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'POST', path: '/api/redmine/issues/:id/test-subissue', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/issues/:id/triage-note' },
  { method: 'PUT', path: '/api/redmine/issues/:id/triage-note', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'POST', path: '/api/redmine/uploads', options: { requestBody: 'stream', maxBodyBytes: UPLOAD_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/attachments/:id' },
  { method: 'POST', path: '/api/redmine/preview', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/timesheet' },
  { method: 'POST', path: '/api/redmine/timesheet/commit', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/sessions/:sid/binding' },
  { method: 'PUT', path: '/api/redmine/sessions/:sid/binding', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/activity-digest' },
  { method: 'GET', path: '/api/redmine/credentials' },
  { method: 'PUT', path: '/api/redmine/credentials', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'DELETE', path: '/api/redmine/credentials' },
  { method: 'GET', path: '/api/redmine/update' },
  { method: 'POST', path: '/api/redmine/update', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/issues/:id/linked-mrs' },
  { method: 'POST', path: '/api/redmine/sessions/:sid/track-mr', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/projects' },
  { method: 'GET', path: '/api/redmine/profile' },
  { method: 'POST', path: '/api/redmine/profile/reload', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'POST', path: '/api/redmine/profile/acknowledge-drift', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/sessions/:sid/branch-recommend' },
  { method: 'POST', path: '/api/redmine/issues/:id/closeout/draft', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'POST', path: '/api/redmine/issues/:id/closeout/execute', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'POST', path: '/api/redmine/closeout/:operationId/abandon', options: { requestBody: 'buffered', maxBodyBytes: JSON_BODY_LIMIT_BYTES } },
  { method: 'GET', path: '/api/redmine/closeout/ledger' },
  { method: 'DELETE', path: '/api/redmine/closeout/ledger' },
  { method: 'GET', path: '/api/redmine/timesheet/reconcile' },
  { method: 'GET', path: '/api/redmine/timesheet/report' },
]);

export const DSH_WEBSERVER_PREFIXES = Object.freeze(['/api/redmine', '/redmine-workbench']);

export function registerRoutesWithHost(ctx, handler) {
  const disposers = [];

  // Primary DSH 0.3.x host carrier (`@deepseek-ai/dsh-host-webserver`)
  const webServer = ctx?.webServer;
  if (webServer && typeof webServer.register === 'function') {
    const wrappedHandler = async (req, res, peer) => {
      if (peer) req.dshAuthenticated = true;
      const handled = await handler(req, res);
      if (!handled && !res.writableEnded) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Not Found');
      }
    };
    for (const prefixPath of DSH_WEBSERVER_PREFIXES) {
      const dispose = webServer.register({
        kind: 'prefix',
        path: prefixPath,
        auth: 'required',
        handler: wrappedHandler,
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }
    return disposers;
  }

  // Fallback for standalone / legacy router harnesses
  const router = ctx?.router || ctx?.server?.router || ctx?.http;
  if (!router) return disposers;

  if (typeof router.register === 'function') {
    for (const desc of DSH_ROUTE_DESCRIPTORS) {
      const dispose = router.register(desc.method, desc.path, handler, desc.options || {});
      if (typeof dispose === 'function') disposers.push(dispose);
    }
  } else if (typeof router.use === 'function') {
    const dispose = router.use(handler);
    if (typeof dispose === 'function') disposers.push(dispose);
  }
  return disposers;
}
