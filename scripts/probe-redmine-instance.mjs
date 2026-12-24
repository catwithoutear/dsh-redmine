#!/usr/bin/env node
/**
 * Generic Read-Only & Auto-Redacting Redmine Instance Probe (`scripts/probe-redmine-instance.mjs`)
 *
 * Probes any Redmine 4.2-6.x instance (including non-admin accounts and sub-URI deployments)
 * using strictly read-only HTTP GET requests and outputs a capability report + `schemaVersion: 2` Profile JSON.
 *
 * Usage:
 *   REDMINE_BASE_URL="https://redmine.example.com/" REDMINE_API_KEY="your_key" \
 *     node scripts/probe-redmine-instance.mjs --project <id-or-identifier> [--emit-profile] [--redact]
 *   node scripts/probe-redmine-instance.mjs --self-test
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { customFieldKey, formatDateInTimezone } from '../src/constants.js';
import { PROFILE_SCHEMA_VERSION, validateAndNormalizeProfile } from '../src/profile.js';

function parseArgs(argv) {
  const opts = {
    baseUrl: process.env.REDMINE_BASE_URL || '',
    apiKey: process.env.REDMINE_API_KEY || '',
    project: process.env.REDMINE_PROJECT || process.env.REDMINE_DEFAULT_PROJECT_ID || '',
    envFile: null,
    probeIssueId: process.env.PROBE_ISSUE_ID ? Number(process.env.PROBE_ISSUE_ID) : null,
    emitProfile: false,
    redact: false,
    selfTest: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--self-test') opts.selfTest = true;
    else if (a === '--emit-profile') opts.emitProfile = true;
    else if (a === '--redact') opts.redact = true;
    else if (a === '--env-file' && argv[i + 1]) opts.envFile = argv[++i];
    else if (a === '--base-url' && argv[i + 1]) opts.baseUrl = argv[++i];
    else if (a === '--api-key' && argv[i + 1]) opts.apiKey = argv[++i];
    else if (a === '--project' && argv[i + 1]) opts.project = argv[++i];
    else if (a === '--issue-id' && argv[i + 1]) opts.probeIssueId = Number(argv[++i]);
  }
  return opts;
}

function loadDotEnvIfPresent(explicitPath) {
  const candidates = explicitPath
    ? [explicitPath]
    : [path.resolve(process.cwd(), '.env'), path.resolve(process.cwd(), '..', '.env')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const content = fs.readFileSync(file, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || !line.includes('=')) continue;
      const eqIdx = line.indexOf('=');
      const key = line.slice(0, eqIdx).trim();
      let val = line.slice(eqIdx + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) {
        process.env[key] = val;
      }
    }
    return path.basename(file);
  }
  return null;
}

function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Missing Redmine base URL (--base-url or REDMINE_BASE_URL)');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }
  parsed.search = '';
  parsed.hash = '';
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
  return parsed.toString();
}

/**
 * Strictly read-only HTTP GET transport with timeout and response cap.
 */
