#!/usr/bin/env node
/**
 * Phase 0 Read-Only & Auto-Redacting Capability Probe for dsh-redmine
 *
 * Verifies Scutech Redmine (dbackup2) REST API quirks & DSH 0.3.x host package metadata
 * without performing ANY write requests and without outputting any API keys, usernames,
 * emails, ticket subjects, descriptions, comments, branch names, or internal file paths.
 *
 * Usage:
 *   REDMINE_API_KEY="your_key" node probe-scutech-instance.mjs
 *   node probe-scutech-instance.mjs --env-file /path/to/.env --dsh-dir /path/to/dsh
 *   node probe-scutech-instance.mjs --self-test
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';

const DEFAULT_BASE_URL = 'https://redmine.scutech.com/redmine/';
const DEFAULT_PROJECT_KEY = 'dbackup2';
const DEFAULT_PROJECT_ID = 13;

// ==================== CLI ARGS & .ENV LOADER ====================
function parseArgs(argv) {
  const opts = {
    envFile: null,
    dshDir: process.env.DSH_PACKAGE_DIR || process.cwd(),
    probeIssueId: process.env.PROBE_ISSUE_ID ? Number(process.env.PROBE_ISSUE_ID) : null,
    selfTest: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') {
      opts.selfTest = true;
    } else if (a === '--env-file' && argv[i + 1]) {
      opts.envFile = argv[++i];
    } else if (a === '--dsh-dir' && argv[i + 1]) {
      opts.dshDir = argv[++i];
    } else if (a === '--issue-id' && argv[i + 1]) {
      opts.probeIssueId = Number(argv[++i]);
    }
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

// ==================== STRICT READ-ONLY HTTP TRANSPORT ====================
function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_BASE_URL).trim();
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function formatShanghaiDate(offsetDays = 0) {
  // Asia/Shanghai is fixed UTC+8 year-round; avoids small-icu locale formatting differences
  const bj = new Date(Date.now() + 8 * 3600_000 + offsetDays * 86400_000);
  return bj.toISOString().slice(0, 10);
}

/**
 * Physically locked to HTTP GET. Rejects redirects that downgrade or leave host,
 * enforces timeout and 5MB response cap, and supports REDMINE_NO_SSL_VERIFY=true.
 */
