import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  formatDateInTimezone,
  customFieldKey,
} from '../src/constants.js';
import {
  DEFAULT_STANDARD_PROFILE,
  PROFILE_SCHEMA_VERSION,
  evaluateProfileGuard,
  loadEnvProfileSync,
  validateAndNormalizeProfile,
} from '../src/profile.js';
import {
  CONFIG_SCHEMA_VERSION,
  buildSchemasteryConfig,
  normalizePluginConfig,
  migrateConfigV1ToV2,
} from '../src/config.js';
import { RedmineClient } from '../src/adapters/redmine-client.js';
import {
  TextileMacroCodec,
} from '../src/adapters/textile-macro-codec.js';
import {
  detectRichTextFormat,
  markdownToDualFormatPlainText,
  renderMarkdownToSafeHtml,
  sanitizeSafeHttpHref,
} from '../src/adapters/markdown-renderer.js';
import { DomainGuardrailService } from '../src/domain/guardrail-service.js';
import { RedmineProjectionService } from '../src/projections.js';
import { RouteSecurityGuard } from '../src/security.js';
import { createRedmineHttpHandler } from '../src/routes.js';
import * as redminePlugin from '../src/index.js';
import { runInstanceProbe } from '../scripts/probe-redmine-instance.mjs';
import { isAllowedHost, scanContentForViolations } from '../scripts/check-sanitized.mjs';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function sendJsonRes(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function makeFakeSchemastery() {
  const makeNode = (kind, meta = {}) => {
    const node = {
      kind,
      meta,
      isVolatile: false,
      defaultVal: undefined,
      hasDefault: false,
      descriptionText: '',
      roleName: '',
      default(v) {
        node.hasDefault = true;
        node.defaultVal = v;
        return node;
      },
      description(d) {
        node.descriptionText = d;
        return node;
      },
      role(r) {
        node.roleName = r;
        return node;
      },
      volatile() {
        node.isVolatile = true;
        return node;
      },
      required() {
        return node;
      },
      min() {
        return node;
      },
      max() {
        return node;
      },
    };
    return node;
  };
  return {
    object: (fields) => makeNode('object', { fields }),
    // Mirror real `@deepseek-ai/schemastery` behavior: `Schema.array()` implicitly defaults to `[]`
    // unless `.default(undefined)` is explicitly called.
    array: (inner) => {
      const n = makeNode('array', { inner });
      n.hasDefault = true;
      n.defaultVal = [];
      return n;
    },
    dict: (inner) => makeNode('dict', { inner }),
    union: (items) => makeNode('union', { items }),
    string: () => makeNode('string'),
    number: () => makeNode('number'),
    natural: () => makeNode('natural'),
    boolean: () => makeNode('boolean'),
    const: (val) => makeNode('const', { val }),
    any: () => makeNode('any'),
  };
}

function collectVolatilePaths(node, prefix = '', out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.isVolatile) out.push(prefix || '<root>');
  if (node.kind === 'object' && node.meta?.fields) {
    for (const [k, child] of Object.entries(node.meta.fields)) {
      collectVolatilePaths(child, prefix ? `${prefix}.${k}` : k, out);
    }
  } else if (node.kind === 'array' && node.meta?.inner) {
    collectVolatilePaths(node.meta.inner, `${prefix}[]`, out);
  } else if (node.kind === 'union' && Array.isArray(node.meta?.items)) {
    for (const child of node.meta.items) {
      if (child && typeof child === 'object') collectVolatilePaths(child, prefix, out);
    }
  }
  return out;
}

function findDictNodes(node, prefix = '', out = []) {
  if (!node || typeof node !== 'object') return out;
  if (node.kind === 'dict') out.push(prefix || '<root>');
  if (node.kind === 'object' && node.meta?.fields) {
    for (const [k, child] of Object.entries(node.meta.fields)) {
      findDictNodes(child, prefix ? `${prefix}.${k}` : k, out);
    }
  } else if (node.kind === 'array' && node.meta?.inner) {
    findDictNodes(node.meta.inner, `${prefix}[]`, out);
  } else if (node.kind === 'union' && Array.isArray(node.meta?.items)) {
    for (const child of node.meta.items) {
      if (child && typeof child === 'object') findDictNodes(child, prefix, out);
    }
  }
  return out;
}