function safeGetJson(baseUrl, relativePath, apiKey, { allowInsecureTls = false, timeoutMs = 10_000 } = {}) {
  if (relativePath.startsWith('/')) {
    throw new Error(`Relative path must not start with '/' to preserve sub-URI: ${relativePath}`);
  }
  const targetUrl = new URL(relativePath, baseUrl);
  const transport = targetUrl.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = transport.request(
      targetUrl,
      {
        method: 'GET',
        timeout: timeoutMs,
        rejectUnauthorized: !allowInsecureTls,
        headers: {
          'X-Redmine-API-Key': apiKey,
          Accept: 'application/json',
          'User-Agent': 'dsh-redmine-probe/2.0 (read-only)',
        },
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        const maxBytes = 5 * 1024 * 1024;
        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes <= maxBytes) chunks.push(chunk);
          else req.destroy(new Error('Response exceeded 5MB cap'));
        });
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let json = null;
          let parseOk = false;
          try {
            json = rawText ? JSON.parse(rawText) : null;
            parseOk = true;
          } catch {
            parseOk = false;
          }
          resolve({
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300 && parseOk,
            status: res.statusCode || 0,
            parseOk,
            json,
          });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Timeout after ${timeoutMs}ms`)));
    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 0,
        parseOk: false,
        errorMessage: String(err?.message || 'Request failed'),
        json: null,
      });
    });
    req.end();
  });
}

function scrubOutputString(serialized, sensitiveTokens = []) {
  let out = String(serialized || '');
  for (const tok of sensitiveTokens) {
    if (!tok || String(tok).length < 4) continue;
    out = out.split(String(tok)).join('[REDACTED]');
  }
  try {
    const user = os.userInfo().username;
    if (user && user.length >= 2) {
      out = out.split(`/${user}/`).join('/[USER]/');
      out = out.split(`\\${user}\\`).join('\\[USER]\\');
    }
  } catch {
    // ignore
  }
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
  return out;
}

/**
 * Infers custom field format from sampled issue values when admin `/custom_fields.json` returns 403.
 */
export function inferFieldFormatFromSamples(samples) {
  const nonEmpty = samples.filter((v) => v !== null && v !== undefined && v !== '');
  if (nonEmpty.length === 0) return { format: 'string', multiple: false };

  const anyArray = nonEmpty.some((v) => Array.isArray(v));
  const flat = nonEmpty
    .flatMap((v) => (Array.isArray(v) ? v : [v]))
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);

  if (flat.length === 0) return { format: 'string', multiple: anyArray };
  if (flat.every((v) => /^\d{4}-\d{2}-\d{2}$/.test(v))) {
    return { format: 'date', multiple: anyArray };
  }
  if (flat.every((v) => v === '0' || v === '1')) {
    return { format: 'bool', multiple: anyArray };
  }
  if (flat.every((v) => /^\d+$/.test(v))) {
    return { format: anyArray ? 'user' : 'int', multiple: anyArray };
  }
  return { format: 'string', multiple: anyArray };
}

/**
 * Selects a type-safe query sentinel for `cf_<id>` filterability probing so typed fields (`int`/`user`/`date`/`bool`)
 * avoid spurious HTTP 422 rejections whenever possible.
 */
export function buildFilterProbeSentinel(format) {
  const f = String(format || 'string').toLowerCase();
  if (f === 'user' || f === 'int' || f === 'version') return '999999999';
  if (f === 'float') return '999999999.5';
  if (f === 'date') return '1900-01-01';
  if (f === 'bool') return '1';
  return '__dsh_probe_sentinel_9f8e7d__';
}

/**
 * Infers instance text formatting (`textile` | `markdown` | `auto`) from sampled issue descriptions.
 */
export function inferTextFormattingFromDescriptions(descriptions) {
  let textileScore = 0;
  let markdownScore = 0;
  for (const raw of descriptions || []) {
    const s = String(raw || '');
    if (!s.trim()) continue;
    if (/^h[1-6]\.\s+/m.test(s) || /^bq\.\s+/m.test(s) || /\{\{collapse/i.test(s) || /![{<>=][^!\n]+!/m.test(s)) {
      textileScore += 2;
    }
    if (/^#{1,6}\s+\S/m.test(s) || /^```/m.test(s) || /!\[[^\]]*\]\([^)]+\)/.test(s) || /\[[^\]]+\]\(https?:\/\//.test(s)) {
      markdownScore += 2;
    }
  }
  if (textileScore > markdownScore && textileScore >= 2) return 'textile';
  if (markdownScore > textileScore && markdownScore >= 2) return 'markdown';
  return 'auto';
}

/**
 * Probes whether a custom field is configured as "Used as a filter" on Redmine:
 * - Always passes `status_id=*`.
 * - HTTP 422 -> `'unknown'` (NEVER misclassified as `false`!).
 * - HTTP 200 with `filteredTotal < baselineTotal` -> `true`.
 * - HTTP 200 with `filteredTotal === baselineTotal` (when `baselineTotal > 0`) -> `false` (silently ignored).
 */
