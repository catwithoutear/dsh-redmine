import http from 'node:http';
import https from 'node:https';
import { normalizeRedmineBaseUrl } from '../config.js';
import {
  DEFAULT_STANDARD_STATUS_CATALOG,
  customFieldKey,
  getActivityNameById,
  getStatusMetadataById,
  isIssueStatusResolvedOrClosed,
  scrubSecretFromText,
  toPublicStatusDto,
} from '../constants.js';
import {
  DEFAULT_STANDARD_PROFILE,
  getBranchFieldId,
  getFieldMetaById,
  getMultiAssigneeFieldId,
} from '../profile.js';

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
  const base =
    String(rawFilename || 'attachment.bin')
      .replace(/\\/g, '/')
      .split('/')
      .pop() || 'attachment.bin';
  const cleaned = base.replace(/[\u0000-\u001f\u007f"\\]/g, '_').trim();
  return cleaned || 'attachment.bin';
}

export function buildSafeContentDisposition(rawFilename) {
  const safeName = sanitizeAttachmentFilename(rawFilename);
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_').replace(/[";\\]/g, '_');
  const encodedUtf8 = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

export class RedmineClient {
  /**
   * @param {import('../types.js').RedminePluginConfig} config
   * @param {{ fetchImpl?: typeof fetch, nowFn?: () => number }} [deps]
   */
  constructor(config, deps = {}) {
    this.config = config;
    this.profile = config?.profile || DEFAULT_STANDARD_PROFILE;
    this.baseUrl = config.baseUrl;
    this.baseParsed = new URL(config.baseUrl);
    this.fetchImpl = deps.fetchImpl || globalThis.fetch;
    this.nowFn = deps.nowFn || (() => Date.now());

    this._cachedCurrentUser = null;
    this._versionsCache = new Map(); // `${baseUrl}::${projectKey}` -> { expiresAt, value }
    this._cachedStatuses = null; // { expiresAt, value: StatusDto[], byId: Map<number, StatusDto> }
    this._projectMetaCache = new Map(); // `${baseUrl}::${projectKey}` -> { expiresAt, value }
    this._cachedProjectsList = null; // { expiresAt, value }
    this._cachedGlobalActivities = null; // { expiresAt, value }
    this._sprintPoolCache = new Map(); // `${baseUrl}::${projectKey}:...` -> { expiresAt, value }
    this._inFlightPools = new Map(); // `${baseUrl}::${projectKey}:...` -> Promise
    this._issueByIdCache = new Map(); // `${baseUrl}::${numericIssueId}` -> { expiresAt, raw }
    this._cacheEpoch = 0;
    this._instanceCacheBaseUrl = this.baseUrl;
    this._knownUserNames = new Map(); // numericUserId -> displayName
    this._observedCustomFields = new Map(); // numericFieldId -> trimmed raw name
    this._resolvedProjectNumericId = Number(config.defaultProjectId) > 0 ? Number(config.defaultProjectId) : 0;
  }

  _ensureInstanceCacheBucket() {
    if (this._instanceCacheBaseUrl !== this.baseUrl) {
      this._instanceCacheBaseUrl = this.baseUrl;
      this.invalidateCaches({ includeMetadata: true });
      this._cachedCurrentUser = null;
      this._knownUserNames.clear();
      this._observedCustomFields.clear();
      this._resolvedProjectNumericId = Number(this.config?.defaultProjectId) > 0 ? Number(this.config.defaultProjectId) : 0;
    }
  }

  updateBaseUrl(nextBaseUrl) {
    let normalized;
    try {
      normalized = normalizeRedmineBaseUrl(nextBaseUrl, { allowEmpty: false });
    } catch (err) {
      throw new RedmineHttpError(err?.message || '非法的 Redmine 服务地址', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    if (normalized !== this.baseUrl) {
      this.baseUrl = normalized;
      this.baseParsed = new URL(normalized);
      this._ensureInstanceCacheBucket();
    }
  }

  _projectCacheKey(projectRef) {
    const norm = String(projectRef ?? '').trim();
    return `${this.baseUrl}::${norm}`;
  }

  invalidateCaches({ includeMetadata = false } = {}) {
    this._cacheEpoch += 1;
    this._sprintPoolCache.clear();
    this._inFlightPools.clear();
    this._issueByIdCache.clear();
    this._versionsCache.clear();
    if (includeMetadata) {
      this._cachedStatuses = null;
      this._projectMetaCache.clear();
      this._cachedProjectsList = null;
      this._cachedGlobalActivities = null;
    }
  }

  rememberUser(userObj) {
    if (userObj && typeof userObj.id === 'number' && typeof userObj.name === 'string' && userObj.name.trim()) {
      this._knownUserNames.set(userObj.id, userObj.name.trim());
    }
  }

  rememberCustomFieldMeta(fields) {
    if (!Array.isArray(fields)) return;
    for (const f of fields) {
      const id = Number(f?.id);
      const name = typeof f?.name === 'string' ? f.name.trim() : '';
      if (Number.isInteger(id) && id > 0 && name) {
        this._observedCustomFields.set(id, name);
      }
    }
  }

  getObservedCustomFieldsMap() {
    return this._observedCustomFields;
  }

  resolveUserName(userId) {
    const id = Number(userId);
    if (this._cachedCurrentUser && this._cachedCurrentUser.id === id) {
      return this._cachedCurrentUser.name;
    }
    return this._knownUserNames.get(id) || `协作成员 #${id}`;
  }

  _requireProjectRef() {
    const id = Number(this._resolvedProjectNumericId || this.config.defaultProjectId || 0);
    const key = String(this.config.defaultProjectKey || '').trim();
    if (id > 0) return { id, ref: key || String(id), identifier: key, isDefault: true };
    if (key) return { id: 0, ref: key, identifier: key, isDefault: true };
    throw new RedmineHttpError('尚未选定默认 Redmine 项目，请先在工作台首屏或设置页选择项目。', {
      statusCode: 400,
      code: 'PROJECT_NOT_CONFIGURED',
    });
  }

  /**
   * Resolves an optional explicit `project` (numeric ID or string identifier) against the current
   * instance's project catalog into a normalized `{ id, ref, identifier, isDefault }` without mutating
   * shared default-project state.
   */
  async resolveProjectRef(explicitProject = null, { fallbackProjectId = 0, fallbackProjectKey = '' } = {}) {
    this._ensureInstanceCacheBucket();
    const now = this.nowFn();
    const hasExplicit =
      explicitProject !== undefined &&
      explicitProject !== null &&
      (typeof explicitProject !== 'string' || explicitProject.trim() !== '');

    if (hasExplicit) {
      if (typeof explicitProject === 'boolean' || (typeof explicitProject !== 'number' && typeof explicitProject !== 'string')) {
        throw new RedmineHttpError(`非法的项目标识参数: ${String(explicitProject)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      if (typeof explicitProject === 'number' && (!Number.isInteger(explicitProject) || explicitProject <= 0)) {
        throw new RedmineHttpError(`非法的项目 ID: ${String(explicitProject)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      const rawStr = String(explicitProject).trim();
      const freshCatalog =
        this._cachedProjectsList && this._cachedProjectsList.expiresAt > now ? this._cachedProjectsList.value : null;

      if (/^\d+$/.test(rawStr)) {
        const num = Number(rawStr);
        if (!Number.isInteger(num) || num <= 0) {
          throw new RedmineHttpError(`非法的项目 ID: ${rawStr}`, {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
        const defaultId = Number(this._resolvedProjectNumericId || this.config.defaultProjectId || 0);
        const defaultKey = String(this.config.defaultProjectKey || '').trim();
        if (defaultId === num && defaultKey) {
          return { id: num, ref: defaultKey, identifier: defaultKey, isDefault: true };
        }
        const cachedMatch = (freshCatalog || []).find((p) => Number(p.id) === num);
        const ident = cachedMatch?.identifier || '';
        return { id: num, ref: ident || String(num), identifier: ident, isDefault: defaultId === num };
      }
      if (
        rawStr === '.' ||
        rawStr === '..' ||
        rawStr.includes('..') ||
        rawStr.startsWith('-') ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawStr)
      ) {
        throw new RedmineHttpError(`非法的项目标识格式: ${rawStr}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      const defaultKey = String(this.config.defaultProjectKey || '').trim();
      const defaultId = Number(this._resolvedProjectNumericId || this.config.defaultProjectId || 0);
      if (defaultKey && defaultKey.toLowerCase() === rawStr.toLowerCase()) {
        return { id: defaultId, ref: defaultKey, identifier: defaultKey, isDefault: true };
      }
      let catalog = freshCatalog;
      if (!catalog) {
        catalog = await this.listProjects().catch(() => []);
      }
      const matched = catalog.find(
        (p) => String(p.identifier || '').toLowerCase() === rawStr.toLowerCase()
      );
      if (matched) {
        return {
          id: Number(matched.id),
          ref: matched.identifier || String(matched.id),
          identifier: matched.identifier || '',
          isDefault: defaultId > 0 && Number(matched.id) === defaultId,
        };
      }
      return { id: 0, ref: rawStr, identifier: rawStr, isDefault: false };
    }

    const fbId = Number(fallbackProjectId || 0);
    const fbKey = String(fallbackProjectKey || '').trim();
    if (Number.isInteger(fbId) && fbId > 0) {
      return await this.resolveProjectRef(fbId);
    }
    if (fbKey) {
      return await this.resolveProjectRef(fbKey);
    }
    return this._requireProjectRef();
  }

  /**
   * Strictly constructs a sub-URI-preserving URL under configured `baseUrl` and blocks path traversal.
   */
  buildUrl(relativePathAndQuery) {
    const rawRel = String(relativePathAndQuery || '');
    const pathPartOnly = rawRel.split('?')[0];
    if (/%2f|%5c|%2e%2e/i.test(pathPartOnly) || /(?:^|\/)\.\.?(?:\/|$)/.test(pathPartOnly)) {
      throw new RedmineHttpError('Upstream Redmine path contains traversal sequence', {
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
  async _rawRequest(
    urlObj,
    { method = 'GET', headers = {}, body = undefined, timeoutMs = 15_000, maxResponseBytes = 25 * 1024 * 1024 } = {}
  ) {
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
    this._ensureInstanceCacheBucket();
    if (this._cachedCurrentUser && !forceRefresh) {
      return this._cachedCurrentUser;
    }
    const startEpoch = this._cacheEpoch;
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
    if (this._cacheEpoch === startEpoch) {
      this._cachedCurrentUser = sanitized;
      this._knownUserNames.set(sanitized.id, sanitized.name);
    }
    return sanitized;
  }

  async paginateAll(relativePathAndQuery, arrayKey, { pageSize = 100, maxPages = 10, concurrency = 4 } = {}) {
    const baseRel = String(relativePathAndQuery).replace(/^\/+/, '');
    const sep = baseRel.includes('?') ? '&' : '?';

    const items = [];
    const seenIds = new Set();
    const appendDeduped = (batch) => {
      for (const item of batch) {
        const id = item && typeof item.id === 'number' ? item.id : null;
        if (id !== null) {
          if (seenIds.has(id)) continue;
          seenIds.add(id);
        }
        items.push(item);
      }
    };

    const page0Res = await this.requestJson(`${baseRel}${sep}limit=${pageSize}&offset=0`);
    const batch0 = Array.isArray(page0Res.data?.[arrayKey]) ? page0Res.data[arrayKey] : [];
    const hasTotalCount = typeof page0Res.data?.total_count === 'number';
    let latestTotalCount = hasTotalCount ? page0Res.data.total_count : batch0.length;

    if (batch0.length === 0) {
      return { items: [], totalCount: latestTotalCount, truncated: false, pagesFetched: 1 };
    }

    appendDeduped(batch0);
    let rawFetchedCount = batch0.length;

    if (maxPages <= 1) {
      const truncated = hasTotalCount && batch0.length === pageSize && latestTotalCount > rawFetchedCount;
      return { items, totalCount: Math.max(latestTotalCount, items.length), truncated, pagesFetched: 1 };
    }

    if (hasTotalCount && rawFetchedCount >= latestTotalCount) {
      return { items, totalCount: Math.max(latestTotalCount, items.length), truncated: false, pagesFetched: 1 };
    }

    if (hasTotalCount && batch0.length === pageSize && latestTotalCount > rawFetchedCount) {
      const targetPages = Math.min(maxPages, Math.ceil(latestTotalCount / pageSize));
      const remainingOffsets = [];
      for (let p = 1; p < targetPages; p += 1) {
        remainingOffsets.push(p * pageSize);
      }

      const pageBatches = new Array(remainingOffsets.length);
      let cursor = 0;
      let firstError = null;
      const workerCount = Math.min(Math.max(1, concurrency), remainingOffsets.length);

      const worker = async () => {
        while (!firstError) {
          const idx = cursor;
          if (idx >= remainingOffsets.length) return;
          cursor += 1;
          const reqOffset = remainingOffsets[idx];
          try {
            const { data } = await this.requestJson(`${baseRel}${sep}limit=${pageSize}&offset=${reqOffset}`);
            if (typeof data?.total_count === 'number') {
              latestTotalCount = data.total_count;
            }
            pageBatches[idx] = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : [];
          } catch (err) {
            if (!firstError) firstError = err;
            return;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstError) throw firstError;

      let sawShortOrEmptyPage = false;
      for (const batch of pageBatches) {
        if (!Array.isArray(batch) || batch.length === 0) {
          sawShortOrEmptyPage = true;
          break;
        }
        rawFetchedCount += batch.length;
        appendDeduped(batch);
        if (batch.length < pageSize) {
          sawShortOrEmptyPage = true;
          break;
        }
      }

      const truncated = targetPages >= maxPages && !sawShortOrEmptyPage && latestTotalCount > rawFetchedCount;
      return {
        items,
        totalCount: Math.max(latestTotalCount, items.length),
        truncated,
        pagesFetched: 1 + remainingOffsets.length,
      };
    }

    let offset = batch0.length;
    let page = 1;
    let truncated = false;
    while (page < maxPages) {
      const { data } = await this.requestJson(`${baseRel}${sep}limit=${pageSize}&offset=${offset}`);
      const batch = Array.isArray(data?.[arrayKey]) ? data[arrayKey] : [];
      if (typeof data?.total_count === 'number') {
        latestTotalCount = data.total_count;
      }
      if (batch.length === 0) {
        break;
      }
      appendDeduped(batch);
      rawFetchedCount += batch.length;
      offset += batch.length;
      page += 1;

      if (hasTotalCount && offset >= latestTotalCount) {
        break;
      }
      if (!hasTotalCount && batch.length < pageSize) {
        break;
      }
      if (page >= maxPages && (!hasTotalCount || offset < latestTotalCount)) {
        truncated = hasTotalCount ? latestTotalCount > rawFetchedCount : true;
        break;
      }
    }

    return { items, totalCount: Math.max(latestTotalCount, items.length), truncated, pagesFetched: page };
  }

  /**
   * Lists accessible projects via `GET projects.json` for project switching and first-run selection.
   */
  async listProjects({ forceRefresh = false } = {}) {
    this._ensureInstanceCacheBucket();
    const now = this.nowFn();
    if (this._cachedProjectsList && this._cachedProjectsList.expiresAt > now && !forceRefresh) {
      return this._cachedProjectsList.value;
    }
    const startEpoch = this._cacheEpoch;
    const { items } = await this.paginateAll('projects.json', 'projects', { pageSize: 100, maxPages: 5 });
    const normalized = items
      .filter((p) => p && typeof p.id === 'number' && (p.status === undefined || Number(p.status) === 1))
      .map((p) => ({
        id: Number(p.id),
        identifier: String(p.identifier || ''),
        name: String(p.name || p.identifier || `#${p.id}`),
        description: typeof p.description === 'string' ? p.description : '',
      }));
    if (this._cacheEpoch === startEpoch) {
      this._cachedProjectsList = {
        expiresAt: this.nowFn() + this.config.cacheTtlMs,
        value: normalized,
      };
    }
    return normalized;
  }

  /**
   * Dynamically discovers project-scoped metadata (`trackers`, `time_entry_activities`, `enabled_modules`,
   * `issue_custom_fields`) via `GET /projects/:id.json?include=...`, strictly keyed by `(instanceBaseUrl, projectId)`.
   * Falls back to `enumerations/time_entry_activities.json` if `time_entry_activities` is omitted.
   */
  async getProjectMetadata({ project = null, forceRefresh = false } = {}) {
    this._ensureInstanceCacheBucket();
    const now = this.nowFn();
    const resolved = await this.resolveProjectRef(project);
    const cacheId = resolved.id > 0 ? String(resolved.id) : resolved.ref;
    const cacheKey = this._projectCacheKey(cacheId);
    if (!forceRefresh) {
      const hit = this._projectMetaCache.get(cacheKey);
      if (hit && hit.expiresAt > now) {
        return hit.value;
      }
    }
    const startEpoch = this._cacheEpoch;
    let upstreamProject = null;
    try {
      const encodedRef = encodeURIComponent(resolved.ref);
      const { data } = await this.requestJson(
        `projects/${encodedRef}.json?include=trackers,time_entry_activities,enabled_modules,issue_custom_fields`
      );
      upstreamProject = data?.project || null;
    } catch {
      upstreamProject = null;
    }

    const numericId = Number(upstreamProject?.id || resolved.id || 0);
    if (numericId > 0 && resolved.isDefault) {
      this._resolvedProjectNumericId = numericId;
    }

    const trackers = Array.isArray(upstreamProject?.trackers)
      ? upstreamProject.trackers
          .map((t) => ({ id: Number(t?.id), name: String(t?.name || '') }))
          .filter((t) => Number.isInteger(t.id) && t.id > 0)
      : [];

    let activities = Array.isArray(upstreamProject?.time_entry_activities)
      ? upstreamProject.time_entry_activities
          .filter((a) => a && a.active !== false)
          .map((a) => ({ id: Number(a.id), name: String(a.name || '') }))
          .filter((a) => Number.isInteger(a.id) && a.id > 0)
      : null;

    if (!activities) {
      activities = await this.getGlobalTimeEntryActivities({ forceRefresh });
    }

    const hasEnabledModulesField = Array.isArray(upstreamProject?.enabled_modules);
    const enabledModules = hasEnabledModulesField
      ? upstreamProject.enabled_modules
          .map((m) => (typeof m === 'string' ? m : String(m?.name || '')))
          .filter(Boolean)
      : null;
    const hasTimeTracking = enabledModules ? enabledModules.includes('time_tracking') : true;

    const issueCustomFields = Array.isArray(upstreamProject?.issue_custom_fields)
      ? upstreamProject.issue_custom_fields
          .map((cf) => ({ id: Number(cf?.id), name: String(cf?.name || '').trim() }))
          .filter((cf) => Number.isInteger(cf.id) && cf.id > 0)
      : [];
    this.rememberCustomFieldMeta(issueCustomFields);

    const meta = {
      id: numericId,
      identifier: String(upstreamProject?.identifier || resolved.identifier || ''),
      name: String(
        upstreamProject?.name ||
          upstreamProject?.identifier ||
          resolved.identifier ||
          (numericId ? `#${numericId}` : '')
      ),
      trackers,
      activities,
      enabledModules,
      hasTimeTracking,
      issueCustomFields,
    };

    if (this._cacheEpoch === startEpoch) {
      const entry = {
        expiresAt: this.nowFn() + this.config.cacheTtlMs,
        value: meta,
      };
      this._projectMetaCache.set(cacheKey, entry);
      if (numericId > 0) {
        this._projectMetaCache.set(this._projectCacheKey(numericId), entry);
      }
      if (meta.identifier) {
        this._projectMetaCache.set(this._projectCacheKey(meta.identifier), entry);
      }
    }
    return meta;
  }

  async getGlobalTimeEntryActivities({ forceRefresh = false } = {}) {
    this._ensureInstanceCacheBucket();
    const now = this.nowFn();
    if (this._cachedGlobalActivities && this._cachedGlobalActivities.expiresAt > now && !forceRefresh) {
      return this._cachedGlobalActivities.value;
    }
    const startEpoch = this._cacheEpoch;
    try {
      const { data } = await this.requestJson('enumerations/time_entry_activities.json');
      const raw = Array.isArray(data?.time_entry_activities) ? data.time_entry_activities : [];
      const normalized = raw
        .filter((a) => a && a.active !== false)
        .map((a) => ({ id: Number(a.id), name: String(a.name || '') }))
        .filter((a) => Number.isInteger(a.id) && a.id > 0);
      if (this._cacheEpoch === startEpoch) {
        this._cachedGlobalActivities = {
          expiresAt: this.nowFn() + this.config.cacheTtlMs,
          value: normalized,
        };
      }
      return normalized;
    } catch {
      return [];
    }
  }

  /**
   * Fetches project versions and separates `open` from `closed`/`locked`, keyed by `(instanceBaseUrl, projectId)`.
   */
  async getProjectVersions({ project = null, forceRefresh = false } = {}) {
    this._ensureInstanceCacheBucket();
    const now = this.nowFn();
    const resolved = await this.resolveProjectRef(project);
    const cacheId = resolved.id > 0 ? String(resolved.id) : resolved.ref;
    const cacheKey = this._projectCacheKey(cacheId);
    if (!forceRefresh) {
      const hit = this._versionsCache.get(cacheKey);
      if (hit && hit.expiresAt > now) {
        return hit.value;
      }
    }
    const startEpoch = this._cacheEpoch;
    const projectSegment = encodeURIComponent(resolved.id > 0 ? String(resolved.id) : resolved.ref);
    const { data } = await this.requestJson(`projects/${projectSegment}/versions.json`);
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
    if (this._cacheEpoch === startEpoch) {
      const entry = {
        expiresAt: this.nowFn() + this.config.cacheTtlMs,
        value: result,
      };
      this._versionsCache.set(cacheKey, entry);
      if (resolved.id > 0) {
        this._versionsCache.set(this._projectCacheKey(resolved.id), entry);
      }
      if (resolved.identifier) {
        this._versionsCache.set(this._projectCacheKey(resolved.identifier), entry);
      }
    }
    return result;
  }

  async getProjectTrackers({ project = null } = {}) {
    const meta = await this.getProjectMetadata({ project });
    return [...meta.trackers];
  }

  /**
   * Dynamically fetches live Redmine issue statuses (`GET issue_statuses.json`), normalizing each
   * with semantic `columnKey` and upstream `is_closed`. Gracefully falls back to standard Redmine
   * statuses only if upstream returns 403/404 or fails.
   */
  async getIssueStatuses({ forceRefresh = false } = {}) {
    this._ensureInstanceCacheBucket();
    const now = this.nowFn();
    if (this._cachedStatuses && this._cachedStatuses.expiresAt > now && !forceRefresh) {
      return this._cachedStatuses.value;
    }
    const startEpoch = this._cacheEpoch;
    try {
      const { data } = await this.requestJson('issue_statuses.json');
      const rawStatuses = Array.isArray(data?.issue_statuses) ? data.issue_statuses : null;
      if (rawStatuses && rawStatuses.length > 0) {
        const seen = new Set();
        const normalized = [];
        const byId = new Map();
        for (const s of rawStatuses) {
          const sid = Number(s?.id);
          if (!Number.isInteger(sid) || sid <= 0 || seen.has(sid)) continue;
          seen.add(sid);
          const dto = toPublicStatusDto(
            getStatusMetadataById(sid, String(s?.name || ''), {
              isClosed: typeof s?.is_closed === 'boolean' ? s.is_closed : undefined,
            })
          );
          normalized.push(dto);
          byId.set(sid, dto);
        }
        if (normalized.length > 0) {
          if (this._cacheEpoch === startEpoch) {
            this._cachedStatuses = {
              expiresAt: this.nowFn() + this.config.cacheTtlMs,
              value: normalized,
              byId,
            };
          }
          return normalized;
        }
      }
    } catch {
      // Graceful fallback to standard Redmine default status catalog
    }
    const fallback = DEFAULT_STANDARD_STATUS_CATALOG.map(toPublicStatusDto);
    if (this._cacheEpoch === startEpoch) {
      this._cachedStatuses = {
        expiresAt: this.nowFn() + this.config.cacheTtlMs,
        value: fallback,
        byId: new Map(fallback.map((dto) => [dto.id, dto])),
      };
    }
    return fallback;
  }

  getCachedStatuses() {
    return this._cachedStatuses?.value || [];
  }

  /**
   * Resolves raw issue status metadata using explicit `rawStatus.is_closed` when present,
   * falling back to cached upstream `issue_statuses.json` metadata before semantic name matching.
   */
  resolveStatusMetadata(rawStatus) {
    const sid = Number(rawStatus?.id);
    const cached = this._cachedStatuses?.byId?.get(sid);
    const isClosed =
      typeof rawStatus?.is_closed === 'boolean'
        ? rawStatus.is_closed
        : cached
          ? cached.isClosed
          : undefined;
    return getStatusMetadataById(rawStatus?.id, rawStatus?.name, {
      isClosed,
      catalogById: this._cachedStatuses?.byId,
    });
  }

  /**
   * Dynamically normalizes raw Redmine `custom_fields` using numeric IDs and Profile semantic mappings
   * (zero hardcoded instance custom field IDs).
   */
  normalizeCustomFields(rawCustomFields) {
    const branchFieldId = getBranchFieldId(this.profile);
    const multiAssigneeFieldId = getMultiAssigneeFieldId(this.profile);

    const dto = {
      branch: '',
      multiAssigneeIds: [],
      byId: {},
      extraFields: {},
    };

    // Pre-seed mapped profile keys with clean empty defaults so downstream callers read consistent shapes
    for (const fm of this.profile?.fieldMeta || []) {
      const k = customFieldKey(fm.id);
      dto[k] = fm.multiple || fm.id === multiAssigneeFieldId ? [] : '';
    }
    if (branchFieldId && !(customFieldKey(branchFieldId) in dto)) {
      dto[customFieldKey(branchFieldId)] = '';
    }
    if (multiAssigneeFieldId && !(customFieldKey(multiAssigneeFieldId) in dto)) {
      dto[customFieldKey(multiAssigneeFieldId)] = [];
    }

    if (!Array.isArray(rawCustomFields)) return dto;
    this.rememberCustomFieldMeta(rawCustomFields);

    for (const cf of rawCustomFields) {
      const id = Number(cf?.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      const val = cf.value;
      const fm = getFieldMetaById(this.profile, id);
      const isMultiple = Boolean(cf.multiple || fm?.multiple || id === multiAssigneeFieldId || Array.isArray(val));
      const key = customFieldKey(id);
      const normalizedVal = isMultiple
        ? Array.isArray(val)
          ? val.map((v) => String(v ?? '').trim()).filter(Boolean)
          : val
            ? [String(val).trim()]
            : []
        : Array.isArray(val)
          ? val.join(', ')
          : String(val ?? '');

      dto[key] = normalizedVal;
      dto.byId[id] = {
        id,
        key,
        name: String(cf.name || fm?.expectedName || key).trim(),
        value: normalizedVal,
        multiple: isMultiple,
      };

      if (id === branchFieldId) {
        dto.branch = Array.isArray(normalizedVal) ? normalizedVal.join(', ') : String(normalizedVal).trim();
      }
      if (id === multiAssigneeFieldId) {
        dto.multiAssigneeIds = Array.isArray(normalizedVal)
          ? normalizedVal
          : normalizedVal
            ? [String(normalizedVal).trim()]
            : [];
      }

      if (val !== null && val !== undefined && val !== '') {
        dto.extraFields[id] = Array.isArray(val) ? val.map((x) => String(x)) : String(val);
      }
    }
    return dto;
  }

  /**
   * Merges top-level `assigned_to: {id, name}` with optional Profile multi-assignee field IDs.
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

    for (const idStr of customFieldsDto.multiAssigneeIds || []) {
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

  mapRawIssueToSummary(rawIssue, currentUserId, myHoursByIssue = new Map()) {
    const customFields = this.normalizeCustomFields(rawIssue.custom_fields);
    const assignees = this.buildAssigneesList(rawIssue, customFields, currentUserId);
    const statusMeta = this.resolveStatusMetadata(rawIssue.status);

    return {
      id: Number(rawIssue.id),
      isAccessible: true,
      projectId: Number(rawIssue.project?.id ?? this._resolvedProjectNumericId ?? this.config.defaultProjectId ?? 0),
      ...(rawIssue.project?.name ? { projectName: String(rawIssue.project.name) } : {}),
      tracker: {
        id: Number(rawIssue.tracker?.id ?? 0),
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
      author: rawIssue.author?.id
        ? {
            id: Number(rawIssue.author.id),
            name: String(rawIssue.author.name ?? ''),
            isMe: Number(rawIssue.author.id) === currentUserId,
          }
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

  async fetchSprintIssuePool({
    project = null,
    versionId = 'all',
    scope = 'sole',
    includeClosed = true,
    includeRelations = false,
    forceRefresh = false,
  } = {}) {
    this._ensureInstanceCacheBucket();
    const resolved = await this.resolveProjectRef(project);
    const projectParam = resolved.id > 0 ? String(resolved.id) : resolved.ref;
    const statusMode = includeClosed ? 'all' : 'open';
    const baseKey = `${this._projectCacheKey(projectParam)}:${versionId}:${scope}:${statusMode}`;
    const cacheKey = `${baseKey}:${includeRelations ? 'rel' : 'lite'}`;
    const relCacheKey = `${baseKey}:rel`;
    const now = this.nowFn();

    if (!forceRefresh) {
      const cached = this._sprintPoolCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return cached.value;
      }
      if (!includeRelations) {
        const relCached = this._sprintPoolCache.get(relCacheKey);
        if (relCached && relCached.expiresAt > now) {
          return relCached.value;
        }
      }
      const inFlight =
        this._inFlightPools.get(cacheKey) || (!includeRelations ? this._inFlightPools.get(relCacheKey) : null);
      if (inFlight) {
        return await inFlight;
      }
    }

    const startEpoch = this._cacheEpoch;
    const params = new URLSearchParams();
    params.set('project_id', projectParam);
    params.set('status_id', includeClosed ? '*' : 'open');
    params.set('sort', 'updated_on:desc');
    if (includeRelations) {
      params.set('include', 'relations');
    }

    if (versionId && versionId !== 'all') {
      params.set('fixed_version_id', String(versionId));
    }
    const multiAssigneeFieldId = getMultiAssigneeFieldId(this.profile);
    if (scope === 'sole') {
      // Only send custom `just_assigned_to_id` when a multi-assignee field is configured in Profile;
      // standard Redmine only supports `assigned_to_id=me`.
      params.set(multiAssigneeFieldId ? 'just_assigned_to_id' : 'assigned_to_id', 'me');
    } else if (scope === 'collab') {
      params.set('assigned_to_id', 'me');
    } else if (scope === 'watched') {
      params.set('watcher_id', 'me');
    } else if (scope === 'reported') {
      params.set('author_id', 'me');
    }

    const inflightPromise = (async () => {
      const { items, totalCount, truncated } = await this.paginateAll(`issues.json?${params.toString()}`, 'issues', {
        pageSize: 100,
        maxPages: 10,
      });

      for (const raw of items) {
        if (raw.author) this.rememberUser(raw.author);
        if (raw.assigned_to) this.rememberUser(raw.assigned_to);
        if (Array.isArray(raw.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
      }

      const result = {
        rawIssues: items,
        totalUpstreamCount: totalCount,
        poolTruncated: truncated,
      };
      if (this._cacheEpoch === startEpoch) {
        this._sprintPoolCache.set(cacheKey, {
          expiresAt: this.nowFn() + this.config.cacheTtlMs,
          value: result,
        });
      }
      return result;
    })();

    this._inFlightPools.set(cacheKey, inflightPromise);
    try {
      return await inflightPromise;
    } finally {
      if (this._inFlightPools.get(cacheKey) === inflightPromise) {
        this._inFlightPools.delete(cacheKey);
      }
    }
  }

  async fetchRecentUpdatedIssues({ project = null, sinceYmd = '', roleParam = 'assigned_to_id', limit = 30 } = {}) {
    this._ensureInstanceCacheBucket();
    const resolved = await this.resolveProjectRef(project);
    const params = new URLSearchParams();
    params.set('project_id', resolved.id > 0 ? String(resolved.id) : resolved.ref);
    params.set('status_id', '*');
    params.set('sort', 'updated_on:desc');
    params.set('limit', String(Math.min(50, Math.max(1, Number(limit) || 30))));
    if (roleParam === 'assigned_to_id' || roleParam === 'watcher_id' || roleParam === 'author_id') {
      params.set(roleParam, 'me');
    }
    if (sinceYmd) {
      params.set('updated_on', `>=${sinceYmd}`);
    }
    const { data } = await this.requestJson(`issues.json?${params.toString()}`);
    return Array.isArray(data?.issues) ? data.issues : [];
  }

  async fetchIssuesByIds(issueIds) {
    this._ensureInstanceCacheBucket();
    const uniqueIds = [...new Set(issueIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return [];

    const now = this.nowFn();
    const startEpoch = this._cacheEpoch;
    const results = [];
    const missingIds = [];

    for (const id of uniqueIds) {
      const ck = `${this.baseUrl}::${id}`;
      const cached = this._issueByIdCache.get(ck);
      if (cached && cached.expiresAt > now) {
        results.push(cached.raw);
      } else {
        if (cached) this._issueByIdCache.delete(ck);
        missingIds.push(id);
      }
    }

    if (missingIds.length === 0) {
      return results;
    }

    const chunks = [];
    for (let i = 0; i < missingIds.length; i += 80) {
      chunks.push(missingIds.slice(i, i + 80));
    }

    const chunkResults = new Array(chunks.length);
    let cursor = 0;
    let firstError = null;
    const workerCount = Math.min(4, chunks.length);

    const worker = async () => {
      while (!firstError) {
        const idx = cursor;
        if (idx >= chunks.length) return;
        cursor += 1;
        const chunk = chunks[idx];
        const includeParam = this.profile?.quirks?.batchQueryHonorsIncludeChildren ? 'relations,children' : 'relations';
        const query = `issues.json?issue_id=${chunk.join(',')}&status_id=*&include=${includeParam}`;
        try {
          const { items } = await this.paginateAll(query, 'issues', { pageSize: 100, maxPages: 3 });
          chunkResults[idx] = items;
        } catch (err) {
          if (!firstError) firstError = err;
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (firstError) throw firstError;

    const maxCacheEntries = 2000;
    const expiresAt = this.nowFn() + this.config.cacheTtlMs;
    for (const items of chunkResults) {
      if (!Array.isArray(items)) continue;
      for (const raw of items) {
        if (raw.author) this.rememberUser(raw.author);
        if (raw.assigned_to) this.rememberUser(raw.assigned_to);
        if (Array.isArray(raw.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
        const rid = Number(raw.id);
        if (this._cacheEpoch === startEpoch && Number.isInteger(rid) && rid > 0) {
          this._issueByIdCache.set(`${this.baseUrl}::${rid}`, { expiresAt, raw });
          while (this._issueByIdCache.size > maxCacheEntries) {
            const oldestKey = this._issueByIdCache.keys().next().value;
            if (oldestKey === undefined) break;
            this._issueByIdCache.delete(oldestKey);
          }
        }
        results.push(raw);
      }
    }
    return results;
  }

  async fetchChildrenByParentId(parentId) {
    const pid = Number(parentId);
    if (!Number.isInteger(pid) || pid <= 0) return [];
    const query = `issues.json?parent_id=${pid}&status_id=*&include=relations`;
    const { items } = await this.paginateAll(query, 'issues', { pageSize: 100, maxPages: 2 });
    for (const raw of items) {
      if (raw.author) this.rememberUser(raw.author);
      if (raw.assigned_to) this.rememberUser(raw.assigned_to);
      if (Array.isArray(raw.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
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
    if (Array.isArray(issue.custom_fields)) this.rememberCustomFieldMeta(issue.custom_fields);
    if (Array.isArray(issue.journals)) {
      for (const j of issue.journals) {
        if (j?.user) this.rememberUser(j.user);
      }
    }
    return issue;
  }

  async getWikiPage(pageTitle, projectKey = '') {
    const cleanTitle = String(pageTitle || '').trim();
    if (!cleanTitle) return null;
    const explicit = projectKey !== undefined && projectKey !== null ? String(projectKey).trim() : '';
    const effectiveProject =
      explicit ||
      String(this.config.defaultProjectKey || '').trim() ||
      (this._resolvedProjectNumericId > 0 ? String(this._resolvedProjectNumericId) : '');
    if (!effectiveProject) return null;
    const encodedTitle = encodeURIComponent(cleanTitle);
    const encodedProj = encodeURIComponent(effectiveProject);
    const { data } = await this.requestJson(`projects/${encodedProj}/wiki/${encodedTitle}.json?include=attachments`);
    const wp = data?.wiki_page;
    if (!wp) return null;
    const attachments = Array.isArray(wp.attachments)
      ? wp.attachments.map((att) => ({
          id: Number(att.id),
          filename: String(att.filename || ''),
          filesize: Number(att.filesize || 0),
          contentType: String(att.content_type || 'application/octet-stream'),
          createdOnUtc: String(att.created_on || ''),
          authorName: String(att.author?.name || ''),
          proxyDownloadUrl: `/api/redmine/attachments/${Number(att.id)}`,
        }))
      : [];
    return {
      pageTitle: String(wp.title || cleanTitle),
      version: Number(wp.version || 1),
      updatedOnUtc: String(wp.updated_on || ''),
      authorName: String(wp.author?.name || ''),
      rawTextile: String(wp.text || ''),
      attachments,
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
    try {
      const { data } = await this.requestJson('issues.json', {
        method: 'POST',
        jsonBody: { issue: issuePayload },
      });
      return data?.issue;
    } finally {
      this.invalidateCaches();
    }
  }

  async listMyTimeEntries(fromYmd, toYmd, { project = null } = {}) {
    this._ensureInstanceCacheBucket();
    const currentUser = await this.getCurrentUser();
    const params = new URLSearchParams({
      from: fromYmd,
      to: toYmd,
      user_id: 'me',
    });
    const { items, truncated } = await this.paginateAll(`time_entries.json?${params.toString()}`, 'time_entries', {
      pageSize: 100,
      maxPages: 20,
    });
    if (truncated) {
      throw new RedmineHttpError('工时分页记录超过 2000 条安全上限', {
        statusCode: 502,
        code: 'UPSTREAM_PAGINATION_OVERFLOW',
      });
    }

    let projectActivities = [];
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      projectActivities = this._projectMetaCache.get(this._projectCacheKey(project))?.value?.activities || [];
    }
    if (projectActivities.length === 0) {
      const defaultKey = this._resolvedProjectNumericId > 0
        ? this._projectCacheKey(this._resolvedProjectNumericId)
        : this.config.defaultProjectKey
          ? this._projectCacheKey(this.config.defaultProjectKey)
          : '';
      projectActivities = (defaultKey && this._projectMetaCache.get(defaultKey)?.value?.activities) || [];
    }
    const activityCatalog = projectActivities.length > 0 ? projectActivities : this._cachedGlobalActivities?.value || [];
    return items
      .filter((entry) => entry?.user?.id === currentUser.id)
      .map((entry) => ({
        id: Number(entry.id),
        spentOn: String(entry.spent_on || ''),
        issueId: Number(entry.issue?.id || 0),
        hours: Number(entry.hours || 0),
        activityId: Number(entry.activity?.id || 0),
        activityName: getActivityNameById(entry.activity?.id, entry.activity?.name, activityCatalog),
        comments: String(entry.comments || ''),
      }));
  }

  async createTimeEntry({ issueId, spentOn, hours, activityId, comments = '' }) {
    this.invalidateCaches();
    try {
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
    } finally {
      this.invalidateCaches();
    }
  }

  /**
   * Lists the current user's raw time entries (filtered strictly by `entry.user.id === currentUser.id`)
   * for closeout watermark capture and Step-1 timeout reconciliation.
   * Fails closed (`UPSTREAM_PAGINATION_OVERFLOW`) if upstream pagination truncates results so
   * watermark capture / reconciliation never misses entries silently.
   */
  async listMyTimeEntriesRaw({ issueId = null, fromYmd = '', toYmd = '', maxPages = 5 } = {}) {
    this._ensureInstanceCacheBucket();
    const currentUser = await this.getCurrentUser();
    const params = new URLSearchParams({ user_id: 'me', sort: 'id:desc' });
    if (issueId !== null && issueId !== undefined && issueId !== '') {
      const iid = Number(issueId);
      if (Number.isInteger(iid) && iid > 0) params.set('issue_id', String(iid));
    }
    if (fromYmd) params.set('from', String(fromYmd));
    if (toYmd) params.set('to', String(toYmd));
    const { items, truncated } = await this.paginateAll(`time_entries.json?${params.toString()}`, 'time_entries', {
      pageSize: 100,
      maxPages: Math.max(1, Math.min(10, Math.floor(Number(maxPages) || 5))),
    });
    if (truncated) {
      throw new RedmineHttpError('工时记录超过安全分页上限，无法保证水位采集或超时对账完整性', {
        statusCode: 502,
        code: 'UPSTREAM_PAGINATION_OVERFLOW',
      });
    }
    return items
      .filter((entry) => Number(entry?.user?.id) === currentUser.id)
      .map((entry) => ({
        id: Number(entry.id),
        userId: Number(entry.user?.id || currentUser.id),
        issueId: Number(entry.issue?.id || 0),
        spentOn: String(entry.spent_on || ''),
        activityId: Number(entry.activity?.id || 0),
        hours: Number(entry.hours || 0),
        comments: String(entry.comments || ''),
      }))
      .filter((entry) => Number.isInteger(entry.id) && entry.id > 0);
  }

  /**
   * Read-only period time-entry query for `v0.2.7` personal reconciliation & weekly report export.
   * - Resolves numeric `currentUser.id` via `GET /users/current.json` and passes explicit `user_id=<id>`
   *   so foreign team members' hours are excluded even on older Redmine versions.
   * - Auto-paginates beyond 100 entries (up to `maxPages * 100`, fail-closed on truncation).
   * - Preserves verbatim calendar `spent_on` (`YYYY-MM-DD`) and `project` metadata without timezone re-parsing.
   */
  async listMyPeriodTimeEntries(fromYmd, toYmd, { project = null, maxPages = 20 } = {}) {
    this._ensureInstanceCacheBucket();
    const currentUser = await this.getCurrentUser();
    const uid = Number(currentUser?.id || 0);
    if (!Number.isInteger(uid) || uid <= 0) {
      throw new RedmineHttpError('无法解析当前 Redmine 用户编号（user_id）', {
        statusCode: 502,
        code: 'INVALID_UPSTREAM_PAYLOAD',
      });
    }

    const params = new URLSearchParams({
      user_id: String(uid),
      from: String(fromYmd),
      to: String(toYmd),
    });

    let resolvedProjectFilter = null;
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      resolvedProjectFilter = await this.resolveProjectRef(project);
      if (resolvedProjectFilter?.ref) {
        params.set('project_id', String(resolvedProjectFilter.ref));
      }
    }

    const safeMaxPages = Math.max(1, Math.min(50, Math.floor(Number(maxPages) || 20)));
    const { items, truncated, pagesFetched, totalCount } = await this.paginateAll(
      `time_entries.json?${params.toString()}`,
      'time_entries',
      { pageSize: 100, maxPages: safeMaxPages }
    );
    if (truncated) {
      throw new RedmineHttpError(`周期工时记录超过 ${safeMaxPages * 100} 条安全分页上限，请缩短日期区间后重试`, {
        statusCode: 502,
        code: 'UPSTREAM_PAGINATION_OVERFLOW',
      });
    }

    const activityCatalog = this._cachedGlobalActivities?.value || [];
    const entries = items
      .filter((entry) => Number(entry?.user?.id) === uid)
      .filter((entry) => {
        if (!resolvedProjectFilter || !(resolvedProjectFilter.id > 0)) return true;
        return Number(entry?.project?.id) === resolvedProjectFilter.id;
      })
      .map((entry) => {
        const pid = Number(entry?.project?.id || 0);
        const projectActivities =
          (pid > 0 && this._projectMetaCache.get(this._projectCacheKey(pid))?.value?.activities) || activityCatalog;
        return {
          id: Number(entry.id),
          userId: uid,
          spentOn: String(entry.spent_on || '').trim(),
          projectId: pid,
          projectName: String(entry?.project?.name || (pid > 0 ? `项目 #${pid}` : '未归属项目')).trim(),
          issueId: Number(entry?.issue?.id || 0),
          activityId: Number(entry?.activity?.id || 0),
          activityName: getActivityNameById(entry?.activity?.id, entry?.activity?.name, projectActivities),
          hours: Number(entry?.hours || 0),
          comments: String(entry?.comments || ''),
        };
      })
      .filter((entry) => Number.isInteger(entry.id) && entry.id > 0);

    return {
      currentUser: {
        id: uid,
        name: String(currentUser.name || currentUser.login || `User #${uid}`).trim(),
        login: String(currentUser.login || '').trim(),
      },
      entries,
      pagesFetched,
      totalCount,
      projectFilter: resolvedProjectFilter,
    };
  }

  /**
   * Explicit compensation delete (`DELETE /time_entries/:id.json`) used ONLY when a user
   * double-confirms abandoning a partially completed closeout operation.
   */
  async deleteTimeEntry(timeEntryId) {
    const id = Number(timeEntryId);
    if (typeof timeEntryId === 'boolean' || !Number.isInteger(id) || id <= 0) {
      throw new RedmineHttpError(`非法的工时记录编号: ${String(timeEntryId)}`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    this.invalidateCaches();
    try {
      await this.requestJson(`time_entries/${id}.json`, { method: 'DELETE' });
      return { deleted: true, timeEntryId: id };
    } finally {
      this.invalidateCaches();
    }
  }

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
   * `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
   * Upgrades same-host reverse-proxy `http:` attachment URLs to `https:` (aligning `baseUrl.port`)
   * when `baseUrl` is `https:` and `quirks.upgradeSameHostAttachmentHttp` is enabled.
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

    if (contentUrl.username || contentUrl.password) {
      throw new RedmineHttpError('拒绝代理含内嵌凭据的附件地址', {
        statusCode: 502,
        code: 'ATTACHMENT_ORIGIN_MISMATCH',
      });
    }

    const allowHttpUpgrade = this.profile?.quirks?.upgradeSameHostAttachmentHttp !== false;
    if (
      allowHttpUpgrade &&
      this.baseParsed.protocol === 'https:' &&
      contentUrl.protocol === 'http:' &&
      contentUrl.hostname.toLowerCase() === this.baseParsed.hostname.toLowerCase() &&
      (contentUrl.port === '' || contentUrl.port === '80' || (this.baseParsed.port && contentUrl.port === this.baseParsed.port))
    ) {
      contentUrl.protocol = 'https:';
      contentUrl.port = this.baseParsed.port;
    }

    const rawPathPortion = String(att.content_url).split(/[?#]/, 1)[0];
    if (
      contentUrl.origin !== this.baseParsed.origin ||
      !contentUrl.pathname.startsWith(this.baseParsed.pathname) ||
      /%2f|%5c|%00|%2e%2e|%2e\.|\.%2e/i.test(rawPathPortion) ||
      /%2f|%5c|%00|%2e%2e|%2e\.|\.%2e/i.test(contentUrl.pathname)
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
    const upstreamMime =
      typeof att.content_type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(att.content_type)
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

  /**
   * Direct structured or subject-contains search (`GET /issues.json`, bounded `limit <= 50`).
   */
  async searchIssuesStructured({
    project = null,
    query = '',
    statusId = 'open',
    versionId = null,
    assigneeId = null,
    trackerId = null,
    limit = 20,
  } = {}) {
    this._ensureInstanceCacheBucket();
    const effectiveLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));
    const params = new URLSearchParams();
    params.set('limit', String(effectiveLimit));
    params.set('sort', 'updated_on:desc');
    params.set('status_id', String(statusId || 'open'));

    let resolvedProject = null;
    const hasProject =
      project !== undefined && project !== null && (typeof project !== 'string' || project.trim() !== '');
    if (hasProject) {
      resolvedProject = await this.resolveProjectRef(project);
      params.set('project_id', resolvedProject.id > 0 ? String(resolvedProject.id) : resolvedProject.ref);
    }

    if (versionId !== null && versionId !== undefined && versionId !== '') {
      const vid = Number(versionId);
      if (Number.isInteger(vid) && vid > 0) params.set('fixed_version_id', String(vid));
    }
    if (trackerId !== null && trackerId !== undefined && trackerId !== '') {
      const tid = Number(trackerId);
      if (Number.isInteger(tid) && tid > 0) params.set('tracker_id', String(tid));
    }
    if (assigneeId === 'me') {
      params.set('assigned_to_id', 'me');
    } else if (assigneeId !== null && assigneeId !== undefined && assigneeId !== '') {
      const aid = Number(assigneeId);
      if (Number.isInteger(aid) && aid > 0) params.set('assigned_to_id', String(aid));
    }

    const trimmedQuery = typeof query === 'string' ? query.trim() : '';
    if (trimmedQuery) {
      params.append('f[]', 'subject');
      params.set('op[subject]', '~');
      params.append('v[subject][]', trimmedQuery);
    }

    const { data } = await this.requestJson(`issues.json?${params.toString()}`);
    const rawIssues = Array.isArray(data?.issues) ? data.issues.slice(0, effectiveLimit) : [];
    for (const raw of rawIssues) {
      if (raw?.author) this.rememberUser(raw.author);
      if (raw?.assigned_to) this.rememberUser(raw.assigned_to);
      if (Array.isArray(raw?.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
    }
    const totalCount = typeof data?.total_count === 'number' ? data.total_count : rawIssues.length;
    return {
      rawIssues,
      totalCount,
      truncated: totalCount > rawIssues.length,
      resolvedProject,
    };
  }

  /**
   * Phase-1 bounded full-text search via Redmine Search API:
   * - When `project` is specified: `GET /projects/:project/search.json?issues=1&q=...`
   * - When `project` is omitted: `GET /search.json?issues=1&q=...`
   * Adds `open_issues=1` when `openOnly` is true and caps candidate IDs at `maxCandidates` (<= 50).
   */
  async searchIssueIdsFulltext({ project = null, query = '', openOnly = false, maxCandidates = 50 } = {}) {
    this._ensureInstanceCacheBucket();
    const trimmedQuery = typeof query === 'string' ? query.trim() : '';
    if (!trimmedQuery) {
      throw new RedmineHttpError('全文检索关键词不能为空', { statusCode: 400, code: 'INVALID_PARAMS' });
    }
    const cap = Math.min(50, Math.max(1, Math.floor(Number(maxCandidates) || 50)));
    const params = new URLSearchParams();
    params.set('issues', '1');
    params.set('q', trimmedQuery);
    params.set('limit', String(cap));
    if (openOnly) {
      params.set('open_issues', '1');
    }

    let resolvedProject = null;
    let relPath = `search.json?${params.toString()}`;
    const hasProject =
      project !== undefined && project !== null && (typeof project !== 'string' || project.trim() !== '');
    if (hasProject) {
      resolvedProject = await this.resolveProjectRef(project);
      const seg = encodeURIComponent(resolvedProject.id > 0 ? String(resolvedProject.id) : resolvedProject.ref);
      relPath = `projects/${seg}/search.json?${params.toString()}`;
    }

    const { data } = await this.requestJson(relPath);
    const rawResults = Array.isArray(data?.results) ? data.results : [];
    const seen = new Set();
    const issueIds = [];
    for (const item of rawResults) {
      if (!item || typeof item !== 'object') continue;
      if (item.type && !String(item.type).toLowerCase().startsWith('issue')) continue;
      const id = Number(item.id);
      if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
        seen.add(id);
        issueIds.push(id);
        if (issueIds.length >= cap) break;
      }
    }
    const hasTotalCount = typeof data?.total_count === 'number';
    const totalCount = hasTotalCount ? data.total_count : rawResults.length;
    const candidateWindowTruncated = hasTotalCount
      ? data.total_count > rawResults.length || data.total_count > cap || rawResults.length > cap
      : rawResults.length >= cap;
    return {
      issueIds,
      totalCount,
      candidateWindowLimit: cap,
      candidateWindowTruncated,
      resolvedProject,
    };
  }

  /**
   * Phase-2 bounded batch hydration for full-text candidate IDs via `paginateAll`,
   * preserving adapter layer separation, page-size cap resilience, and user/field discovery.
   */
  async fetchIssuesByIdsWithStatus(issueIds, { statusId = '*', maxPages = 3 } = {}) {
    this._ensureInstanceCacheBucket();
    const uniqueIds = [...new Set((Array.isArray(issueIds) ? issueIds : []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
    if (uniqueIds.length === 0) return [];

    const params = new URLSearchParams();
    params.set('issue_id', uniqueIds.join(','));
    params.set('status_id', String(statusId || '*'));
    const { items } = await this.paginateAll(`issues.json?${params.toString()}`, 'issues', {
      pageSize: 100,
      maxPages: Math.max(1, Math.min(5, Math.floor(Number(maxPages) || 3))),
    });
    for (const raw of items) {
      if (raw?.author) this.rememberUser(raw.author);
      if (raw?.assigned_to) this.rememberUser(raw.assigned_to);
      if (Array.isArray(raw?.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
    }
    return items;
  }

  /**
   * Strictly bounded single-page query (`limit <= 100`, NEVER paginates beyond 1 page)
   * of recently updated open issues assigned to the current user, used for client-side
   * branch matching when `branchFieldId` is not server-filterable (`filterable: false | 'unknown'`).
   */
  async listBoundedOpenAssignedIssues({ project = null, limit = 100 } = {}) {
    this._ensureInstanceCacheBucket();
    const effectiveLimit = Math.min(100, Math.max(1, Math.floor(Number(limit) || 100)));
    const params = new URLSearchParams({
      assigned_to_id: 'me',
      status_id: 'open',
      sort: 'updated_on:desc',
      limit: String(effectiveLimit),
    });
    const hasProject =
      project !== undefined && project !== null && (typeof project !== 'string' || project.trim() !== '');
    if (hasProject) {
      const resolved = await this.resolveProjectRef(project);
      params.set('project_id', resolved.id > 0 ? String(resolved.id) : resolved.ref);
    } else if (this.config.projectConfigured) {
      const resolved = await this.resolveProjectRef(null);
      if (resolved.id > 0 || resolved.ref) {
        params.set('project_id', resolved.id > 0 ? String(resolved.id) : resolved.ref);
      }
    }
    const { data } = await this.requestJson(`issues.json?${params.toString()}`);
    const rawIssues = Array.isArray(data?.issues) ? data.issues.slice(0, effectiveLimit) : [];
    for (const raw of rawIssues) {
      if (raw?.author) this.rememberUser(raw.author);
      if (raw?.assigned_to) this.rememberUser(raw.assigned_to);
      if (Array.isArray(raw?.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
    }
    const totalCount = typeof data?.total_count === 'number' ? data.total_count : rawIssues.length;
    return {
      rawIssues,
      totalCount,
      scanLimit: effectiveLimit,
      scanTruncated: totalCount > rawIssues.length,
    };
  }

  /**
   * Bounded server-filtered lookup by a confirmed-filterable (`filterable: true`) custom field.
   */
  async searchOpenIssuesByCustomField({ project = null, fieldId, value, limit = 20 } = {}) {
    this._ensureInstanceCacheBucket();
    const fid = Number(fieldId);
    const val = String(value ?? '').trim();
    if (!Number.isInteger(fid) || fid <= 0 || !val) return [];
    const effectiveLimit = Math.min(50, Math.max(1, Math.floor(Number(limit) || 20)));
    const params = new URLSearchParams({
      status_id: 'open',
      sort: 'updated_on:desc',
      limit: String(effectiveLimit),
    });
    params.set(customFieldKey(fid), val);
    const hasProject =
      project !== undefined && project !== null && (typeof project !== 'string' || project.trim() !== '');
    if (hasProject) {
      const resolved = await this.resolveProjectRef(project);
      params.set('project_id', resolved.id > 0 ? String(resolved.id) : resolved.ref);
    } else if (this.config.projectConfigured) {
      const resolved = await this.resolveProjectRef(null);
      if (resolved.id > 0 || resolved.ref) {
        params.set('project_id', resolved.id > 0 ? String(resolved.id) : resolved.ref);
      }
    }
    const { data } = await this.requestJson(`issues.json?${params.toString()}`);
    const rawIssues = Array.isArray(data?.issues) ? data.issues.slice(0, effectiveLimit) : [];
    for (const raw of rawIssues) {
      if (raw?.author) this.rememberUser(raw.author);
      if (raw?.assigned_to) this.rememberUser(raw.assigned_to);
      if (Array.isArray(raw?.custom_fields)) this.rememberCustomFieldMeta(raw.custom_fields);
    }
    return rawIssues;
  }
}

export { isIssueStatusResolvedOrClosed };