test('V23-01: Config v1->v2 Schemastery pre-validation, pure read-time migration, and projectOverrides omission vs []', () => {
  // 1. Schemastery schema invariants: top-level-only .volatile(), no dict in profile, no .default([]) on projectOverrides arrays
  const fakeSchema = makeFakeSchemastery();
  const built = buildSchemasteryConfig(fakeSchema);
  const volatilePaths = collectVolatilePaths(built);
  assert.ok(volatilePaths.length > 0, 'Expected top-level volatile config fields');
  for (const p of volatilePaths) {
    assert.equal(p.includes('.'), false, `Nested .volatile() is forbidden by DSH Schemastery: ${p}`);
    assert.equal(p.includes('[]'), false, `Array-element .volatile() is forbidden by DSH Schemastery: ${p}`);
  }
  const profileDicts = findDictNodes(built.meta.fields.profile, 'profile');
  assert.deepEqual(profileDicts, [], `Profile schema must use object arrays instead of dynamic-key dicts: ${profileDicts}`);

  // schemaVersion accepts both 1 (legacy v1) and 2 (v2)
  const schemaVerNode = built.meta.fields.schemaVersion;
  assert.equal(schemaVerNode.kind, 'union');
  assert.deepEqual(schemaVerNode.meta.items, [1, 2]);

  // projectOverrides[].transitionRequiredFields & subissueTemplates must explicitly clear
  // Schemastery's built-in Schema.array() default `[]` via `.default(undefined)`.
  const profileUnionItems = built.meta.fields.profile.meta.items;
  const profileObjNode = profileUnionItems.find((item) => item?.kind === 'object');
  assert.ok(profileObjNode, 'Profile union must contain object schema');
  const poItemFields = profileObjNode.meta.fields.projectOverrides.meta.inner.meta.fields;
  assert.equal(poItemFields.transitionRequiredFields.defaultVal, undefined, 'projectOverrides[].transitionRequiredFields must explicitly clear default to undefined');
  assert.equal(poItemFields.subissueTemplates.defaultVal, undefined, 'projectOverrides[].subissueTemplates must explicitly clear default to undefined');

  // 2. Pure read-time v1 -> v2 migration preserves baseUrl & fields without mutating input
  const rawV1 = Object.freeze({
    baseUrl: 'https://redmine.example.com/redmine',
    apiKey: 'secret_v1_key',
    defaultProjectId: 42,
    defaultProjectKey: 'demo-proj',
    defaultQaAssigneeId: 7,
    dailyQuota: { monToThuHours: 8, fridayHours: 6, weekendHours: 0 },
  });
  const { config: migrated, migratedFromV1 } = migrateConfigV1ToV2(rawV1);
  assert.equal(migratedFromV1, true);
  assert.equal(migrated.schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.equal(migrated.baseUrl, 'https://redmine.example.com/redmine');
  assert.equal(migrated.defaultProjectId, 42);
  assert.equal(migrated.defaultProjectKey, 'demo-proj');
  assert.equal(migrated.textFormatting, '');
  assert.equal(migrated.profile, null);

  // 3. Profile v2 validates unknown fieldMeta[].format and preserves projectOverrides omission (undefined) vs explicit []
  const validated = validateAndNormalizeProfile({
    schemaVersion: PROFILE_SCHEMA_VERSION,
    name: 'team-profile',
    instanceBaseUrl: 'https://redmine.example.com/redmine',
    textFormatting: 'markdown',
    timezone: 'Asia/Shanghai',
    fieldMeta: [
      { id: 11, expectedName: 'Branch', expectedAliases: ['代码分支'], format: 'custom_plugin_format_v9', multiple: false },
    ],
    projectOverrides: [
      { projectId: 10, subissueTemplates: [] }, // transitionRequiredFields omitted -> undefined (inherit); subissueTemplates [] -> disable
      { projectId: 20, transitionRequiredFields: [] }, // explicit [] vs omitted subissueTemplates
    ],
  });
  assert.equal(validated.ok, true, `Profile validation failed: ${(validated.errors || []).join('; ')}`);
  assert.equal(validated.profile.instanceBaseUrl, 'https://redmine.example.com/redmine/');
  assert.equal(validated.profile.fieldMeta[0].format, 'custom_plugin_format_v9');
  assert.equal('transitionRequiredFields' in validated.profile.projectOverrides[0], false);
  assert.deepEqual(validated.profile.projectOverrides[0].subissueTemplates, []);
  assert.deepEqual(validated.profile.projectOverrides[1].transitionRequiredFields, []);
  assert.equal('subissueTemplates' in validated.profile.projectOverrides[1], false);
});

test('V23-02: Non-admin 403 degradation, cf filterability (true/false/unknown on 422), and --redact in probe-redmine-instance.mjs', async () => {
  const f11 = customFieldKey(11);
  const f12 = customFieldKey(12);
  const f13 = customFieldKey(13);

  const mock = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/redmine/users/current.json') {
      return sendJsonRes(res, 200, { user: { id: 9, login: 'dev', firstname: 'A', lastname: 'Dev' } });
    }
    if (u.pathname === '/redmine/custom_fields.json' || u.pathname === '/redmine/issue_statuses.json') {
      return sendJsonRes(res, 403, { errors: ['Admin required'] });
    }
    if (u.pathname === '/redmine/projects/10.json') {
      return sendJsonRes(res, 200, {
        project: {
          id: 10,
          identifier: 'demo-proj',
          name: 'Secret Internal Project Name',
          trackers: [{ id: 1, name: 'Bug' }],
          time_entry_activities: [{ id: 8, name: 'Development' }],
          enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }],
          issue_custom_fields: [
            { id: 11, name: 'Code Branch' },
            { id: 12, name: 'Co-Assignees' },
            { id: 13, name: 'Category List' },
          ],
        },
      });
    }
    if (u.pathname === '/redmine/issues.json') {
      // Ensure probe passes status_id=* when probing custom fields
      if (u.searchParams.has(f11)) {
        assert.equal(u.searchParams.get('status_id'), '*');
        return sendJsonRes(res, 200, { issues: [], total_count: 0 }); // filterable: true
      }
      if (u.searchParams.has(f12)) {
        assert.equal(u.searchParams.get('status_id'), '*');
        return sendJsonRes(res, 200, { issues: [], total_count: 3 }); // ignores filter -> filterable: false
      }
      if (u.searchParams.has(f13)) {
        assert.equal(u.searchParams.get('status_id'), '*');
        return sendJsonRes(res, 422, { errors: ['Invalid filter value'] }); // 422 -> filterable: 'unknown'
      }
      return sendJsonRes(res, 200, {
        total_count: 3,
        issues: [
          {
            id: 501,
            subject: 'Markdown issue',
            description: '## Summary\n\n```js\nconst x = 1;\n```\n- [x] done\n[docs](https://redmine.example.com/)',
            status: { id: 1, name: 'New', is_closed: false },
            custom_fields: [
              { id: 11, name: 'Code Branch', value: 'feat/demo' },
              { id: 12, name: 'Co-Assignees', multiple: true, value: ['9', '10'] },
              { id: 13, name: 'Category List', value: 'Backend' },
            ],
          },
          {
            id: 502,
            subject: 'Another markdown issue',
            description: '### Details\n\n**bold** text and ![shot](a.png)',
            status: { id: 2, name: 'In Progress', is_closed: false },
            custom_fields: [
              { id: 11, name: 'Code Branch', value: 'main' },
              { id: 12, name: 'Co-Assignees', multiple: true, value: [] },
              { id: 13, name: 'Category List', value: 'Frontend' },
            ],
          },
        ],
      });
    }
    if (u.pathname === '/redmine/issues/501.json') {
      return sendJsonRes(res, 200, {
        issue: {
          id: 501,
          subject: 'Markdown issue',
          status: { id: 1, name: 'New' },
          allowed_statuses: [{ id: 2, name: 'In Progress' }],
          children: [],
          relations: [],
        },
      });
    }
    return sendJsonRes(res, 404, { error: 'Not Found' });
  });

  try {
    const fullRes = await runInstanceProbe({
      baseUrl: `${mock.origin}/redmine/`,
      apiKey: 'probe_secret_9876543210',
      project: '10',
      redact: false,
    });
    assert.equal(fullRes.report.adminCustomFieldsProbe.degradedToNonAdmin, true);
    assert.equal(fullRes.suggestedProfile.schemaVersion, 2);
    assert.equal(fullRes.suggestedProfile.textFormatting, 'markdown');
    const byId = new Map(fullRes.suggestedProfile.fieldMeta.map((f) => [f.id, f]));
    assert.equal(byId.get(11).filterable, true);
    assert.equal(byId.get(11).expectedName, 'Code Branch');
    assert.equal(byId.get(12).filterable, false);
    assert.equal(byId.get(12).multiple, true);
    assert.equal(byId.get(13).filterable, 'unknown');

    const redactedRes = await runInstanceProbe({
      baseUrl: `${mock.origin}/redmine/`,
      apiKey: 'probe_secret_9876543210',
      project: '10',
      redact: true,
    });
    const redactedStr = JSON.stringify({
      report: redactedRes.report,
      suggestedProfile: redactedRes.suggestedProfile,
    });
    assert.equal(redactedStr.includes('probe_secret_9876543210'), false, 'apiKey must never leak');
    assert.equal(redactedStr.includes('Secret Internal Project Name'), false, '--redact must omit project name');
    assert.equal(redactedStr.includes('Code Branch'), false, '--redact must omit field expectedName');
    assert.equal('instanceBaseUrl' in redactedRes.suggestedProfile, false, '--redact must omit instanceBaseUrl');
  } finally {
    mock.server.close();
  }
});