export async function probeCustomFieldFilterable({
  baseUrl,
  apiKey,
  projectRef,
  fieldId,
  format,
  baselineTotal,
  allowInsecureTls = false,
}) {
  if (!Number.isFinite(baselineTotal) || baselineTotal <= 0) {
    return { filterable: 'unknown', httpStatus: 200, reason: 'empty_baseline' };
  }
  const key = customFieldKey(fieldId);
  const sentinel = buildFilterProbeSentinel(format);
  const qs = new URLSearchParams({
    project_id: String(projectRef),
    status_id: '*',
    limit: '1',
    [key]: sentinel,
  });
  const res = await safeGetJson(baseUrl, `issues.json?${qs.toString()}`, apiKey, { allowInsecureTls });
  if (res.status === 422) {
    return { filterable: 'unknown', httpStatus: 422, reason: 'validation_rejected_sentinel' };
  }
  if (!res.ok || typeof res.json?.total_count !== 'number') {
    return { filterable: 'unknown', httpStatus: res.status, reason: 'probe_failed' };
  }
  const filteredTotal = res.json.total_count;
  if (filteredTotal < baselineTotal) {
    return { filterable: true, httpStatus: 200, filteredTotal };
  }
  // For `bool` fields where every issue happened to be '1', probe opposite '0' as differential check
  if (String(format || '').toLowerCase() === 'bool' && sentinel === '1') {
    const qs0 = new URLSearchParams({
      project_id: String(projectRef),
      status_id: '*',
      limit: '1',
      [key]: '0',
    });
    const res0 = await safeGetJson(baseUrl, `issues.json?${qs0.toString()}`, apiKey, { allowInsecureTls });
    if (res0.status === 422) return { filterable: 'unknown', httpStatus: 422, reason: 'validation_rejected_sentinel' };
    if (res0.ok && typeof res0.json?.total_count === 'number' && res0.json.total_count < baselineTotal) {
      return { filterable: true, httpStatus: 200, filteredTotal: res0.json.total_count };
    }
  }
  return { filterable: false, httpStatus: 200, filteredTotal };
}