function safeGetJson(baseUrl, relativePath, apiKey, { allowInsecureTls = false, timeoutMs = 10_000 } = {}) {
  if (relativePath.startsWith('/')) {
    throw new Error(`Relative path must not start with '/' to preserve sub-URI: ${relativePath}`);
  }
  const targetUrl = new URL(relativePath, baseUrl);
  if (targetUrl.protocol !== 'https:' && targetUrl.protocol !== 'http:') {
    throw new Error(`Unsupported protocol: ${targetUrl.protocol}`);
  }

  const transport = targetUrl.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = transport.request(
      targetUrl,
      {
        method: 'GET', // Hardcoded read-only GET
        timeout: timeoutMs,
        rejectUnauthorized: !allowInsecureTls,
        headers: {
          'X-Redmine-API-Key': apiKey,
          Accept: 'application/json',
          'User-Agent': 'dsh-redmine-phase0-probe/1.0 (read-only)',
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
            contentType: String(res.headers['content-type'] || '').split(';')[0].trim(),
            parseOk,
            byteLength: totalBytes,
            json,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`Timeout after ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      resolve({
        ok: false,
        status: 0,
        contentType: '',
        parseOk: false,
        byteLength: 0,
        errorCode: err.code || 'NETWORK_ERROR',
        errorMessage: String(err.message || 'Request failed'),
        json: null,
      });
    });

    req.end();
  });
}

// ==================== LOCAL DSH 0.3.x HOST CAPABILITY INSPECTION ====================
function inspectLocalDshHost(startDir) {
  const report = {
    nodeVersion: process.versions.node,
    foundDshPackages: false,
    packages: {},
    routeCapabilitiesHint: {},
  };

  const searchRoots = [
    startDir,
    path.resolve(startDir, '..'),
    path.resolve(startDir, '../..'),
  ];

  const targetPkgs = [
    '@deepseek-ai/dsh',
    '@deepseek-ai/cordis',
    '@deepseek-ai/schemastery',
    '@deepseek-ai/dsh-typert-protocol',
  ];

  for (const root of searchRoots) {
    for (const pkgName of targetPkgs) {
      if (report.packages[pkgName]) continue;
      const pkgJsonPath = path.join(root, 'node_modules', ...pkgName.split('/'), 'package.json');
      if (fs.existsSync(pkgJsonPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
          report.packages[pkgName] = parsed.version || 'unknown';
          report.foundDshPackages = true;
        } catch {
          // ignore malformed package.json
        }
      }
    }

    // Scan .d.ts files in @deepseek-ai/* for requestBody / sessionProjections signatures (types only, zero user code)
    const dshScopeDir = path.join(root, 'node_modules', '@deepseek-ai');
    if (fs.existsSync(dshScopeDir) && Object.keys(report.routeCapabilitiesHint).length === 0) {
      let mentionsBufferedBody = false;
      let mentionsStreamingBody = false;
      let mentionsBodyMaxBytes = false;
      let mentionsSessionProjectionsRegister = false;

      const walkTypes = (dir, depth = 0) => {
        if (depth > 4) return;
        let entries = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory() && ent.name !== 'node_modules') {
            walkTypes(full, depth + 1);
          } else if (ent.isFile() && (ent.name.endsWith('.d.ts') || ent.name.endsWith('.d.mts'))) {
            try {
              const txt = fs.readFileSync(full, 'utf8');
              if (txt.includes('requestBody')) {
                if (txt.includes('buffered')) mentionsBufferedBody = true;
                if (txt.includes('stream') || txt.includes('raw')) mentionsStreamingBody = true;
              }
              if (/maxBody|bodyLimit|maxBytes|limit/i.test(txt) && txt.includes('requestBody')) {
                mentionsBodyMaxBytes = true;
              }
              if (txt.includes('sessionProjections') && txt.includes('register')) {
                mentionsSessionProjectionsRegister = true;
              }
            } catch {
              // ignore unreadable file
            }
          }
        }
      };

      walkTypes(dshScopeDir, 0);
      report.routeCapabilitiesHint = {
        mentionsBufferedBody,
        mentionsStreamingBody,
        mentionsBodyMaxBytes,
        mentionsSessionProjectionsRegister,
      };
    }
  }

  return report;
}

// ==================== AUTO-REDACTION & SECRET SCRUBBER ====================
function scrubOutputString(serializedJson, sensitiveTokens) {
  let out = serializedJson;
  for (const token of sensitiveTokens) {
    if (!token || String(token).length < 4) continue;
    out = out.split(String(token)).join('[REDACTED]');
  }
  // Scrub any home directory username segments (/Users/foo or /home/foo or C:\Users\foo)
  const userInfo = (() => {
    try { return os.userInfo().username; } catch { return ''; }
  })();
  if (userInfo && userInfo.length >= 2) {
    out = out.split(`/${userInfo}/`).join('/[USER]/');
    out = out.split(`\\${userInfo}\\`).join('\\[USER]\\');
  }
  // Scrub email addresses if any slipped into error messages
  out = out.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]');
  return out;
}

function summarizeValueShape(val) {
  if (val === null) return 'null';
  if (Array.isArray(val)) {
    if (val.length === 0) return 'array(empty)';
    const first = val[0];
    if (first && typeof first === 'object') {
      return `array<object{${Object.keys(first).sort().join(',')}}>`;
    }
    return `array<${typeof first}>`;
  }
  if (typeof val === 'object') {
    return `object{${Object.keys(val).sort().join(',')}}`;
  }
  return typeof val;
}

// ==================== CORE PHASE-0 PROBE RUNNER ====================
async function runPhase0Probes({ baseUrl, apiKey, allowInsecureTls, probeIssueId, dshDir }) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const parsedBase = new URL(normalizedBase);
  const sensitiveBag = [apiKey, apiKey.slice(0, 8), apiKey.slice(-8)];

  const summary = {
    probeVersion: '1.0.0',
    executedAtShanghaiDate: formatShanghaiDate(0),
    endpointShape: {
      protocol: parsedBase.protocol,
      pathnamePreserved: parsedBase.pathname, // e.g. '/redmine/'
      tlsVerifyEnabled: !allowInsecureTls,
    },
    gap1_allowedStatusesAndWorkflow: null,
    gap2_timeEntriesUserFilterAndPagination: null,
    gap3_dshHostAndUploadCapabilities: null,
    schemaAndProtocolChecks: {
      authCurrentUser: null,
      projectAndTrackers: null,
      multiAssigneeAndListShape: null,
      hierarchyAndRelationsHydration: null,
      adminEndpointsExpectedRestriction: null,
    },
  };

  // 1. Probe /users/current.json (capture numeric currentUserId in memory ONLY, never print it!)
  const userRes = await safeGetJson(normalizedBase, 'users/current.json', apiKey, { allowInsecureTls });
  const currentUser = userRes.json?.user;
  const currentUserId = typeof currentUser?.id === 'number' ? currentUser.id : null;
  if (currentUser?.login) sensitiveBag.push(currentUser.login);
  if (currentUser?.mail) sensitiveBag.push(currentUser.mail);
  if (currentUser?.api_key) sensitiveBag.push(currentUser.api_key);

  summary.schemaAndProtocolChecks.authCurrentUser = {
    httpStatus: userRes.status,
    authenticated: Boolean(userRes.ok && currentUserId !== null),
    userObjectKeys: currentUser ? Object.keys(currentUser).sort() : [],
  };

  if (!userRes.ok || currentUserId === null) {
    summary.abortReason = 'Authentication or sub-URI check failed on users/current.json; stopped further probes.';
    summary.gap3_dshHostAndUploadCapabilities = inspectLocalDshHost(dshDir);
    return { summary, sensitiveBag };
  }

  // 2. Probe project dbackup2 & versions envelope
  const [projRes, verRes, cfAdminRes] = await Promise.all([
    safeGetJson(normalizedBase, `projects/${DEFAULT_PROJECT_KEY}.json?include=trackers`, apiKey, { allowInsecureTls }),
    safeGetJson(normalizedBase, `projects/${DEFAULT_PROJECT_ID}/versions.json`, apiKey, { allowInsecureTls }),
    safeGetJson(normalizedBase, 'custom_fields.json', apiKey, { allowInsecureTls }),
  ]);

  const trackers = Array.isArray(projRes.json?.project?.trackers)
    ? projRes.json.project.trackers.map((t) => ({ id: t.id, name: t.name }))
    : [];
  const versions = Array.isArray(verRes.json?.versions) ? verRes.json.versions : [];
  const versionStatusCounts = {};
  for (const v of versions) {
    const st = String(v.status || 'unknown');
    versionStatusCounts[st] = (versionStatusCounts[st] || 0) + 1;
  }

  summary.schemaAndProtocolChecks.projectAndTrackers = {
    projectHttpStatus: projRes.status,
    projectIdMatches13: projRes.json?.project?.id === DEFAULT_PROJECT_ID,
    trackers,
    versionsHttpStatus: verRes.status,
    totalVersionsCount: versions.length,
    versionStatusCounts,
  };

  summary.schemaAndProtocolChecks.adminEndpointsExpectedRestriction = {
    customFieldsEndpointStatus: cfAdminRes.status, // Expected 403 for non-admin
  };

  // 3. Probe issues.json list envelope, multi-assignee parameters & custom_fields schema
  const [collabRes, soleRes] = await Promise.all([
    safeGetJson(
      normalizedBase,
      `issues.json?project_id=${DEFAULT_PROJECT_ID}&status_id=*&assigned_to_id=me&limit=15`,
      apiKey,
      { allowInsecureTls }
    ),
    safeGetJson(
      normalizedBase,
      `issues.json?project_id=${DEFAULT_PROJECT_ID}&status_id=*&just_assigned_to_id=me&limit=15`,
      apiKey,
      { allowInsecureTls }
    ),
  ]);

  const collabIssues = Array.isArray(collabRes.json?.issues) ? collabRes.json.issues : [];
  const sampleIssue = collabIssues[0] || null;
  const discoveredCustomFields = new Map();
  const assigneeFieldShapes = new Set();

  for (const iss of collabIssues) {
    if ('assigned_to' in iss) assigneeFieldShapes.add(`assigned_to:${summarizeValueShape(iss.assigned_to)}`);
    for (const k of Object.keys(iss)) {
      if (k.includes('assign')) assigneeFieldShapes.add(`${k}:${summarizeValueShape(iss[k])}`);
    }
    if (Array.isArray(iss.custom_fields)) {
      for (const cf of iss.custom_fields) {
        if (!discoveredCustomFields.has(cf.id)) {
          discoveredCustomFields.set(cf.id, {
            id: cf.id,
            name: cf.name,
            multiple: Boolean(cf.multiple),
            valueShape: Array.isArray(cf.value) ? 'array' : typeof cf.value,
          });
        }
      }
    }
  }

  summary.schemaAndProtocolChecks.multiAssigneeAndListShape = {
    assignedToMeHttpStatus: collabRes.status,
    justAssignedToMeHttpStatus: soleRes.status,
    justAssignedToMeFilterEffective:
      typeof collabRes.json?.total_count === 'number' &&
      typeof soleRes.json?.total_count === 'number' &&
      soleRes.json.total_count <= collabRes.json.total_count,
    assignedToMeTotalCount: collabRes.json?.total_count ?? null,
    justAssignedToMeTotalCount: soleRes.json?.total_count ?? null,
    paginationEnvelopeKeys: collabRes.json
      ? ['total_count', 'offset', 'limit'].filter((k) => typeof collabRes.json[k] === 'number')
      : [],
    listIssueIncludesSpentHours: sampleIssue ? typeof sampleIssue.spent_hours === 'number' : null,
    listIssueTopLevelKeys: sampleIssue ? Object.keys(sampleIssue).sort() : [],
    assigneeShapesObserved: [...assigneeFieldShapes],
    discoveredCustomFieldsSchema: [...discoveredCustomFields.values()].sort((a, b) => a.id - b.id),
  };

  // 4. Probe Gap #1: Single issue detail include=children,attachments,relations,allowed_statuses + batch hydration
  const candidateIssueId = probeIssueId || sampleIssue?.id || null;
  if (candidateIssueId) {
    const [detailRes, batchRes] = await Promise.all([
      safeGetJson(
        normalizedBase,
        `issues/${candidateIssueId}.json?include=journals,children,attachments,relations,allowed_statuses`,
        apiKey,
        { allowInsecureTls }
      ),
      safeGetJson(
        normalizedBase,
        `issues.json?issue_id=${candidateIssueId}&status_id=*&include=relations,children&limit=5`,
        apiKey,
        { allowInsecureTls }
      ),
    ]);

    const dIss = detailRes.json?.issue;
    const bIss = Array.isArray(batchRes.json?.issues) ? batchRes.json.issues[0] : null;
    const firstChild = Array.isArray(dIss?.children) && dIss.children.length > 0 ? dIss.children[0] : null;
    const firstRel = Array.isArray(dIss?.relations) && dIss.relations.length > 0 ? dIss.relations[0] : null;

    summary.gap1_allowedStatusesAndWorkflow = {
      detailHttpStatus: detailRes.status,
      supportsAllowedStatuses: Array.isArray(dIss?.allowed_statuses),
      allowedStatusesCount: Array.isArray(dIss?.allowed_statuses) ? dIss.allowed_statuses.length : 0,
      allowedStatusesSampleNames: Array.isArray(dIss?.allowed_statuses)
        ? dIss.allowed_statuses.slice(0, 10).map((s) => ({ id: s.id, name: s.name }))
        : [],
      detailIncludesSpentHours: typeof dIss?.spent_hours === 'number',
      detailIncludesTotalSpentHours: typeof dIss?.total_spent_hours === 'number',
      detailHasLockVersion: typeof dIss?.lock_version === 'number',
    };

    summary.schemaAndProtocolChecks.hierarchyAndRelationsHydration = {
      detailChildrenItemKeys: firstChild ? Object.keys(firstChild).sort() : 'no_children_on_sample_issue',
      detailRelationItemKeys: firstRel ? Object.keys(firstRel).sort() : 'no_relations_on_sample_issue',
      detailRelationTypesObserved: Array.isArray(dIss?.relations)
        ? [...new Set(dIss.relations.map((r) => r.relation_type))]
        : [],
      batchQueryHttpStatus: batchRes.status,
      batchQueryHonorsIncludeRelations: Boolean(bIss && Array.isArray(bIss.relations)),
      batchQueryHonorsIncludeChildren: Boolean(bIss && Array.isArray(bIss.children)),
    };
  } else {
    summary.gap1_allowedStatusesAndWorkflow = { skippedReason: 'No accessible issue found to inspect detail.' };
  }

  // 5. Probe Gap #2: GET /time_entries.json?from=...&to=...&user_id=me vs unfiltered
  const fromDate = formatShanghaiDate(-14);
  const toDate = formatShanghaiDate(0);
  const [myTeRes, rawTeRes] = await Promise.all([
    safeGetJson(
      normalizedBase,
      `time_entries.json?from=${fromDate}&to=${toDate}&user_id=me&limit=50`,
      apiKey,
      { allowInsecureTls }
    ),
    safeGetJson(
      normalizedBase,
      `time_entries.json?project_id=${DEFAULT_PROJECT_ID}&from=${fromDate}&to=${toDate}&limit=25`,
      apiKey,
      { allowInsecureTls }
    ),
  ]);

  const myEntries = Array.isArray(myTeRes.json?.time_entries) ? myTeRes.json.time_entries : [];
  const rawEntries = Array.isArray(rawTeRes.json?.time_entries) ? rawTeRes.json.time_entries : [];
  const foreignInMyQuery = myEntries.filter((e) => e.user?.id !== currentUserId).length;
  const foreignInUnfilteredQuery = rawEntries.filter((e) => e.user?.id !== currentUserId).length;

  const observedActivities = new Map();
  for (const e of [...myEntries, ...rawEntries]) {
    if (e.activity?.id && !observedActivities.has(e.activity.id)) {
      observedActivities.set(e.activity.id, { id: e.activity.id, name: e.activity.name });
    }
  }

  summary.gap2_timeEntriesUserFilterAndPagination = {
    httpStatus: myTeRes.status,
    queryWindowDays: 14,
    paginationEnvelope: {
      hasTotalCount: typeof myTeRes.json?.total_count === 'number',
      hasLimit: typeof myTeRes.json?.limit === 'number',
      hasOffset: typeof myTeRes.json?.offset === 'number',
    },
    myQueryReturnedCount: myEntries.length,
    foreignEntriesInUserIdMeQuery: foreignInMyQuery,
    foreignEntriesObservedInProjectPool: foreignInUnfilteredQuery > 0,
    serverNativelyHonorsUserIdMe: myTeRes.ok && foreignInMyQuery === 0,
    timeEntryItemKeys: myEntries[0] ? Object.keys(myEntries[0]).sort() : [],
    observedActivitiesCatalog: [...observedActivities.values()].sort((a, b) => a.id - b.id),
  };

  // 6. Probe Gap #3: Local DSH 0.3.x package & route body hints
  summary.gap3_dshHostAndUploadCapabilities = inspectLocalDshHost(dshDir);

  return { summary, sensitiveBag };
}

// ==================== BUILT-IN LOOPBACK SELF-TEST (--self-test) ====================
async function runSelfTest() {
  const fakeSecretKey = 'SECRET_API_KEY_9876543210abcdef';
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (u.pathname === '/redmine/users/current.json') {
      res.end(JSON.stringify({ user: { id: 42, login: 'alice_dev', mail: 'alice@scutech.com', api_key: fakeSecretKey } }));
    } else if (u.pathname === '/redmine/projects/dbackup2.json') {
      res.end(JSON.stringify({ project: { id: 13, identifier: 'dbackup2', trackers: [{ id: 1, name: 'Bug' }, { id: 5, name: 'Test' }] } }));
    } else if (u.pathname === '/redmine/projects/13/versions.json') {
      res.end(JSON.stringify({ versions: [{ id: 101, name: 'confidential-v8', status: 'open' }] }));
    } else if (u.pathname === '/redmine/custom_fields.json') {
      res.writeHead(403);
      res.end(JSON.stringify({ errors: ['Forbidden'] }));
    } else if (u.pathname === '/redmine/issues.json') {
      const isSole = u.searchParams.get('just_assigned_to_id') === 'me';
      res.end(
        JSON.stringify({
          total_count: isSole ? 1 : 2,
          offset: 0,
          limit: 15,
          issues: [
            {
              id: 159724,
              subject: 'CONFIDENTIAL_BUG_SUBJECT_MUST_NOT_LEAK',
              assigned_to: { id: 42, name: 'Alice SecretName' },
              custom_fields: [{ id: 56, name: '分支名称', value: 'fix/secret-branch-name' }],
              relations: [{ id: 7, issue_id: 159724, issue_to_id: 159762, relation_type: 'blocks' }],
              children: [{ id: 159822, subject: 'SECRET_CHILD' }],
            },
          ],
        })
      );
    } else if (u.pathname === '/redmine/issues/159724.json') {
      res.end(
        JSON.stringify({
          issue: {
            id: 159724,
            subject: 'CONFIDENTIAL_BUG_SUBJECT_MUST_NOT_LEAK',
            spent_hours: 4.5,
            total_spent_hours: 6.0,
            allowed_statuses: [{ id: 2, name: '处理中' }, { id: 3, name: '已解决' }],
            children: [{ id: 159822, tracker: { id: 5, name: 'Test' }, subject: 'SECRET_CHILD' }],
            relations: [{ id: 7, issue_id: 159724, issue_to_id: 159762, relation_type: 'blocks' }],
          },
        })
      );
    } else if (u.pathname === '/redmine/time_entries.json') {
      const onlyMe = u.searchParams.get('user_id') === 'me';
      const items = [
        { id: 901, user: { id: 42, name: 'Alice' }, activity: { id: 27, name: '后端编码' }, hours: 4.5, spent_on: '2026-12-17', comments: 'SECRET_COMMENT' },
      ];
      if (!onlyMe) {
        items.push({ id: 902, user: { id: 99, name: 'Bob' }, activity: { id: 34, name: '技术预研' }, hours: 1.0, spent_on: '2026-12-17', comments: 'BOB_SECRET' });
      }
      res.end(JSON.stringify({ total_count: items.length, offset: 0, limit: 50, time_entries: items }));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Not found' }));
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const mockBaseUrl = `http://127.0.0.1:${addr.port}/redmine`;

  try {
    const { summary, sensitiveBag } = await runPhase0Probes({
      baseUrl: mockBaseUrl,
      apiKey: fakeSecretKey,
      allowInsecureTls: false,
      probeIssueId: null,
      dshDir: process.cwd(),
    });
    const out = scrubOutputString(JSON.stringify(summary, null, 2), sensitiveBag);

    const forbiddenSubstrings = [
      fakeSecretKey,
      'alice_dev',
      'alice@scutech.com',
      'CONFIDENTIAL_BUG_SUBJECT_MUST_NOT_LEAK',
      'fix/secret-branch-name',
      'SECRET_COMMENT',
      'confidential-v8',
      '42',
    ];
    for (const bad of forbiddenSubstrings) {
      if (out.includes(bad)) {
        throw new Error(`Redaction self-test failed: leaked '${bad}'`);
      }
    }
    console.log(out);
  } finally {
    server.close();
  }
}

// ==================== ENTRYPOINT ====================
async function main() {
  const opts = parseArgs(process.argv);
  if (opts.selfTest) {
    await runSelfTest();
    return;
  }

  loadDotEnvIfPresent(opts.envFile);

  const baseUrl = process.env.REDMINE_BASE_URL || DEFAULT_BASE_URL;
  const apiKey = process.env.REDMINE_API_KEY || '';
  const allowInsecureTls = String(process.env.REDMINE_NO_SSL_VERIFY || '').toLowerCase() === 'true';

  if (!apiKey) {
    console.error(
      'Missing REDMINE_API_KEY. Run as:\n' +
        '  REDMINE_API_KEY="your_key" node probe-scutech-instance.mjs\n' +
        'or pass an existing .env file:\n' +
        '  node probe-scutech-instance.mjs --env-file /path/to/redmine-skill/.env'
    );
    process.exitCode = 1;
    return;
  }

  const { summary, sensitiveBag } = await runPhase0Probes({
    baseUrl,
    apiKey,
    allowInsecureTls,
    probeIssueId: opts.probeIssueId,
    dshDir: opts.dshDir,
  });

  const redactedJson = scrubOutputString(JSON.stringify(summary, null, 2), sensitiveBag);
  console.log(redactedJson);
}

main().catch((err) => {
  console.error('Probe execution error:', err?.message || 'Unknown error');
  process.exitCode = 1;
});