test('V23-03: Redmine 5.0+ allowed_statuses distinguishes explicit empty [] (upstream) from absent key (fallback)', async () => {
  const mock = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/users/current.json') return sendJsonRes(res, 200, { user: { id: 7, firstname: 'Dev', lastname: 'User' } });
    if (u.pathname === '/projects/10.json') {
      return sendJsonRes(res, 200, {
        project: {
          id: 10,
          identifier: 'demo',
          name: 'Demo',
          trackers: [{ id: 1, name: 'Bug' }],
          time_entry_activities: [{ id: 8, name: 'Dev' }],
          enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }],
        },
      });
    }
    if (u.pathname === '/issue_statuses.json') {
      return sendJsonRes(res, 200, {
        issue_statuses: [
          { id: 1, name: 'New', is_closed: false },
          { id: 2, name: 'In Progress', is_closed: false },
          { id: 5, name: 'Closed', is_closed: true },
        ],
      });
    }
    if (u.pathname === '/issues/101.json') {
      // Explicit empty array: workflow prohibits all transitions for this user
      return sendJsonRes(res, 200, {
        issue: {
          id: 101,
          project: { id: 10, name: 'Demo' },
          tracker: { id: 1, name: 'Bug' },
          status: { id: 5, name: 'Closed' },
          subject: 'Locked closed issue',
          updated_on: '2026-12-24T00:00:00Z',
          allowed_statuses: [],
          journals: [],
          attachments: [],
          relations: [],
        },
      });
    }
    if (u.pathname === '/issues/102.json') {
      // Key absent (Redmine 4.2): must fall back to dynamic status catalog
      return sendJsonRes(res, 200, {
        issue: {
          id: 102,
          project: { id: 10, name: 'Demo' },
          tracker: { id: 1, name: 'Bug' },
          status: { id: 1, name: 'New' },
          subject: 'Legacy Redmine 4.2 issue',
          updated_on: '2026-12-24T00:00:00Z',
          journals: [],
          attachments: [],
          relations: [],
        },
      });
    }
    if (u.pathname === '/issues.json' || u.pathname === '/time_entries.json') {
      return sendJsonRes(res, 200, { issues: [], time_entries: [], total_count: 0 });
    }
    return sendJsonRes(res, 404, { error: 'not found' });
  });

  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.origin, apiKey: 'test_key_v23', defaultProjectId: 10, defaultProjectKey: 'demo' },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });

    const d101 = await guardrails.getIssueDetail(101, { includeWiki: false });
    assert.equal(d101.issue.allowedStatusesSource, 'upstream');
    assert.deepEqual(d101.issue.allowedStatuses, [], 'Explicit allowed_statuses: [] must stay empty upstream');

    const d102 = await guardrails.getIssueDetail(102, { includeWiki: false });
    assert.notEqual(d102.issue.allowedStatusesSource, 'upstream');
    assert.ok(d102.issue.allowedStatuses.length >= 2, 'Missing allowed_statuses key must fall back to catalog');
  } finally {
    mock.server.close();
  }
});