export async function runInstanceProbe({
  baseUrl,
  apiKey,
  project = '',
  probeIssueId = null,
  allowInsecureTls = false,
  redact = false,
}) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const parsedBase = new URL(normalizedBase);
  const sensitiveBag = [apiKey, apiKey.slice(0, 8), apiKey.slice(-8)].filter((s) => s && s.length >= 4);

  // 1. Auth & current user
  const userRes = await safeGetJson(normalizedBase, 'users/current.json', apiKey, { allowInsecureTls });
  const currentUser = userRes.json?.user || null;
  if (currentUser?.api_key) sensitiveBag.push(currentUser.api_key);
  if (currentUser?.mail) sensitiveBag.push(currentUser.mail);

  // 2. Resolve target project (explicit `--project` or first accessible project from GET /projects.json)
  let targetProjectRef = String(project || '').trim();
  let discoveredProjectsCount = 0;
  if (!targetProjectRef) {
    const listRes = await safeGetJson(normalizedBase, 'projects.json?limit=20', apiKey, { allowInsecureTls });
    const projList = Array.isArray(listRes.json?.projects) ? listRes.json.projects : [];
    discoveredProjectsCount = projList.length;
    if (projList.length > 0) {
      targetProjectRef = String(projList[0].identifier || projList[0].id);
    }
  }

  // 3. Project-scoped dynamic discovery
  let projectMeta = null;
  if (targetProjectRef) {
    const pRes = await safeGetJson(
      normalizedBase,
      `projects/${encodeURIComponent(targetProjectRef)}.json?include=trackers,time_entry_activities,enabled_modules,issue_custom_fields`,
      apiKey,
      { allowInsecureTls }
    );
    if (pRes.ok && pRes.json?.project) {
      projectMeta = pRes.json.project;
    }
  }
  const resolvedProjectId = Number(projectMeta?.id || (Number.isInteger(Number(targetProjectRef)) ? Number(targetProjectRef) : 0));
  const projectParam = resolvedProjectId > 0 ? String(resolvedProjectId) : targetProjectRef;

  // 4. Optional admin `/custom_fields.json` probe (graceful 403 degradation for non-admin accounts)
  const adminCfRes = await safeGetJson(normalizedBase, 'custom_fields.json', apiKey, { allowInsecureTls });
  const adminCustomFieldsById = new Map();
  if (adminCfRes.ok && Array.isArray(adminCfRes.json?.custom_fields)) {
    for (const cf of adminCfRes.json.custom_fields) {
      const id = Number(cf?.id);
      if (Number.isInteger(id) && id > 0) {
        adminCustomFieldsById.set(id, {
          id,
          name: String(cf.name || '').trim(),
          format: String(cf.field_format || 'string').trim(),
          multiple: Boolean(cf.multiple),
          options: Array.isArray(cf.possible_values)
            ? cf.possible_values.map((pv) => String(typeof pv === 'object' ? pv?.value ?? pv?.label ?? '' : pv)).filter(Boolean)
            : undefined,
          isFilter: typeof cf.is_filter === 'boolean' ? cf.is_filter : undefined,
        });
      }
    }
  }

  // 5. Sample recent 10 issues (with `status_id=*`) to infer custom field shapes, baseline total_count, and textFormatting
  const sampleRes = projectParam
    ? await safeGetJson(
        normalizedBase,
        `issues.json?project_id=${encodeURIComponent(projectParam)}&status_id=*&limit=10&sort=updated_on:desc`,
        apiKey,
        { allowInsecureTls }
      )
    : { ok: false, status: 0, json: null };
  const sampledIssues = Array.isArray(sampleRes.json?.issues) ? sampleRes.json.issues : [];
  const baselineTotal = typeof sampleRes.json?.total_count === 'number' ? sampleRes.json.total_count : sampledIssues.length;

  const samplesByFieldId = new Map();
  const fieldNameById = new Map();
  for (const cf of Array.isArray(projectMeta?.issue_custom_fields) ? projectMeta.issue_custom_fields : []) {
    const id = Number(cf?.id);
    if (Number.isInteger(id) && id > 0 && cf?.name) {
      fieldNameById.set(id, String(cf.name).trim());
    }
  }
  for (const iss of sampledIssues) {
    for (const cf of Array.isArray(iss.custom_fields) ? iss.custom_fields : []) {
      const id = Number(cf?.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (cf.name && !fieldNameById.has(id)) fieldNameById.set(id, String(cf.name).trim());
      if (!samplesByFieldId.has(id)) samplesByFieldId.set(id, []);
      samplesByFieldId.get(id).push(cf.value);
    }
  }

  const allFieldIds = [...new Set([...fieldNameById.keys(), ...samplesByFieldId.keys()])].sort((a, b) => a - b);
  const fieldMeta = [];
  const filterabilityProbes = [];

  for (const id of allFieldIds) {
    const adminMeta = adminCustomFieldsById.get(id);
    const inferred = inferFieldFormatFromSamples(samplesByFieldId.get(id) || []);
    const format = adminMeta?.format || inferred.format;
    const multiple = adminMeta ? adminMeta.multiple : inferred.multiple;
    const rawName = adminMeta?.name || fieldNameById.get(id) || '';

    let filterable = 'unknown';
    if (adminMeta && typeof adminMeta.isFilter === 'boolean') {
      filterable = adminMeta.isFilter;
    } else if (projectParam) {
      const probeRes = await probeCustomFieldFilterable({
        baseUrl: normalizedBase,
        apiKey,
        projectRef: projectParam,
        fieldId: id,
        format,
        baselineTotal,
        allowInsecureTls,
      });
      filterable = probeRes.filterable;
      filterabilityProbes.push({ id, format, ...probeRes });
    }

    const entry = {
      id,
      ...(!redact && rawName ? { expectedName: rawName } : {}),
      format,
      multiple,
      ...(!redact && adminMeta?.options && adminMeta.options.length > 0 ? { options: adminMeta.options } : {}),
      filterable,
    };
    fieldMeta.push(entry);
  }

  // 6. Probe issue detail (`allowed_statuses` strict key presence) and batch `include=children` quirk
  const detailIssueId = probeIssueId || sampledIssues[0]?.id || null;
  let supportsAllowedStatuses = false;
  let allowedStatusesIsEmptyArray = false;
  let detailHasLockVersion = false;
  if (detailIssueId) {
    const dRes = await safeGetJson(
      normalizedBase,
      `issues/${detailIssueId}.json?include=journals,children,attachments,relations,allowed_statuses`,
      apiKey,
      { allowInsecureTls }
    );
    const iss = dRes.json?.issue;
    if (iss && typeof iss === 'object') {
      supportsAllowedStatuses =
        Object.prototype.hasOwnProperty.call(iss, 'allowed_statuses') && Array.isArray(iss.allowed_statuses);
      allowedStatusesIsEmptyArray = supportsAllowedStatuses && iss.allowed_statuses.length === 0;
      detailHasLockVersion = Object.prototype.hasOwnProperty.call(iss, 'lock_version');
    }
  }

  let batchQueryHonorsIncludeChildren = false;
  if (sampledIssues.length > 0) {
    const sampleIds = sampledIssues.slice(0, 3).map((x) => x.id).join(',');
    const batchRes = await safeGetJson(
      normalizedBase,
      `issues.json?issue_id=${sampleIds}&status_id=*&include=children,relations`,
      apiKey,
      { allowInsecureTls }
    );
    const batchItems = Array.isArray(batchRes.json?.issues) ? batchRes.json.issues : [];
    batchQueryHonorsIncludeChildren = batchItems.some((x) => Array.isArray(x?.children));
  }

  // 7. Probe time_entries `user_id=me`
  const todayYmd = formatDateInTimezone(Date.now());
  const fromYmd = formatDateInTimezone(Date.now() - 14 * 86_400_000);
  const teRes = await safeGetJson(
    normalizedBase,
    `time_entries.json?user_id=me&from=${fromYmd}&to=${todayYmd}&limit=20`,
    apiKey,
    { allowInsecureTls }
  );
  const teList = Array.isArray(teRes.json?.time_entries) ? teRes.json.time_entries : [];
  const foreignInUserIdMe = currentUser
    ? teList.filter((e) => e?.user?.id && e.user.id !== currentUser.id).length
    : 0;

  // 8. Infer textFormatting & build `schemaVersion: 2` Profile JSON
  const inferredTextFormatting = inferTextFormattingFromDescriptions(sampledIssues.map((x) => x.description || ''));
  const suggestedProfile = {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    name: redact ? 'redacted-redmine-profile' : `${projectMeta?.identifier || 'redmine'}-profile`,
    ...(!redact ? { instanceBaseUrl: normalizedBase } : {}),
    textFormatting: inferredTextFormatting,
    timezone: '',
    fieldMapping: {
      branchFieldId: null,
      multiAssigneeFieldId: null,
    },
    fieldMeta,
    transitionRequiredFields: [],
    subissueTemplates: [],
    containerIssues: [],
    projectOverrides: [],
    quirks: {
      batchQueryHonorsIncludeChildren,
      upgradeSameHostAttachmentHttp: parsedBase.protocol === 'https:',
    },
  };

  const validated = validateAndNormalizeProfile(suggestedProfile);
  if (!validated.ok) {
    throw new Error(`Generated profile failed self-validation: ${validated.errors.join('; ')}`);
  }

  const report = {
    probeVersion: '2.0.0',
    redacted: Boolean(redact),
    endpointShape: {
      protocol: parsedBase.protocol,
      pathnamePreserved: parsedBase.pathname,
      tlsVerifyEnabled: !allowInsecureTls,
    },
    authCurrentUser: {
      httpStatus: userRes.status,
      authenticated: Boolean(userRes.ok && currentUser?.id),
    },
    projectDiscovery: {
      discoveredProjectsCount,
      projectId: resolvedProjectId,
      projectName: redact ? '[REDACTED]' : String(projectMeta?.name || ''),
      trackersCount: Array.isArray(projectMeta?.trackers) ? projectMeta.trackers.length : 0,
      activitiesCount: Array.isArray(projectMeta?.time_entry_activities) ? projectMeta.time_entry_activities.length : 0,
      enabledModules: Array.isArray(projectMeta?.enabled_modules)
        ? projectMeta.enabled_modules.map((m) => (typeof m === 'string' ? m : String(m?.name || ''))).filter(Boolean)
        : null,
      issueCustomFieldsCount: Array.isArray(projectMeta?.issue_custom_fields)
        ? projectMeta.issue_custom_fields.length
        : 0,
    },
    adminCustomFieldsProbe: {
      httpStatus: adminCfRes.status,
      degradedToNonAdmin: adminCfRes.status === 403,
    },
    workflowAndQuirks: {
      supportsAllowedStatuses,
      allowedStatusesIsEmptyArray,
      detailHasLockVersion,
      batchQueryHonorsIncludeChildren,
      inferredTextFormatting,
    },
    timeEntriesCheck: {
      httpStatus: teRes.status,
      myQueryReturnedCount: teList.length,
      foreignEntriesInUserIdMeQuery: foreignInUserIdMe,
      serverNativelyHonorsUserIdMe: teRes.ok && foreignInUserIdMe === 0,
    },
    filterabilityProbes,
    suggestedProfile,
  };

  return { report, suggestedProfile, sensitiveBag };
}

