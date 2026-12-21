import http from 'node:http';
import https from 'node:https';
import {
  CUSTOM_FIELD_CATALOG,
  DBACKUP2_TRACKERS,
  getActivityNameById,
  getStatusMetadataById,
  isIssueStatusResolvedOrClosed,
  scrubSecretFromText,
} from '../constants.js';

export class RedmineHttpError extends Error {
  constructor(message, { statusCode = 502, code = 'UPSTREAM_ERROR', upstreamErrors = [] } = {}) {
    super(message);
    this.name = 'RedmineHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.upstreamErrors = upstreamErrors;
  }
}

/**
 * Sanitizes an attachment filename for query parameters and RFC 5987 Content-Disposition headers.
 */
export function sanitizeAttachmentFilename(rawFilename) {
  const base = String(rawFilename || 'attachment.bin')
    .replace(/\\/g, '/')
    .split('/')
    .pop() || 'attachment.bin';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"\\]/g, '_')
    .trim();
  return cleaned || 'attachment.bin';
}

export function buildSafeContentDisposition(rawFilename) {
  const safeName = sanitizeAttachmentFilename(rawFilename);
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_').replace(/[";\\]/g, '_');
  const encodedUtf8 = encodeURIComponent(safeName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

export class ScutechRedmineClient {
  /**
   * @param {import('../types.js').RedminePluginConfig} config
   * @param {{ fetchImpl?: typeof fetch, nowFn?: () => number }} [deps]
   */
  constructor(config, deps = {}) {
    this.config = config;
    this.baseUrl = config.baseUrl;
    this.baseParsed = new URL(config.baseUrl);
    this.fetchImpl = deps.fetchImpl || globalThis.fetch;
    this.nowFn = deps.nowFn || (() => Date.now());

    this._cachedCurrentUser = null;
    this._cachedVersions = null;
    this._sprintPoolCache = new Map(); // cacheKey -> { expiresAt, value }
    this._knownUserNames = new Map(); // numericUserId -> displayName
  }

  invalidateCaches() {
    this._sprintPoolCache.clear();
    this._cachedVersions = null;
  }

  rememberUser(userObj) {
    if (userObj && typeof userObj.id === 'number' && typeof userObj.name === 'string' && userObj.name.trim()) {
      this._knownUserNames.set(userObj.id, userObj.name.trim());
    }
  }

  resolveUserName(userId) {
    const id = Number(userId);
    if (this._cachedCurrentUser && this._cachedCurrentUser.id === id) {
      return this._cachedCurrentUser.name;
    }
    return this._knownUserNames.get(id) || `协作成员 #${id}`;
  }

  /**
   * Strictly constructs a sub-URI-preserving URL under `/redmine/` and blocks path traversal.
   */
  buildUrl(relativePathAndQuery) {
    const rawRel = String(relativePathAndQuery || '');
    const pathPartOnly = rawRel.split('?')[0];
    if (/%2f|%5c|%2e%2e/i.test(pathPartOnly)) {
      throw new RedmineHttpError('Upstream Redmine path contains encoded traversal sequence', {
        statusCode: 400,
        code: 'SUB_URI_VIOLATION',
      });
    }
    const rel = rawRel.replace(/^\/+/, '');
    const target = new URL(rel, this.baseUrl);
    if (target.origin !== this.baseParsed.origin || !target.pathname.startsWith(this.baseParsed.pathname)) {
      throw new RedmineHttpError('Upstream Redmine path escaped configured sub-URI prefix', {
        statusCode: 400,
        code: 'SUB_URI_VIOLATION',
      });
    }
    return target;
  }

  /**
   * Low-level request executor supporting both standard `fetch` and `allowInsecureTls` fallback.
   */
  async _rawRequest(urlObj, { method = 'GET', headers = {}, body = undefined, timeoutMs = 15_000, maxResponseBytes = 25 * 1024 * 1024 } = {}) {
    const reqHeaders = {
      'X-Redmine-API-Key': this.config.apiKey,
      Accept: 'application/json',
      ...headers,
    };

    try {
      if (this.config.allowInsecureTls && !this._usesCustomFetch()) {
        return await this._nodeTransportRequest(urlObj, {
          method,
          headers: reqHeaders,
          body,
          timeoutMs,
          maxResponseBytes,
        });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error(`Upstream timeout after ${timeoutMs}ms`)), timeoutMs);
      try {
        const res = await this.fetchImpl(urlObj.toString(), {
          method,
          headers: reqHeaders,
          body,
          redirect: 'error',
          signal: controller.signal,
        });
        const chunks = [];
        let total = 0;
        if (res.body) {
          for await (const chunk of res.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxResponseBytes) {
              throw new RedmineHttpError(`Upstream response exceeded ${maxResponseBytes} bytes`, {
                statusCode: 502,
                code: 'UPSTREAM_RESPONSE_TOO_LARGE',
              });
            }
            chunks.push(buf);
          }
        }
        const buffer = Buffer.concat(chunks);
        const resHeaders = {};
        res.headers.forEach((v, k) => {
          resHeaders[k.toLowerCase()] = v;
        });
        return { status: res.status, headers: resHeaders, buffer };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (err instanceof RedmineHttpError) throw err;
      const safeMsg = scrubSecretFromText(err?.message || String(err), [this.config.apiKey]);
      throw new RedmineHttpError(`Redmine upstream request failed: ${safeMsg}`, {
        statusCode: 502,
        code: 'UPSTREAM_UNREACHABLE',
      });
    }
  }

  _usesCustomFetch() {
    return this.fetchImpl !== globalThis.fetch;
  }

  _nodeTransportRequest(urlObj, { method, headers, body, timeoutMs, maxResponseBytes }) {
    const isHttps = urlObj.protocol === 'https:';
    const transport = isHttps ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request(
        urlObj,
        {
          method,
          headers,
          rejectUnauthorized: isHttps ? !this.config.allowInsecureTls : undefined,
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400) {
            res.resume();
            reject(
              new RedmineHttpError(`Unexpected upstream redirect (${res.statusCode})`, {
                statusCode: 502,
                code: 'UPSTREAM_REDIRECT_BLOCKED',
              })
            );
            return;
          }
          const chunks = [];
          let total = 0;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (total > maxResponseBytes) {
              req.destroy();
              reject(
                new RedmineHttpError(`Upstream response exceeded ${maxResponseBytes} bytes`, {
                  statusCode: 502,
                  code: 'UPSTREAM_RESPONSE_TOO_LARGE',
                })
              );
              return;
            }
            chunks.push(chunk);
          });
          res.on('end', () => {
            const normalizedHeaders = {};
            for (const [k, v] of Object.entries(res.headers)) {
              normalizedHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
            }
            resolve({
              status: res.statusCode || 0,
              headers: normalizedHeaders,
              buffer: Buffer.concat(chunks),
            });
          });
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error(`Upstream timeout after ${timeoutMs}ms`));
      });
      req.on('error', (err) => {
        const safeMsg = scrubSecretFromText(err?.message || String(err), [this.config.apiKey]);
        reject(
          new RedmineHttpError(`Redmine upstream request failed: ${safeMsg}`, {
            statusCode: 502,
            code: 'UPSTREAM_UNREACHABLE',
          })
        );
      });
      if (body !== undefined && body !== null) {
        req.write(body);
      }
      req.end();
    });
  }

  async requestJson(relativePathAndQuery, { method = 'GET', jsonBody = undefined, timeoutMs = 15_000 } = {}) {
    const urlObj = this.buildUrl(relativePathAndQuery);
    const headers = {};
    let body;
    if (jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      body = Buffer.from(JSON.stringify(jsonBody), 'utf8');
    }
    const { status, buffer } = await this._rawRequest(urlObj, {
      method,
      headers,
      body,
      timeoutMs,
    });

    if (status === 204) {
      return { status, data: null };
    }

    const text = buffer.toString('utf8');
    let parsed = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (status >= 200 && status < 300) {
      return { status, data: parsed };
    }

    if (status === 401) {
      throw new RedmineHttpError('Redmine API Key 鉴权失败 (401)', {
        statusCode: 502,
        code: 'UPSTREAM_AUTH_FAILED',
      });
    }
    if (status === 403) {
      throw new RedmineHttpError('当前账号无权访问该 Redmine 资源 (403)', {
        statusCode: 403,
        code: 'FORBIDDEN',
      });
    }
    if (status === 404) {
      throw new RedmineHttpError('请求的 Redmine 资源不存在 (404)', {
        statusCode: 404,
        code: 'NOT_FOUND',
      });
    }
    if (status === 422) {
      const upstreamErrors = Array.isArray(parsed?.errors)
        ? parsed.errors.map((e) => scrubSecretFromText(String(e), [this.config.apiKey]))
        : [];
      throw new RedmineHttpError(
        upstreamErrors.length > 0 ? `Redmine 字段校验未通过: ${upstreamErrors.join('; ')}` : 'Redmine 字段校验未通过 (422)',
        {
          statusCode: 422,
          code: 'UNPROCESSABLE_ENTITY',
          upstreamErrors,
        }
      );
    }

    throw new RedmineHttpError(`Redmine 上游返回异常状态码 (${status})`, {
      statusCode: 502,
      code: 'UPSTREAM_ERROR',
    });
  }

  /**
   * Fetches and caches current authenticated Redmine user, immediately stripping `user.api_key`.
   */
  async getCurrentUser({ forceRefresh = false } = {}) {
    if (this._cachedCurrentUser && !forceRefresh) {
      return this._cachedCurrentUser;
    }
    const { data } = await this.requestJson('users/current.json');
    const u = data?.user;
    if (!u || typeof u.id !== 'number') {
      throw new RedmineHttpError('Redmine users/current.json 未返回有效用户信息', {
        statusCode: 502,
        code: 'INVALID_UPSTREAM_PAYLOAD',
      });
    }
    const fullName = [u.lastname, u.firstname].filter(Boolean).join('') || u.login || `User #${u.id}`;
    const sanitized = Object.freeze({
      id: u.id,
      login: String(u.login || ''),
      name: fullName,
    });
    this._cachedCurrentUser = sanitized;
    this._knownUserNames.set(sanitized.id, sanitized.name);
    return sanitized;
  }

  /**
   * Loops with `limit=100` up to `total_count`, stopping early on empty page and flagging truncation if `maxPages` reached.
   */
  async paginateAll(relativePathAndQuery, arrayKey, { pageSize = 100, maxPages = 10 } = {}) {
    const items = [];
    let offset = 0;
    let page = 0;
    let totalCount = 0;
    let truncated = false;

    const baseRel = String(relativePathAndQuery).replace(/^\/+/, '');
    const sep = baseRel.includes('?') ? '&' : '?';

    while (page < maxPages) {
      const pagedQuery = `${baseRel}${sep}limit=${pageSize}&offset=${offset}`;
      const { data } = await this.requestJson(pagedQuery);
      const batch = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : [];
      if (typeof data?.total_count === 'number') {
        totalCount = data.total_count;
      } else if (page === 0) {
        totalCount = batch.length;
      }

      if (batch.length === 0) {
        break;
      }

      items.push(...batch);
      offset += batch.length;
      page += 1;

      if (offset >= totalCount) {
        break;
      }
      if (page >= maxPages && offset < totalCount) {
        truncated = true;
        break;
      }
    }

    return { items, totalCount: Math.max(totalCount, items.length), truncated, pagesFetched: page };
  }

  /**
   * Fetches project versions (`75` on live `dbackup2`) and separates `open` (`8`) from `closed`/`locked` (`67`).
   */
  async getProjectVersions({ forceRefresh = false } = {}) {
    const now = this.nowFn();
    if (this._cachedVersions && this._cachedVersions.expiresAt > now && !forceRefresh) {
      return this._cachedVersions.value;
    }
    const { data } = await this.requestJson(`projects/${this.config.defaultProjectId}/versions.json`);
    const rawList = Array.isArray(data?.versions) ? data.versions : [];
    const normalized = rawList.map((v) => ({
      id: Number(v.id),
      name: String(v.name || ''),
      status: v.status === 'open' || v.status === 'locked' || v.status === 'closed' ? v.status : 'open',
      dueDate: typeof v.due_date === 'string' && v.due_date ? v.due_date : undefined,
    }));
    const openVersions = normalized
      .filter((v) => v.status === 'open')
      .map((v) => ({ id: v.id, name: v.name, status: 'open', dueDate: v.dueDate }));
    const archivedVersionsCount = normalized.length - openVersions.length;
    const result = {
      openVersions,
      archivedVersionsCount,
      allVersions: normalized,
    };
    this._cachedVersions = {
      expiresAt: now + this.config.cacheTtlMs,
      value: result,
    };
    return result;
  }

  async getProjectTrackers() {
    try {
      const { data } = await this.requestJson(`projects/${this.config.defaultProjectKey}.json?include=trackers`);
      const trackers = Array.isArray(data?.project?.trackers) ? data.project.trackers : null;
      if (trackers && trackers.length > 0) {
        return trackers.map((t) => ({ id: Number(t.id), name: String(t.name) }));
      }
    } catch {
      // Fallback to verified dbackup2 static catalog
    }
    return [...DBACKUP2_TRACKERS];
  }

  /**
   * Normalizes raw Redmine `custom_fields` array by numeric `cf.id` (immune to trailing spaces like `cf_146` `"Reopened 原因 "`).
   */
  normalizeCustomFields(rawCustomFields) {
    const dto = {
      cf_56: '',
      cf_90: '',
      cf_106: [],
      cf_127: '',
      cf_137: '',
      cf_142: '',
      cf_143: '',
      cf_144: '',
      cf_146: '',
      extraFields: {},
    };
    if (!Array.isArray(rawCustomFields)) return dto;

    for (const cf of rawCustomFields) {
      const id = Number(cf?.id);
      if (!Number.isInteger(id)) continue;
      const val = cf.value;
      if (id === 106) {
        dto.cf_106 = Array.isArray(val)
          ? val.map((v) => String(v ?? '').trim()).filter(Boolean)
          : val
            ? [String(val).trim()]
            : [];
      } else if (CUSTOM_FIELD_CATALOG[id]) {
        const key = CUSTOM_FIELD_CATALOG[id].key;
        dto[key] = Array.isArray(val) ? val.join(', ') : String(val ?? '');
      } else if (val !== null && val !== undefined && val !== '') {
        dto.extraFields[id] = Array.isArray(val) ? val.map((x) => String(x)) : String(val);
      }
    }
    return dto;
  }

  /**
   * Merges top-level `assigned_to: {id, name}` with multi-assignee `cf_106: string[]`.
   */
  buildAssigneesList(rawIssue, customFieldsDto, currentUserId) {
    const assignees = [];
    const seenIds = new Set();

    if (rawIssue?.author) {
      this.rememberUser(rawIssue.author);
    }
    if (rawIssue?.assigned_to && typeof rawIssue.assigned_to.id === 'number') {
      this.rememberUser(rawIssue.assigned_to);
      const primaryId = rawIssue.assigned_to.id;
      seenIds.add(primaryId);
      assignees.push({
        id: primaryId,
        name: String(rawIssue.assigned_to.name || this.resolveUserName(primaryId)),
        isPrimary: true,
        isMe: primaryId === currentUserId,
      });
    }

    for (const idStr of customFieldsDto.cf_106) {
      const uid = Number(idStr);
      if (!Number.isInteger(uid) || uid <= 0 || seenIds.has(uid)) continue;
      seenIds.add(uid);
      assignees.push({
        id: uid,
        name: this.resolveUserName(uid),
        isPrimary: false,
        isMe: uid === currentUserId,
      });
    }
    return assignees;
  }

  /**
   * Normalizes a raw Redmine issue object into `RedmineIssueSummaryDto` (relations are populated/normalized by HierarchyAggregator).
   */
  mapRawIssueToSummary(rawIssue, currentUserId, myHoursByIssue = new Map()) {
    const customFields = this.normalizeCustomFields(rawIssue.custom_fields);
    const assignees = this.buildAssigneesList(rawIssue, customFields, currentUserId);
    const statusMeta = getStatusMetadataById(rawIssue.status?.id, rawIssue.status?.name);

    return {
      id: Number(rawIssue.id),
      isAccessible: true,
      projectId: Number(rawIssue.project?.id ?? this.config.defaultProjectId),
      tracker: {
        id: Number(rawIssue.tracker?.id ?? 6),
        name: String(rawIssue.tracker?.name ?? 'Task'),
      },
      subject: String(rawIssue.subject ?? ''),
      status: statusMeta,
      priority: {
        id: Number(rawIssue.priority?.id ?? 2),
        name: String(rawIssue.priority?.name ?? 'Normal'),
      },
      version: rawIssue.fixed_version?.id
        ? { id: Number(rawIssue.fixed_version.id), name: String(rawIssue.fixed_version.name ?? '') }
        : undefined,
      assignees,
      parentId: typeof rawIssue.parent?.id === 'number' ? rawIssue.parent.id : null,
      customFields,
      relations: [],
      mySprintSpentHours: Number((myHoursByIssue.get(Number(rawIssue.id)) ?? 0).toFixed(2)),
      issueTotalSpentHours: typeof rawIssue.spent_hours === 'number' ? Number(rawIssue.spent_hours.toFixed(2)) : 0,
      subtreeTotalSpentHours:
        typeof rawIssue.total_spent_hours === 'number'
          ? Number(rawIssue.total_spent_hours.toFixed(2))
          : typeof rawIssue.spent_hours === 'number'
            ? Number(rawIssue.spent_hours.toFixed(2))
            : 0,
      updatedOnUtc: String(rawIssue.updated_on ?? ''),
    };
  }

  /**
   * Fetches and caches the full sprint issue pool (`limit=100` up to `10` pages / `1000` issues).
   */
  async fetchSprintIssuePool({ versionId = 'all', scope = 'sole', forceRefresh = false } = {}) {
    const cacheKey = `${this.config.defaultProjectId}:${versionId}:${scope}`;
    const now = this.nowFn();
    const cached = this._sprintPoolCache.get(cacheKey);
    if (cached && cached.expiresAt > now && !forceRefresh) {
      return cached.value;
    }

    const params = new URLSearchParams();
    params.set('project_id', String(this.config.defaultProjectId));
    params.set('status_id', '*');
    params.set('include', 'relations');

    if (versionId && versionId !== 'all') {
      params.set('fixed_version_id', String(versionId));
    }
    if (scope === 'sole') {
      params.set('just_assigned_to_id', 'me');
    } else if (scope === 'collab') {
      params.set('assigned_to_id', 'me');
    }

    const { items, totalCount, truncated } = await this.paginateAll(
      `issues.json?${params.toString()}`,
      'issues',
      { pageSize: 100, maxPages: 10 }
    );

    for (const raw of items) {
      if (raw.author) this.rememberUser(raw.author);
      if (raw.assigned_to) this.rememberUser(raw.assigned_to);
    }

    const result = {
      rawIssues: items,
      totalUpstreamCount: totalCount,
      poolTruncated: truncated,
    };
    this._sprintPoolCache.set(cacheKey, {
      expiresAt: now + this.config.cacheTtlMs,
      value: result,
    });
    return result;
  }

  /**
   * Batch-hydrates specific issue IDs in chunks of `80` with `status_id=*&include=relations`
   * (does NOT pass `include=children`, which Scutech Redmine silently ignores on `GET /issues.json`).
   */
  async fetchIssuesByIds(issueIds) {
    const uniqueIds = [...new Set(issueIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return [];

    const results = [];
    for (let i = 0; i < uniqueIds.length; i += 80) {
      const chunk = uniqueIds.slice(i, i + 80);
      const query = `issues.json?issue_id=${chunk.join(',')}&status_id=*&include=relations`;
      const { items } = await this.paginateAll(query, 'issues', { pageSize: 100, maxPages: 3 });
      for (const raw of items) {
        if (raw.author) this.rememberUser(raw.author);
        if (raw.assigned_to) this.rememberUser(raw.assigned_to);
      }
      results.push(...items);
    }
    return results;
  }

  /**
   * Discovers out-of-pool direct children of a parent issue via `GET /issues.json?parent_id=<id>&status_id=*&include=relations`.
   */
  async fetchChildrenByParentId(parentId) {
    const pid = Number(parentId);
    if (!Number.isInteger(pid) || pid <= 0) return [];
    const query = `issues.json?parent_id=${pid}&status_id=*&include=relations`;
    const { items } = await this.paginateAll(query, 'issues', { pageSize: 100, maxPages: 2 });
    for (const raw of items) {
      if (raw.author) this.rememberUser(raw.author);
      if (raw.assigned_to) this.rememberUser(raw.assigned_to);
    }
    return items;
  }

  async getRawIssueDetail(issueId) {
    const id = Number(issueId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new RedmineHttpError('非法的单据编号', { statusCode: 400, code: 'INVALID_PARAMS' });
    }
    const { data } = await this.requestJson(
      `issues/${id}.json?include=journals,children,attachments,relations,allowed_statuses`
    );
    const issue = data?.issue;
    if (!issue) {
      throw new RedmineHttpError(`单据 #${id} 响应载荷为空`, { statusCode: 502, code: 'INVALID_UPSTREAM_PAYLOAD' });
    }
    if (issue.author) this.rememberUser(issue.author);
    if (issue.assigned_to) this.rememberUser(issue.assigned_to);
    if (Array.isArray(issue.journals)) {
      for (const j of issue.journals) {
        if (j?.user) this.rememberUser(j.user);
      }
    }
    return issue;
  }

  async getWikiPage(pageTitle, projectKey = this.config.defaultProjectKey) {
    const cleanTitle = String(pageTitle || '').trim();
    if (!cleanTitle) return null;
    const encodedTitle = encodeURIComponent(cleanTitle);
    const encodedProj = encodeURIComponent(projectKey);
    const { data } = await this.requestJson(`projects/${encodedProj}/wiki/${encodedTitle}.json`);
    const wp = data?.wiki_page;
    if (!wp) return null;
    return {
      pageTitle: String(wp.title || cleanTitle),
      version: Number(wp.version || 1),
      updatedOnUtc: String(wp.updated_on || ''),
      authorName: String(wp.author?.name || ''),
      rawTextile: String(wp.text || ''),
    };
  }

  async putIssue(issueId, issuePayload) {
    const id = Number(issueId);
    this.invalidateCaches();
    try {
      await this.requestJson(`issues/${id}.json`, {
        method: 'PUT',
        jsonBody: { issue: issuePayload },
      });
    } finally {
      this.invalidateCaches();
    }
  }

  async createIssue(issuePayload) {
    this.invalidateCaches();
    const { data } = await this.requestJson('issues.json', {
      method: 'POST',
      jsonBody: { issue: issuePayload },
    });
    this.invalidateCaches();
    return data?.issue;
  }

  /**
   * Queries user's time entries in `[fromYmd, toYmd]` using native `user_id=me` pagination (`maxPages=20`)
   * AND strictly enforces `entry.user?.id === currentUser.id` on the server side (`INV-4`).
   */
  async listMyTimeEntries(fromYmd, toYmd) {
    const currentUser = await this.getCurrentUser();
    const params = new URLSearchParams({
      from: fromYmd,
      to: toYmd,
      user_id: 'me',
    });
    const { items, truncated } = await this.paginateAll(
      `time_entries.json?${params.toString()}`,
      'time_entries',
      { pageSize: 100, maxPages: 20 }
    );
    if (truncated) {
      throw new RedmineHttpError('工时分页记录超过 2000 条安全上限', {
        statusCode: 502,
        code: 'UPSTREAM_PAGINATION_OVERFLOW',
      });
    }

    return items
      .filter((entry) => entry?.user?.id === currentUser.id)
      .map((entry) => ({
        id: Number(entry.id),
        spentOn: String(entry.spent_on || ''),
        issueId: Number(entry.issue?.id || 0),
        hours: Number(entry.hours || 0),
        activityId: Number(entry.activity?.id || 0),
        activityName: getActivityNameById(entry.activity?.id, entry.activity?.name),
        comments: String(entry.comments || ''),
      }));
  }

  async createTimeEntry({ issueId, spentOn, hours, activityId, comments = '' }) {
    this.invalidateCaches();
    const { data } = await this.requestJson('time_entries.json', {
      method: 'POST',
      jsonBody: {
        time_entry: {
          issue_id: Number(issueId),
          spent_on: String(spentOn),
          hours: Number(hours),
          activity_id: Number(activityId),
          comments: String(comments || ''),
        },
      },
    });
    this.invalidateCaches();
    const te = data?.time_entry;
    if (!te || typeof te.id !== 'number') {
      throw new RedmineHttpError('创建工时后未返回有效 time_entry.id', {
        statusCode: 502,
        code: 'INVALID_UPSTREAM_PAYLOAD',
      });
    }
    return {
      id: te.id,
      spentOn: String(te.spent_on || spentOn),
      issueId: Number(te.issue?.id || issueId),
      hours: Number(te.hours ?? hours),
      activityId: Number(te.activity?.id ?? activityId),
    };
  }

  /**
   * Binary upload proxy (`POST /uploads.json?filename=...` with `Content-Type: application/octet-stream`).
   */
  async uploadBinary(rawFilename, binaryBuffer, { maxBytes = 20 * 1024 * 1024 } = {}) {
    const safeFilename = sanitizeAttachmentFilename(rawFilename);
    const buf = Buffer.isBuffer(binaryBuffer) ? binaryBuffer : Buffer.from(binaryBuffer);
    if (buf.length > maxBytes) {
      throw new RedmineHttpError(`附件体积超过 ${Math.round(maxBytes / (1024 * 1024))}MB 上限`, {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }
    const urlObj = this.buildUrl(`uploads.json?filename=${encodeURIComponent(safeFilename)}`);
    const { status, buffer } = await this._rawRequest(urlObj, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length),
      },
      body: buf,
      timeoutMs: 60_000,
    });
    if (status < 200 || status >= 300) {
      throw new RedmineHttpError(`附件上传失败 (HTTP ${status})`, {
        statusCode: status === 413 ? 413 : 502,
        code: 'UPLOAD_FAILED',
      });
    }
    let parsed = null;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch {
      parsed = null;
    }
    const token = parsed?.upload?.token;
    if (!token || typeof token !== 'string') {
      throw new RedmineHttpError('Redmine uploads.json 未返回有效 token', {
        statusCode: 502,
        code: 'INVALID_UPLOAD_RESPONSE',
      });
    }
    return {
      token,
      filename: safeFilename,
      sizeBytes: buf.length,
    };
  }

  /**
   * Controlled private attachment download proxy enforcing `Content-Disposition: attachment`,
   * `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox` (`INV-1`).
   */
  async downloadAttachment(attachmentId, { maxBytes = 25 * 1024 * 1024 } = {}) {
    const id = Number(attachmentId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new RedmineHttpError('非法附件 ID', { statusCode: 400, code: 'INVALID_ATTACHMENT_ID' });
    }
    const { data } = await this.requestJson(`attachments/${id}.json`);
    const att = data?.attachment;
    if (!att || typeof att.content_url !== 'string') {
      throw new RedmineHttpError('附件元数据缺失 content_url', { statusCode: 404, code: 'NOT_FOUND' });
    }
    if (typeof att.filesize === 'number' && att.filesize > maxBytes) {
      throw new RedmineHttpError(`附件体积超过安全下载上限 (${maxBytes} bytes)`, {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }

    let contentUrl;
    try {
      contentUrl = new URL(att.content_url, this.baseUrl);
    } catch {
      throw new RedmineHttpError('附件下载地址格式非法', { statusCode: 502, code: 'INVALID_ATTACHMENT_URL' });
    }

    if (
      contentUrl.origin !== this.baseParsed.origin ||
      !contentUrl.pathname.startsWith(this.baseParsed.pathname)
    ) {
      throw new RedmineHttpError('拒绝代理非本 Redmine 实例域名的附件地址', {
        statusCode: 502,
        code: 'ATTACHMENT_ORIGIN_MISMATCH',
      });
    }

    const { status, buffer } = await this._rawRequest(contentUrl, {
      method: 'GET',
      headers: { Accept: '*/*' },
      timeoutMs: 60_000,
      maxResponseBytes: maxBytes,
    });
    if (status === 403 || status === 404) {
      throw new RedmineHttpError(`无法下载附件 (${status})`, {
        statusCode: status,
        code: status === 403 ? 'FORBIDDEN' : 'NOT_FOUND',
      });
    }
    if (status < 200 || status >= 300) {
      throw new RedmineHttpError(`附件下载失败 (${status})`, {
        statusCode: 502,
        code: 'ATTACHMENT_DOWNLOAD_FAILED',
      });
    }

    const safeFilename = sanitizeAttachmentFilename(att.filename || `attachment-${id}`);
    const upstreamMime = typeof att.content_type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(att.content_type)
      ? att.content_type
      : 'application/octet-stream';

    return {
      filename: safeFilename,
      statusCode: 200,
      headers: {
        'Content-Type': upstreamMime,
        'Content-Length': String(buffer.length),
        'Content-Disposition': buildSafeContentDisposition(safeFilename),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        'Cache-Control': 'private, no-store',
      },
      buffer,
    };
  }
}

export { isIssueStatusResolvedOrClosed };