test('V23-04: Two-tier Profile anti-drift guard (Tier 1 instanceBaseUrl hard block, Tier 2 expectedName/Aliases trim + session ack, unverified non-blocking)', async () => {
  // 1. Tier 1: same-host different sub-path hard blocks writes and cannot be acknowledged
  const profile = validateAndNormalizeProfile({
    schemaVersion: 2,
    name: 'prod-profile',
    instanceBaseUrl: 'https://redmine.example.com/redmine/',
    fieldMapping: { branchFieldId: 11, multiAssigneeFieldId: 12 },
    fieldMeta: [
      { id: 11, expectedName: 'Branch', expectedAliases: ['代码分支'], format: 'string' },
      { id: 12, expectedName: 'Co-Assignees', expectedAliases: ['多人协作'], format: 'user', multiple: true },
    ],
  }).profile;

  const tier1 = evaluateProfileGuard({
    profileState: { source: 'custom', locked: false, valid: true, failClosed: false, profile },
    configBaseUrl: 'https://redmine.example.com/redmine-staging/',
    observedFieldsById: new Map(),
  });
  assert.equal(tier1.instanceUrlMismatch, true);
  assert.equal(tier1.writeBlocked, true);
  assert.equal(tier1.blockCode, 'PROFILE_INSTANCE_MISMATCH');

  // 2. Non-admin before observing fields -> unverified, non-blocking
  const unverifiedGuard = evaluateProfileGuard({
    profileState: { source: 'custom', locked: false, valid: true, failClosed: false, profile },
    configBaseUrl: 'https://redmine.example.com/redmine',
    observedFieldsById: new Map(),
  });
  assert.equal(unverifiedGuard.writeBlocked, false);
  assert.equal(unverifiedGuard.unverifiedFields.length, 2);

  // 3. Alias + leading/trailing whitespace + case-insensitive match -> verified
  const verifiedGuard = evaluateProfileGuard({
    profileState: { source: 'custom', locked: false, valid: true, failClosed: false, profile },
    configBaseUrl: 'https://redmine.example.com/redmine/',
    observedFieldsById: new Map([
      [11, '  branch  '],
      [12, ' 多人协作 '],
    ]),
  });
  assert.equal(verifiedGuard.writeBlocked, false);
  assert.equal(verifiedGuard.driftedFields.length, 0);

  // 4. End-to-end Tier 2 drift blocks write -> session ack unblocks in-memory -> fresh instance blocks again
  let putCalled = 0;
  let curStatusId = 1;
  const mock = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/users/current.json') return sendJsonRes(res, 200, { user: { id: 7, firstname: 'Dev', lastname: 'User' } });
    if (u.pathname === '/projects/demo.json' || u.pathname === '/projects/10.json') {
      return sendJsonRes(res, 200, {
        project: {
          id: 10,
          identifier: 'demo',
          name: 'Demo',
          trackers: [{ id: 1, name: 'Bug' }],
          time_entry_activities: [{ id: 8, name: 'Dev' }],
          enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }],
          issue_custom_fields: [{ id: 11, name: 'Renamed Unrelated Column' }],
        },
      });
    }
    if (u.pathname === '/issues/201.json' && req.method === 'GET') {
      return sendJsonRes(res, 200, {
        issue: {
          id: 201,
          project: { id: 10, name: 'Demo' },
          tracker: { id: 1, name: 'Bug' },
          status: curStatusId === 2 ? { id: 2, name: 'In Progress' } : { id: 1, name: 'New' },
          subject: 'Drift check issue',
          updated_on: '2026-12-24T00:00:00Z',
          custom_fields: [{ id: 11, name: 'Renamed Unrelated Column', value: 'x' }],
          journals: [],
          attachments: [],
          relations: [],
        },
      });
    }
    if (u.pathname === '/issues/201.json' && req.method === 'PUT') {
      putCalled += 1;
      curStatusId = 2;
      res.writeHead(204);
      return res.end();
    }
    if (u.pathname === '/issue_statuses.json') {
      return sendJsonRes(res, 200, { issue_statuses: [{ id: 1, name: 'New' }, { id: 2, name: 'In Progress' }] });
    }
    return sendJsonRes(res, 200, { issues: [], time_entries: [], total_count: 0 });
  });

  try {
    const matchingProfile = {
      ...profile,
      instanceBaseUrl: `${mock.origin}/`,
    };
    const cfg = normalizePluginConfig(
      { baseUrl: mock.origin, apiKey: 'drift_key', defaultProjectId: 10, defaultProjectKey: 'demo', profile: matchingProfile },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });

    // Cold-runtime check (P1 #3): direct write BEFORE getProjectMetadata/getBootstrap must STILL block after pre-write GET observes drifted field!
    const coldClient = new RedmineClient(cfg);
    const coldGuardrails = new DomainGuardrailService({ client: coldClient, codec });
    await assert.rejects(
      () => coldGuardrails.updateIssue(201, { statusId: 2 }),
      (err) => err?.statusCode === 409 && err?.code === 'PROFILE_FIELD_DRIFT_UNACKNOWLEDGED'
    );
    assert.equal(putCalled, 0, 'Cold runtime write must block after pre-write GET observes drifted field');

    // Empty driftFingerprint must NOT bypass STALE_DRIFT_FINGERPRINT verification (P2 #4)
    assert.throws(
      () => coldGuardrails.acknowledgeProfileDrift(''),
      (err) => err?.statusCode === 409 && err?.code === 'STALE_DRIFT_FINGERPRINT'
    );

    // Warmed runtime check: trigger observation via project metadata
    await client.getProjectMetadata();
    const g1 = guardrails.getProfileGuard();
    assert.equal(g1.writeBlocked, true);
    assert.equal(g1.blockCode, 'PROFILE_FIELD_DRIFT_UNACKNOWLEDGED');
    assert.ok(g1.driftFingerprint);

    await assert.rejects(
      () => guardrails.updateIssue(201, { statusId: 2 }),
      (err) => err?.statusCode === 409 && err?.code === 'PROFILE_FIELD_DRIFT_UNACKNOWLEDGED'
    );
    assert.equal(putCalled, 0, 'Drifted write must be blocked before hitting Redmine');

    // Acknowledge in current session -> writes now proceed
    const ackRes = guardrails.acknowledgeProfileDrift(g1.driftFingerprint);
    assert.equal(ackRes.writeBlocked, false);
    assert.equal(ackRes.driftAcknowledged, true);

    await guardrails.updateIssue(201, { statusId: 2 });
    assert.equal(putCalled, 1);

    // Tier 1 instanceBaseUrl mismatch refuses acknowledgeProfileDrift
    const mismatchCfg = normalizePluginConfig(
      {
        baseUrl: mock.origin,
        apiKey: 'drift_key',
        defaultProjectId: 10,
        profile: { ...profile, instanceBaseUrl: 'https://other.example.com/' },
      },
      {}
    );
    const mismatchGuardrails = new DomainGuardrailService({ client: new RedmineClient(mismatchCfg), codec });
    assert.throws(
      () => mismatchGuardrails.acknowledgeProfileDrift('any'),
      (err) => err?.statusCode === 409 && err?.code === 'PROFILE_INSTANCE_MISMATCH'
    );
  } finally {
    mock.server.close();
  }
});