/**
 * Offline self-test exercising non-admin 403 degradation, `allowed_statuses: []`,
 * type-aware `cf` filterability (`true` / `false` / `unknown` on 422), text formatting inference,
 * Profile v2 validation, and `--redact` zero-leak scrubbing.
 */
async function runSelfTest() {
  const fakeSecretKey = 'probe_selftest_secret_key_99887766';
  const fakeEmail = 'dev.user@example.com';

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const sendJsonRes = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'GET') {
      sendJsonRes(405, { error: 'Method not allowed' });
      return;
    }

    if (u.pathname === '/redmine/users/current.json') {
      sendJsonRes(200, { user: { id: 10, login: 'dev_user', mail: fakeEmail, api_key: fakeSecretKey } });
      return;
    }
    if (u.pathname === '/redmine/projects/demo-app.json') {
      sendJsonRes(200, {
        project: {
          id: 42,
          identifier: 'demo-app',
          name: 'Confidential Demo Project',
          trackers: [
            { id: 1, name: 'Bug' },
            { id: 2, name: 'Feature' },
          ],
          time_entry_activities: [
            { id: 9, name: 'Development' },
            { id: 10, name: 'Testing' },
          ],
          enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }],
          issue_custom_fields: [
            { id: 11, name: 'Branch' },
            { id: 12, name: 'Co-Assignees' },
            { id: 13, name: 'Strict Code' },
          ],
        },
      });
      return;
    }
    if (u.pathname === '/redmine/custom_fields.json') {
      sendJsonRes(403, { errors: ['Admin privileges required'] });
      return;
    }
    if (u.pathname === '/redmine/issues.json') {
      const sp = u.searchParams;
      // Field 11: filterable === true (returns 0 for sentinel)
      if (sp.has(customFieldKey(11))) {
        sendJsonRes(200, { issues: [], total_count: 0, offset: 0, limit: 1 });
        return;
      }
      // Field 12: filterable === false (silently ignored, returns full total_count 2)
      if (sp.has(customFieldKey(12))) {
        sendJsonRes(200, { issues: [{ id: 1001 }], total_count: 2, offset: 0, limit: 1 });
        return;
      }
      // Field 13: HTTP 422 on sentinel -> MUST classify as 'unknown', NEVER 'false'!
      if (sp.has(customFieldKey(13))) {
        sendJsonRes(422, { errors: ['Strict Code is invalid'] });
        return;
      }
      sendJsonRes(200, {
        issues: [
          {
            id: 1001,
            subject: 'Sample issue 1',
            description: '# Overview\n\n```js\nconsole.log(1);\n```\n',
            custom_fields: [
              { id: 11, name: 'Branch', value: 'feat/demo' },
              { id: 12, name: 'Co-Assignees', multiple: true, value: ['10', '11'] },
              { id: 13, name: 'Strict Code', value: 'A-01' },
            ],
          },
          {
            id: 1002,
            subject: 'Sample issue 2',
            description: '## Details\n\n![shot](shot.png)\n',
            custom_fields: [{ id: 11, name: 'Branch', value: 'fix/demo' }],
          },
        ],
        total_count: 2,
        offset: 0,
        limit: 10,
      });
      return;
    }
    if (u.pathname === '/redmine/issues/1001.json') {
      // Redmine 5.0+ explicit empty allowed_statuses array
      sendJsonRes(200, {
        issue: {
          id: 1001,
          subject: 'Sample issue 1',
          allowed_statuses: [],
        },
      });
      return;
    }
    if (u.pathname === '/redmine/time_entries.json') {
      sendJsonRes(200, {
        time_entries: [{ id: 501, user: { id: 10 }, hours: 2.0, spent_on: '2026-12-24' }],
        total_count: 1,
      });
      return;
    }
    sendJsonRes(404, {});
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const baseUrl = `http://127.0.0.1:${port}/redmine/`;
    const { report, suggestedProfile, sensitiveBag } = await runInstanceProbe({
      baseUrl,
      apiKey: fakeSecretKey,
      project: 'demo-app',
      redact: true,
    });
    const serialized = scrubOutputString(JSON.stringify(report, null, 2), sensitiveBag);

    if (serialized.includes(fakeSecretKey) || serialized.includes(fakeEmail)) {
      throw new Error('Self-test failed: secret or email leaked into probe output');
    }
    if (serialized.includes('Confidential Demo Project') || serialized.includes('Co-Assignees')) {
      throw new Error('Self-test failed: --redact leaked project name or field name');
    }
    if (report.adminCustomFieldsProbe.degradedToNonAdmin !== true) {
      throw new Error('Self-test failed: expected non-admin 403 degradation');
    }
    if (!report.workflowAndQuirks.supportsAllowedStatuses || !report.workflowAndQuirks.allowedStatusesIsEmptyArray) {
      throw new Error('Self-test failed: expected strict empty allowed_statuses detection');
    }
    if (report.workflowAndQuirks.inferredTextFormatting !== 'markdown') {
      throw new Error(`Self-test failed: expected markdown inference, got ${report.workflowAndQuirks.inferredTextFormatting}`);
    }
    const fmById = new Map(suggestedProfile.fieldMeta.map((f) => [f.id, f]));
    if (fmById.get(11)?.filterable !== true) throw new Error('Self-test failed: field 11 filterable must be true');
    if (fmById.get(12)?.filterable !== false) throw new Error('Self-test failed: field 12 filterable must be false');
    if (fmById.get(13)?.filterable !== 'unknown') throw new Error('Self-test failed: field 13 422 must be unknown');
    if (suggestedProfile.instanceBaseUrl !== undefined) {
      throw new Error('Self-test failed: --redact must omit instanceBaseUrl from suggestedProfile');
    }
    console.log(serialized);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.selfTest) {
    await runSelfTest();
    return;
  }
  loadDotEnvIfPresent(opts.envFile);
  const baseUrl = opts.baseUrl || process.env.REDMINE_BASE_URL || '';
  const apiKey = opts.apiKey || process.env.REDMINE_API_KEY || '';
  const project = opts.project || process.env.REDMINE_PROJECT || '';
  if (!baseUrl || !apiKey) {
    console.error(
      'Missing REDMINE_BASE_URL or REDMINE_API_KEY.\n' +
        'Usage: REDMINE_BASE_URL="https://redmine.example.com/" REDMINE_API_KEY="..." node scripts/probe-redmine-instance.mjs --project <id-or-key> [--emit-profile] [--redact]'
    );
    process.exit(1);
  }
  const { report, suggestedProfile, sensitiveBag } = await runInstanceProbe({
    baseUrl,
    apiKey,
    project,
    probeIssueId: opts.probeIssueId,
    allowInsecureTls: process.env.REDMINE_NO_SSL_VERIFY === 'true',
    redact: opts.redact,
  });
  const payload = opts.emitProfile ? suggestedProfile : report;
  console.log(scrubOutputString(JSON.stringify(payload, null, 2), sensitiveBag));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[probe-redmine:FAIL] ${err?.message || String(err)}`);
    process.exit(1);
  });
}