test('V23-05: DSH_REDMINE_PROFILE_PATH read-only lock, fail-closed write blocking, and manual reload recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-redmine-v23-prof-'));
  const profilePath = path.join(tmpDir, 'team-profile.json');

  try {
    // 1. Missing file -> fail-closed
    const missingState = loadEnvProfileSync(profilePath);
    assert.equal(missingState.active, true);
    assert.equal(missingState.locked, true);
    assert.equal(missingState.failClosed, true);

    // 2. Malformed JSON -> fail-closed
    fs.writeFileSync(profilePath, '{bad json', 'utf8');
    const badJsonState = loadEnvProfileSync(profilePath);
    assert.equal(badJsonState.failClosed, true);

    // 3. Invalid schemaVersion -> fail-closed
    fs.writeFileSync(profilePath, JSON.stringify({ schemaVersion: 99, name: 'bad' }), 'utf8');
    const badVerState = loadEnvProfileSync(profilePath);
    assert.equal(badVerState.failClosed, true);

    // 4. End-to-end HTTP route reload recovers from fail-closed -> valid locked env Profile
    const mock = await startHttpServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/users/current.json') return sendJsonRes(res, 200, { user: { id: 7, firstname: 'Dev', lastname: 'U' } });
      if (u.pathname === '/projects/10.json') {
        return sendJsonRes(res, 200, {
          project: { id: 10, identifier: 'demo', name: 'Demo', trackers: [], time_entry_activities: [], enabled_modules: [{ name: 'issue_tracking' }] },
        });
      }
      return sendJsonRes(res, 200, { issues: [], versions: [], issue_statuses: [], time_entries: [] });
    });

    const prevEnvPath = process.env.DSH_REDMINE_PROFILE_PATH;
    process.env.DSH_REDMINE_PROFILE_PATH = profilePath;
    try {
      const routes = [];
      const mockCtx = {
        config: { baseUrl: mock.origin, apiKey: 'env_lock_key', defaultProjectId: 10, defaultProjectKey: 'demo' },
        effect: (fn) => fn(),
        inject: (_deps, fn) => fn(mockCtx),
        webServer: {
          register: ({ path: prefix, handler }) => {
            routes.push({ prefix, handler });
            return () => {};
          },
        },
        tools: { register: () => () => {} },
        sessionProjections: { register: () => () => {} },
      };
      await redminePlugin.apply(mockCtx, mockCtx.config);

      const host = await startHttpServer(async (req, res) => {
        for (const r of routes) {
          if ((req.url || '').startsWith(r.prefix)) {
            const handled = await r.handler(req, res);
            if (handled !== false) return;
          }
        }
        res.writeHead(404);
        res.end();
      });

      try {
        // Initially fail-closed because profilePath has schemaVersion 99
        const res1 = await fetch(`${host.origin}/api/redmine/profile`);
        const p1 = await res1.json();
        assert.equal(res1.status, 200);
        assert.equal(p1.locked, true);
        assert.equal(p1.failClosed, true);
        assert.equal(p1.writeBlocked, true);
        assert.equal(p1.blockCode, 'PROFILE_LOAD_FAILED');

        // P1 #2: POST /api/redmine/uploads must also be fail-closed blocked before hitting upstream
        const upRes = await fetch(`${host.origin}/api/redmine/uploads?filename=blocked.bin`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-DSH-Redmine-Client': '1' },
          body: new Uint8Array([1, 2, 3]),
        });
        assert.equal(upRes.status, 409);
        assert.equal((await upRes.json()).code, 'PROFILE_LOAD_FAILED');

        // Fix file on disk & call POST /api/redmine/profile/reload
        fs.writeFileSync(
          profilePath,
          JSON.stringify({
            schemaVersion: 2,
            name: 'reloaded-env-profile',
            instanceBaseUrl: mock.origin,
            textFormatting: 'markdown',
          }),
          'utf8'
        );
        const res2 = await fetch(`${host.origin}/api/redmine/profile/reload`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-DSH-Redmine-Client': '1' },
          body: '{}',
        });
        const p2 = await res2.json();
        assert.equal(res2.status, 200);
        assert.equal(p2.locked, true);
        assert.equal(p2.failClosed, false);
        assert.equal(p2.writeBlocked, false);
        assert.equal(p2.profile.name, 'reloaded-env-profile');
      } finally {
        host.server.close();
      }
    } finally {
      if (prevEnvPath === undefined) delete process.env.DSH_REDMINE_PROFILE_PATH;
      else process.env.DSH_REDMINE_PROFILE_PATH = prevEnvPath;
      mock.server.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('V23-06: enabled_modules without time_tracking disables timesheet endpoints; attachment http->https aligns custom port & quirks toggle', async () => {
  const mock = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/users/current.json') return sendJsonRes(res, 200, { user: { id: 7, firstname: 'Dev', lastname: 'U' } });
    if (u.pathname === '/projects/no-ts.json' || u.pathname === '/projects/10.json') {
      return sendJsonRes(res, 200, {
        project: {
          id: 10,
          identifier: 'no-ts',
          name: 'No Timesheet Project',
          trackers: [{ id: 1, name: 'Bug' }],
          time_entry_activities: [],
          enabled_modules: [{ name: 'issue_tracking' }], // NO time_tracking!
        },
      });
    }
    if (u.pathname === '/projects/10/versions.json') return sendJsonRes(res, 200, { versions: [] });
    if (u.pathname === '/issue_statuses.json') return sendJsonRes(res, 200, { issue_statuses: [{ id: 1, name: 'New' }] });
    return sendJsonRes(res, 200, { time_entries: [], issues: [] });
  });

  try {
    const cfg = normalizePluginConfig({ baseUrl: mock.origin, apiKey: 'ts_test_key', defaultProjectId: 10, defaultProjectKey: 'no-ts' }, {});
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });
    const projections = new RedmineProjectionService({});
    const securityGuard = new RouteSecurityGuard();
    const handler = createRedmineHttpHandler({ config: cfg, guardrails, projections, securityGuard });

    const host = await startHttpServer(async (req, res) => {
      await handler(req, res);
    });
    try {
      const boot = await (await fetch(`${host.origin}/api/redmine/bootstrap`)).json();
      assert.equal(boot.capabilities.timeTracking, false);
      assert.equal(boot.activeDaySummary, null);

      const tsGet = await fetch(`${host.origin}/api/redmine/timesheet?from=2026-12-20&to=2026-12-24`);
      assert.equal(tsGet.status, 403);
      assert.equal((await tsGet.json()).code, 'TIME_TRACKING_DISABLED');

      const tsPost = await fetch(`${host.origin}/api/redmine/timesheet/commit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DSH-Redmine-Client': '1' },
        body: JSON.stringify({ entries: [] }),
      });
      assert.equal(tsPost.status, 403);
      assert.equal((await tsPost.json()).code, 'TIME_TRACKING_DISABLED');
    } finally {
      host.server.close();
    }
  } finally {
    mock.server.close();
  }

  // Attachment http->https upgrade with custom port :8443 AND quirks.upgradeSameHostAttachmentHttp: false
  const capturedUrls = [];
  const stubFetch = async (url) => {
    const urlStr = String(url);
    if (urlStr.endsWith('/attachments/99.json')) {
      return new Response(
        JSON.stringify({
          attachment: {
            id: 99,
            filename: 'shot.png',
            content_type: 'image/png',
            filesize: 3,
            content_url: 'http://redmine.example.com/redmine/attachments/download/99/shot.png',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    capturedUrls.push(urlStr);
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };
  const cfgUpgradeOn = normalizePluginConfig(
    {
      baseUrl: 'https://redmine.example.com:8443/redmine/',
      apiKey: 'att_key',
      defaultProjectId: 10,
      profile: { schemaVersion: 2, name: 'p-on', quirks: { upgradeSameHostAttachmentHttp: true } },
    },
    {}
  );
  const clientOn = new RedmineClient(cfgUpgradeOn, { fetchImpl: stubFetch });
  await clientOn.downloadAttachment(99);
  assert.equal(capturedUrls[0], 'https://redmine.example.com:8443/redmine/attachments/download/99/shot.png');

  const cfgUpgradeOff = normalizePluginConfig(
    {
      baseUrl: 'https://redmine.example.com:8443/redmine/',
      apiKey: 'att_key',
      defaultProjectId: 10,
      profile: { schemaVersion: 2, name: 'p-off', quirks: { upgradeSameHostAttachmentHttp: false } },
    },
    {}
  );
  const clientOff = new RedmineClient(cfgUpgradeOff, { fetchImpl: stubFetch });
  await assert.rejects(
    () => clientOff.downloadAttachment(99),
    (err) => err?.statusCode === 502 && err?.code === 'ATTACHMENT_ORIGIN_MISMATCH'
  );
  assert.equal(capturedUrls.length, 1, 'Disabled upgrade must fail closed without fetching cleartext HTTP');
});

test('V23-07: CommonMark core subset renderer security (XSS, protocol filter, attachment proxy) & read/write-split formatting', async () => {
  const mdInput = [
    '# Title H1',
    '',
    'Raw HTML <script>alert(1)</script> and <img src=x onerror=alert(1)>',
    '',
    'Links: [Safe](https://redmine.example.com/path?a=1&b=2) [`codeFn`](https://redmine.example.com/fn)',
    'Blocked: [JS](javascript:alert(1)) [Mixed](JaVaScRiPt:alert(2)) [Data](data:text/html,<svg>) [VBS](vbscript:msgbox(1)) [Cred](https://u:p@redmine.example.com/)',
    '',
    '![diagram](shot.png)',
    '![vector](diagram.svg)',
    '![ext](https://cdn.example.com/pic.png)',
    '![xss](javascript:alert(3))',
    '',
    '> Quote line referencing #1234',
    '',
    '- [x] Completed item with **bold** and ~~strike~~',
    '  - Nested child item',
    '- [ ] Pending item',
    '',
    '| Col A | Col B |',
    '| :--- | ---: |',
    '| `a|b` | val |',
    '',
    '```bash',
    'echo "$$ $& $\' $`"',
    '```',
  ].join('\n');

  const attachments = [
    { id: 701, filename: 'shot.png', contentType: 'image/png' },
    { id: 702, filename: 'diagram.svg', contentType: 'image/svg+xml' },
  ];
  const { renderedHtml } = await renderMarkdownToSafeHtml(mdInput, { attachments });

  assert.ok(renderedHtml.includes('<h1 class="redmine-h1">Title H1</h1>'));
  assert.equal(renderedHtml.includes('<script>'), false, 'Raw <script> must be HTML-escaped');
  assert.equal(renderedHtml.includes('<img src=x'), false, 'Raw <img onerror> must be HTML-escaped');
  assert.ok(renderedHtml.includes('&lt;img src=x onerror=alert(1)&gt;'), 'Raw <img onerror> must be preserved only as escaped text');
  assert.equal(renderedHtml.includes('javascript:'), false, 'javascript: protocol must be stripped');
  assert.equal(renderedHtml.includes('data:text/html'), false, 'data: protocol must be stripped');
  assert.equal(renderedHtml.includes('vbscript:'), false, 'vbscript: protocol must be stripped');
  assert.equal(renderedHtml.includes('u:p@redmine.example.com'), false, 'Embedded credential URLs must be rejected');
  assert.ok(renderedHtml.includes('href="https://redmine.example.com/path?a=1&amp;b=2"'));
  assert.ok(renderedHtml.includes('<code class="redmine-term">codeFn</code></a>'));
  assert.ok(renderedHtml.includes('src="/api/redmine/attachments/701"'), 'Raster attachment must route through same-origin proxy');
  assert.equal(renderedHtml.includes('src="/api/redmine/attachments/702"'), false, 'SVG attachment must downgrade to download link, never <img>');
  assert.ok(renderedHtml.includes('href="/api/redmine/attachments/702" download="diagram.svg"'));
  assert.equal(renderedHtml.includes('<img class="redmine-inline-img" src="https://cdn.example.com'), false, 'External image must downgrade to link');
  assert.ok(renderedHtml.includes('<span class="redmine-issue-ref">#1234</span>'));
  assert.ok(renderedHtml.includes('type="checkbox" disabled checked'));
  assert.ok(renderedHtml.includes('<table class="redmine-table">'));
  assert.ok(renderedHtml.includes('echo &quot;$$ $&amp; $&#39; $`&quot;'), 'Code block must preserve $$ and $& verbatim');
  assert.equal(sanitizeSafeHttpHref('java\tscript:alert(1)'), null);

  // Read/write split: write path strictly follows textFormatting and NEVER sniffs issue body
  const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
  const outTextile = codec.formatOutgoingText('## Heading\n**bold**', { textFormatting: 'textile' });
  assert.equal(outTextile.formatUsed, 'textile');
  assert.equal(outTextile.formatWarning, '');
  assert.ok(outTextile.text.includes('h2. Heading'));

  const outMd = codec.formatOutgoingText('## Heading\n**bold**', { textFormatting: 'markdown' });
  assert.equal(outMd.formatUsed, 'markdown');
  assert.equal(outMd.formatWarning, '');
  assert.ok(outMd.text.includes('## Heading'));

  const outAuto = codec.formatOutgoingText('## Heading\n**bold** [link](https://example.com)', { textFormatting: 'auto' });
  assert.equal(outAuto.formatUsed, 'plain');
  assert.ok(outAuto.formatWarning.length > 0, 'auto write path must emit formatWarning');
  assert.equal(outAuto.text.includes('## '), false);
  assert.equal(outAuto.text.includes('**'), false);
  assert.ok(outAuto.text.includes('link (https://example.com)'));
  assert.equal(detectRichTextFormat('h2. Textile Heading\n\n{{collapse(log)\nline\n}}'), 'textile');
  assert.equal(detectRichTextFormat('## Markdown Heading\n\n```js\n1\n```'), 'markdown');
  assert.ok(markdownToDualFormatPlainText('`code`', { appendAiNote: true }).includes('由 AI 辅助整理'));
});

test('V23-08: IANA timezone date arithmetic across UTC, Asia/Shanghai, and America/Los_Angeles midnight boundaries', () => {
  const instantA = Date.parse('2026-12-24T17:30:00Z');
  assert.equal(formatDateInTimezone(instantA, 'UTC'), '2026-12-24');
  assert.equal(formatDateInTimezone(instantA, 'Asia/Shanghai'), '2026-12-25');
  assert.equal(formatDateInTimezone(instantA, 'America/Los_Angeles'), '2026-12-24');

  const instantB = Date.parse('2026-12-25T02:00:00Z');
  assert.equal(formatDateInTimezone(instantB, 'UTC'), '2026-12-25');
  assert.equal(formatDateInTimezone(instantB, 'Asia/Shanghai'), '2026-12-25');
  assert.equal(formatDateInTimezone(instantB, 'America/Los_Angeles'), '2026-12-24');
});

test('V23-09: First-run project picker (PROJECT_NOT_CONFIGURED) and dual upgrade onboarding banner detection', async () => {
  const mock = await startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/users/current.json') return sendJsonRes(res, 200, { user: { id: 7, firstname: 'Dev', lastname: 'U' } });
    if (u.pathname === '/projects.json') {
      return sendJsonRes(res, 200, {
        projects: [
          { id: 10, identifier: 'alpha', name: 'Alpha Service' },
          { id: 20, identifier: 'beta', name: 'Beta Portal' },
        ],
      });
    }
    if (u.pathname === '/issue_statuses.json') return sendJsonRes(res, 200, { issue_statuses: [{ id: 1, name: 'New' }] });
    return sendJsonRes(res, 200, { issues: [], versions: [] });
  });

  try {
    // Scenario A: configured baseUrl + apiKey, no defaultProject, no custom Profile
    const cfgNoProj = normalizePluginConfig({ baseUrl: mock.origin, apiKey: 'first_run_key', defaultProjectId: 0, defaultProjectKey: '' }, {});
    assert.equal(cfgNoProj.projectConfigured, false);
    const client = new RedmineClient(cfgNoProj);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });
    const projections = new RedmineProjectionService({});
    const securityGuard = new RouteSecurityGuard();
    const handler = createRedmineHttpHandler({ config: cfgNoProj, guardrails, projections, securityGuard });

    const host = await startHttpServer(async (req, res) => {
      await handler(req, res);
    });
    try {
      const boot = await (await fetch(`${host.origin}/api/redmine/bootstrap`)).json();
      assert.equal(boot.configured, true);
      assert.equal(boot.projectConfigured, false);
      assert.equal(boot.availableProjects.length, 2);
      assert.equal(boot.onboarding.showProfileUpgradeBanner, true);
      assert.equal(boot.onboarding.missingBaseUrl, false);

      const issuesRes = await fetch(`${host.origin}/api/redmine/issues`);
      assert.equal(issuesRes.status, 400);
      assert.equal((await issuesRes.json()).code, 'PROJECT_NOT_CONFIGURED');

      const projectsRes = await (await fetch(`${host.origin}/api/redmine/projects`)).json();
      assert.equal(projectsRes.projects.length, 2);
    } finally {
      host.server.close();
    }

    // Scenario B: legacy user upgraded with stored ctx.credentials key, empty baseUrl, and no custom Profile
    const routes = [];
    const credStore = new Map([['dsh-redmine/default', { kind: 'api-key', key: 'legacy_stored_key_xyz' }]]);
    const mockCtx = {
      config: { baseUrl: '', apiKey: '', defaultProjectId: 0, defaultProjectKey: '' },
      credentials: {
        readRecord: async (k) => credStore.get(k) || null,
        modifyRecord: async (k, fn) => {
          const next = await fn(credStore.get(k) || null);
          if (next === undefined || next === null) credStore.delete(k);
          else credStore.set(k, next);
        },
        deleteRecord: async (k) => credStore.delete(k),
      },
      effect: (fn) => fn(),
      inject: (_deps, fn) => fn(mockCtx),
      webServer: {
        register: ({ path: prefix, handler: fn }) => {
          routes.push({ prefix, fn });
          return () => {};
        },
      },
      tools: { register: () => () => {} },
      sessionProjections: { register: () => () => {} },
    };
    const prevKey = process.env.REDMINE_API_KEY;
    const prevBase = process.env.REDMINE_BASE_URL;
    delete process.env.REDMINE_API_KEY;
    delete process.env.REDMINE_BASE_URL;
    try {
      await redminePlugin.apply(mockCtx, mockCtx.config);
      await new Promise((r) => setTimeout(r, 30)); // allow async credentials probe to settle
      const host2 = await startHttpServer(async (req, res) => {
        for (const r of routes) {
          if ((req.url || '').startsWith(r.prefix)) {
            const handled = await r.fn(req, res);
            if (handled !== false) return;
          }
        }
        res.writeHead(404);
        res.end();
      });
      try {
        const boot2 = await (await fetch(`${host2.origin}/api/redmine/bootstrap`)).json();
        assert.equal(boot2.configured, false);
        assert.equal(boot2.onboarding.showProfileUpgradeBanner, true, 'Legacy stored credentials + missing baseUrl must show upgrade banner');
        assert.equal(boot2.onboarding.missingBaseUrl, true);
        assert.ok(boot2.configMessage.includes('baseUrl'));
      } finally {
        host2.server.close();
      }
    } finally {
      if (prevKey !== undefined) process.env.REDMINE_API_KEY = prevKey;
      if (prevBase !== undefined) process.env.REDMINE_BASE_URL = prevBase;
    }
  } finally {
    mock.server.close();
  }
});

test('V23-10: scripts/check-sanitized.mjs blocks hardcoded cf_N, non-allowlisted URLs, and defaults while permitting allowlist', () => {
  const cfKeyLiteral = ['cf', '106'].join('_');
  const proto = 'https' + '://';
  const badProd = [
    `const field = '${cfKeyLiteral}';`,
    `const DEFAULT_PROJECT_ID = 13;`,
    `const url = '${proto}corp.private-internal.org/redmine/';`,
  ].join('\n');
  const prodViolations = scanContentForViolations('src/sample.js', badProd, { tier: 'production' });
  assert.ok(prodViolations.some((v) => v.includes('hardcoded custom field key')));
  assert.ok(prodViolations.some((v) => v.includes('DEFAULT_PROJECT_ID')));
  assert.ok(prodViolations.some((v) => v.includes('non-allowlisted external URL host')));

  const badUrlSample = `const u = "${proto}${['secret', 'corp', 'net'].join('.')}/api";`;
  assert.ok(
    scanContentForViolations('src/sample.js', badUrlSample, { tier: 'production' }).some((v) =>
      v.includes('non-allowlisted external URL host')
    )
  );
  assert.ok(
    scanContentForViolations('test/sample.test.js', badUrlSample, { tier: 'test' }).some((v) =>
      v.includes('non-allowlisted external URL host')
    )
  );

  // Public allowlist & synthetic test fixtures pass cleanly
  const cleanSample = [
    'const a = "https://redmine.example.com/redmine/";',
    'const b = "https://github.com/catwithoutear/dsh-plugins";',
    'const c = "http://www.w3.org/2000/svg";',
    'const d = "http://127.0.0.1:3000/";',
    'const e = `cf_${id}`;',
  ].join('\n');
  assert.deepEqual(scanContentForViolations('src/clean.js', cleanSample, { tier: 'production' }), []);
  assert.equal(isAllowedHost('redmine.example.com'), true);
  assert.equal(isAllowedHost('www.redmine.org'), true);
  assert.equal(isAllowedHost('private-corp.internal.org'), false);
});
