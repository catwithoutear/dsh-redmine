import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import test from 'node:test';
import { customFieldKey } from '../src/constants.js';
import {
  findSubissueTemplate,
  getMatchingTransitionRequiredFieldIds,
  resolveProfileForProject,
  validateAndNormalizeProfile,
} from '../src/profile.js';
import { normalizePluginConfig } from '../src/config.js';
import { RedmineClient } from '../src/adapters/redmine-client.js';
import { TextileMacroCodec } from '../src/adapters/textile-macro-codec.js';
import { DomainGuardrailService } from '../src/domain/guardrail-service.js';
import {
  REDMINE_SESSION_CONTRACT_STABILITY,
  REDMINE_SESSION_PROJECTION_KEY,
  REDMINE_SESSION_SCHEMA_VERSION,
  RedmineProjectionService,
  readRedmineSessionProjection,
} from '../src/projections.js';
import { RouteSecurityGuard } from '../src/security.js';
import { createRedmineHttpHandler } from '../src/routes.js';
import { RedmineToolBridge } from '../src/tools.js';
import { RedmineWorkbenchView } from '../web/views/workbench.js';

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

function startMultiProjectMockRedmine() {
  const stats = {
    metaHitsByProject: new Map(),
    wikiRequests: [],
    createdIssues: [],
    timeEntriesCreated: [],
  };
  const projectsById = {
    10: {
      id: 10,
      identifier: 'alpha',
      name: 'Alpha Core',
      trackers: [{ id: 1, name: 'Bug' }, { id: 2, name: 'Feature' }],
      time_entry_activities: [{ id: 8, name: 'Alpha Coding' }],
      enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }, { name: 'wiki' }],
      issue_custom_fields: [{ id: 11, name: 'Branch' }, { id: 13, name: 'Root Cause' }],
    },
    20: {
      id: 20,
      identifier: 'beta',
      name: 'Beta Portal',
      trackers: [{ id: 5, name: 'Support' }],
      time_entry_activities: [],
      enabled_modules: [{ name: 'issue_tracking' }, { name: 'wiki' }], // NO time_tracking!
      issue_custom_fields: [{ id: 11, name: 'Branch' }, { id: 13, name: 'Root Cause' }],
    },
    30: {
      id: 30,
      identifier: 'gamma',
      name: 'Gamma Lab',
      trackers: [{ id: 1, name: 'Bug' }],
      time_entry_activities: [{ id: 9, name: 'Gamma Dev' }],
      enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }],
      issue_custom_fields: [{ id: 11, name: 'Branch' }, { id: 13, name: 'Root Cause' }],
    },
  };

  const issuesById = {
    901: {
      id: 901,
      project: { id: 10, name: 'Alpha Core' },
      tracker: { id: 1, name: 'Bug' },
      status: { id: 2, name: 'In Progress' },
      subject: 'Alpha issue #901',
      description: 'See [[AlphaGuide]]',
      assigned_to: { id: 7, name: 'Dev User' },
      updated_on: '2026-12-24T01:00:00Z',
      custom_fields: [{ id: 11, name: 'Branch', value: 'feat/alpha-901' }, { id: 13, name: 'Root Cause', value: '' }],
      journals: [],
      attachments: [],
      relations: [],
    },
    902: {
      id: 902,
      project: { id: 20, name: 'Beta Portal' },
      tracker: { id: 5, name: 'Support' },
      status: { id: 2, name: 'In Progress' },
      subject: 'Beta issue #902',
      description: 'See [[BetaRunbook]]',
      assigned_to: { id: 7, name: 'Dev User' },
      updated_on: '2026-12-24T02:00:00Z',
      custom_fields: [{ id: 11, name: 'Branch', value: 'feat/beta-902' }, { id: 13, name: 'Root Cause', value: '' }],
      journals: [],
      attachments: [],
      relations: [],
    },
    903: {
      id: 903,
      project: { id: 30, name: 'Gamma Lab' },
      tracker: { id: 1, name: 'Bug' },
      status: { id: 2, name: 'In Progress' },
      subject: 'Gamma issue #903',
      description: 'Gamma detail',
      assigned_to: { id: 7, name: 'Dev User' },
      updated_on: '2026-12-24T03:00:00Z',
      custom_fields: [{ id: 11, name: 'Branch', value: 'feat/gamma-903' }, { id: 13, name: 'Root Cause', value: '' }],
      journals: [],
      attachments: [],
      relations: [],
    },
  };

  const versionsByProject = {
    10: [{ id: 101, name: 'Alpha v1.0', status: 'open' }],
    20: [{ id: 201, name: 'Beta v2.0', status: 'open' }],
    30: [{ id: 301, name: 'Gamma v3.0', status: 'open' }],
  };

  const resolveProjectObj = (seg) => {
    if (projectsById[seg]) return projectsById[seg];
    return Object.values(projectsById).find((p) => p.identifier === seg) || null;
  };

  return startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/redmine/users/current.json') {
      return sendJsonRes(res, 200, { user: { id: 7, login: 'dev', firstname: 'Dev', lastname: 'User' } });
    }
    if (u.pathname === '/redmine/projects.json') {
      return sendJsonRes(res, 200, {
        projects: Object.values(projectsById).map((p) => ({ id: p.id, identifier: p.identifier, name: p.name, status: 1 })),
        total_count: 3,
      });
    }
    const projMetaMatch = /^\/redmine\/projects\/([^/]+)\.json$/.exec(u.pathname);
    if (projMetaMatch) {
      const proj = resolveProjectObj(decodeURIComponent(projMetaMatch[1]));
      if (!proj) return sendJsonRes(res, 404, { errors: ['Not found'] });
      stats.metaHitsByProject.set(proj.id, (stats.metaHitsByProject.get(proj.id) || 0) + 1);
      return sendJsonRes(res, 200, { project: proj });
    }
    const verMatch = /^\/redmine\/projects\/([^/]+)\/versions\.json$/.exec(u.pathname);
    if (verMatch) {
      const proj = resolveProjectObj(decodeURIComponent(verMatch[1]));
      const list = proj ? versionsByProject[proj.id] || [] : [];
      return sendJsonRes(res, 200, { versions: list, total_count: list.length });
    }
    const wikiMatch = /^\/redmine\/projects\/([^/]+)\/wiki\/([^/]+)\.json$/.exec(u.pathname);
    if (wikiMatch) {
      const pSeg = decodeURIComponent(wikiMatch[1]);
      const title = decodeURIComponent(wikiMatch[2]);
      stats.wikiRequests.push({ project: pSeg, title });
      return sendJsonRes(res, 200, {
        wiki_page: {
          title,
          version: 1,
          text: `Wiki from ${pSeg}: ${title}`,
          updated_on: '2026-12-24T00:00:00Z',
          author: { id: 7, name: 'Dev User' },
          attachments: [],
        },
      });
    }
    if (u.pathname === '/redmine/issue_statuses.json') {
      return sendJsonRes(res, 200, {
        issue_statuses: [
          { id: 1, name: 'New', is_closed: false },
          { id: 2, name: 'In Progress', is_closed: false },
          { id: 3, name: 'Resolved', is_closed: false },
          { id: 5, name: 'Closed', is_closed: true },
        ],
      });
    }
    if (u.pathname === '/redmine/issues.json' && req.method === 'GET') {
      const pParam = u.searchParams.get('project_id');
      let list = Object.values(issuesById);
      if (pParam) {
        const proj = resolveProjectObj(pParam);
        list = proj ? list.filter((x) => x.project.id === proj.id) : [];
      }
      return sendJsonRes(res, 200, { issues: list, total_count: list.length });
    }
    if (u.pathname === '/redmine/issues.json' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const created = {
          id: 950 + stats.createdIssues.length,
          project: projectsById[body.issue.project_id] || { id: body.issue.project_id, name: 'Proj' },
          tracker: { id: body.issue.tracker_id, name: 'Test' },
          status: { id: 1, name: 'New' },
          subject: body.issue.subject,
          parent: { id: body.issue.parent_issue_id },
          updated_on: '2026-12-24T04:00:00Z',
          custom_fields: [],
          journals: [],
          attachments: [],
          relations: [],
        };
        stats.createdIssues.push(body.issue);
        issuesById[created.id] = created;
        return sendJsonRes(res, 201, { issue: created });
      });
      return;
    }
    const issueMatch = /^\/redmine\/issues\/(\d+)\.json$/.exec(u.pathname);
    if (issueMatch && req.method === 'GET') {
      const iss = issuesById[Number(issueMatch[1])];
      if (!iss) return sendJsonRes(res, 404, { errors: ['Not found'] });
      return sendJsonRes(res, 200, { issue: iss });
    }
    if (issueMatch && req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const iss = issuesById[Number(issueMatch[1])];
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        // Simulate upstream 422 ONLY when transitioning to Resolved (3) without Root Cause (13) on Alpha (10)
        if (Number(body.issue?.status_id) === 3 && iss.project.id === 10) {
          const cf13 = (body.issue.custom_fields || []).find((c) => Number(c.id) === 13);
          if (!cf13 || !String(cf13.value || '').trim()) {
            return sendJsonRes(res, 422, { errors: ['Root Cause cannot be blank'] });
          }
        }
        if (body.issue?.status_id) {
          iss.status = { id: Number(body.issue.status_id), name: Number(body.issue.status_id) === 3 ? 'Resolved' : 'In Progress' };
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (u.pathname === '/redmine/time_entries.json' && req.method === 'GET') {
      return sendJsonRes(res, 200, { time_entries: [], total_count: 0 });
    }
    if (u.pathname === '/redmine/time_entries.json' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const te = { id: 7000 + stats.timeEntriesCreated.length, ...body.time_entry };
        stats.timeEntriesCreated.push(te);
        return sendJsonRes(res, 201, { time_entry: te });
      });
      return;
    }
    return sendJsonRes(res, 404, { errors: ['Not found'] });
  }).then((srv) => ({ ...srv, baseUrl: `${srv.origin}/redmine/`, stats }));
}

test('V24-01 & V24-02: (instanceBaseUrl, projectId) cache isolation, identifier normalization, baseUrl invalidation, and omitted ?project= backwards compatibility', async () => {
  const mock = await startMultiProjectMockRedmine();
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v24_secret_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });
    const projections = new RedmineProjectionService({ guardrails });
    const securityGuard = new RouteSecurityGuard();
    const handler = createRedmineHttpHandler({ config: cfg, guardrails, projections, securityGuard });

    const host = await startHttpServer(async (req, res) => {
      await handler(req, res);
    });

    try {
      // 1. Omitting ?project= works identically to v0.2.3 (default project #10 Alpha Core)
      const bootDefault = await (await fetch(`${host.origin}/api/redmine/bootstrap`)).json();
      assert.equal(bootDefault.project.id, 10);
      assert.equal(bootDefault.capabilities.timeTracking, true);
      assert.equal(bootDefault.openVersions[0].name, 'Alpha v1.0');
      assert.equal(bootDefault.availableProjects.length, 3);

      const issuesDefault = await (await fetch(`${host.origin}/api/redmine/issues`)).json();
      assert.deepEqual(issuesDefault.issues.map((i) => i.id), [901]);

      // 2. Explicit ?project=beta (string identifier) normalizes to #20 and caches separately from #10
      const bootBeta = await (await fetch(`${host.origin}/api/redmine/bootstrap?project=beta`)).json();
      assert.equal(bootBeta.project.id, 20);
      assert.equal(bootBeta.project.name, 'Beta Portal');
      assert.equal(bootBeta.capabilities.timeTracking, false);
      assert.equal(bootBeta.openVersions[0].name, 'Beta v2.0');
      assert.deepEqual(bootBeta.trackers.map((t) => t.name), ['Support']);

      const issuesBeta = await (await fetch(`${host.origin}/api/redmine/issues?project=20`)).json();
      assert.deepEqual(issuesBeta.issues.map((i) => i.id), [902]);

      // Timesheet disabled for project 20 but still enabled for default project 10!
      const tsBeta = await fetch(`${host.origin}/api/redmine/timesheet?project=20&from=2026-12-20&to=2026-12-24`);
      assert.equal(tsBeta.status, 403);
      assert.equal((await tsBeta.json()).code, 'TIME_TRACKING_DISABLED');

      const tsAlpha = await fetch(`${host.origin}/api/redmine/timesheet?from=2026-12-20&to=2026-12-24`);
      assert.equal(tsAlpha.status, 200);

      // 3. Cached metadata hit for #10 and #20 without cross-contamination
      const hitsBefore = mock.stats.metaHitsByProject.get(10);
      await client.getProjectMetadata({ project: 10 });
      assert.equal(mock.stats.metaHitsByProject.get(10), hitsBefore, 'Project #10 metadata must stay cached independently');

      // 4. Changing normalized baseUrl wipes entire previous instance cache bucket!
      assert.ok(client._projectMetaCache.size >= 2);
      assert.ok(client._versionsCache.size >= 2);
      assert.ok(client._sprintPoolCache.size >= 2);
      client.updateBaseUrl('https://other-instance.example.com/redmine');
      assert.equal(client.baseUrl, 'https://other-instance.example.com/redmine/');
      assert.equal(client._projectMetaCache.size, 0, 'Changing baseUrl must wipe old projectMeta cache bucket');
      assert.equal(client._versionsCache.size, 0, 'Changing baseUrl must wipe old versions cache bucket');
      assert.equal(client._sprintPoolCache.size, 0, 'Changing baseUrl must wipe old sprintPool cache bucket');
      assert.equal(client._issueByIdCache.size, 0, 'Changing baseUrl must wipe old issueById cache bucket');
    } finally {
      host.server.close();
    }
  } finally {
    mock.server.close();
  }
});

test('V24-03: Profile projectOverrides[] activates omission=inherit vs explicit []=disable across transitions and subissue templates', async () => {
  const mock = await startMultiProjectMockRedmine();
  try {
    const profile = validateAndNormalizeProfile({
      schemaVersion: 2,
      name: 'override-test-profile',
      instanceBaseUrl: mock.baseUrl,
      fieldMapping: { branchFieldId: 11 },
      fieldMeta: [
        { id: 11, expectedName: 'Branch', format: 'string' },
        { id: 13, expectedName: 'Root Cause', format: 'string' },
      ],
      transitionRequiredFields: [
        { fromStatusIds: [2], toStatusIds: [3], requiredFieldIds: [13] },
      ],
      subissueTemplates: [
        { key: 'test', label: 'Create Test', trackerId: 2, copyFieldIds: [11], subjectPrefix: '[Test] ' },
      ],
      projectOverrides: [
        // Project 10: omits transitionRequiredFields (INHERIT!) and sets subissueTemplates: [] (DISABLE!)
        { projectId: 10, subissueTemplates: [] },
        // Project 20: sets transitionRequiredFields: [] (DISABLE!) and omits subissueTemplates (INHERIT!)
        { projectId: 20, transitionRequiredFields: [] },
      ],
    }).profile;

    // Pure helper verification
    assert.deepEqual(getMatchingTransitionRequiredFieldIds(profile, { projectId: 10, fromStatusId: 2, toStatusId: 3 }), [13]);
    assert.deepEqual(getMatchingTransitionRequiredFieldIds(profile, { projectId: 20, fromStatusId: 2, toStatusId: 3 }), []);
    assert.deepEqual(getMatchingTransitionRequiredFieldIds(profile, { projectId: 30, fromStatusId: 2, toStatusId: 3 }), [13]);

    assert.equal(findSubissueTemplate(profile, 'test', { projectId: 10 }), null);
    assert.ok(findSubissueTemplate(profile, 'test', { projectId: 20 }));
    assert.ok(findSubissueTemplate(profile, 'test', { projectId: 30 }));
    assert.equal(resolveProfileForProject(profile, 30), profile);

    // End-to-end enforcement via DomainGuardrailService
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'override_key', defaultProjectId: 10, defaultProjectKey: 'alpha', profile },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });

    const boot10 = await guardrails.getBootstrap({ project: 10 });
    assert.equal(boot10.capabilities.hasTestSubissueTemplate, false, 'Project 10 disabled test subissue template via []');
    const boot20 = await guardrails.getBootstrap({ project: 20 });
    assert.equal(boot20.capabilities.hasTestSubissueTemplate, true, 'Project 20 inherited test subissue template by omission');

    // Project 10 (#901): createTestSubissue disabled by projectOverrides[].subissueTemplates: []
    await assert.rejects(
      () => guardrails.createTestSubissue(901, { subject: 'Should fail on Alpha' }),
      (err) => err?.statusCode === 422 && err?.code === 'SUBISSUE_TEMPLATE_NOT_CONFIGURED'
    );

    // Project 20 (#902): createTestSubissue inherited and succeeds using parent issue's own project #20!
    const createdOnBeta = await guardrails.createTestSubissue(902, { subject: 'Verify Beta' });
    assert.ok(createdOnBeta.id > 0);
    assert.equal(mock.stats.createdIssues[0].project_id, 20);

    // Project 10 (#901): transition 2->3 requires cf_13 (inherited) -> 422 MISSING_REQUIRED_FIELDS
    await assert.rejects(
      () => guardrails.updateIssue(901, { statusId: 3 }),
      (err) =>
        err?.statusCode === 422 &&
        err?.code === 'MISSING_REQUIRED_FIELDS' &&
        err.payload.missingFields.some((f) => f.key === customFieldKey(13))
    );

    // Project 20 (#902): transition 2->3 succeeds without cf_13 because projectOverrides[].transitionRequiredFields: []
    const updatedBeta = await guardrails.updateIssue(902, { statusId: 3 });
    assert.equal(updatedBeta.status.id, 3);
  } finally {
    mock.server.close();
  }
});

test('V24-04: Rapid concurrent workbench project switching aborts stale requests and drops late responses via selectionEpoch', async () => {
  const abortedSignals = [];
  let resolveSlowBoot;
  let bootCallCount = 0;

  const fakeApi = {
    async getBootstrap({ project, signal } = {}) {
      bootCallCount += 1;
      if (signal) {
        signal.addEventListener('abort', () => abortedSignals.push(project));
      }
      if (project === 10) {
        // Slow project A response — resolves AFTER project B finishes!
        return await new Promise((resolve) => {
          resolveSlowBoot = () =>
            resolve({
              configured: true,
              projectConfigured: true,
              project: { id: 10, identifier: 'alpha', name: 'Alpha Core' },
              availableProjects: [
                { id: 10, identifier: 'alpha', name: 'Alpha Core' },
                { id: 20, identifier: 'beta', name: 'Beta Portal' },
              ],
              openVersions: [{ id: 101, name: 'Alpha v1.0', status: 'open' }],
              archivedVersionsCount: 0,
              trackers: [{ id: 1, name: 'Bug' }],
              statuses: [{ id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false }],
              activities: [{ id: 8, name: 'Alpha Coding' }],
              capabilities: { timeTracking: true },
              containerIssues: [],
              activeDaySummary: null,
            });
        });
      }
      // Fast project B response
      return {
        configured: true,
        projectConfigured: true,
        project: { id: 20, identifier: 'beta', name: 'Beta Portal' },
        availableProjects: [
          { id: 10, identifier: 'alpha', name: 'Alpha Core' },
          { id: 20, identifier: 'beta', name: 'Beta Portal' },
        ],
        openVersions: [{ id: 201, name: 'Beta v2.0', status: 'open' }],
        archivedVersionsCount: 0,
        trackers: [{ id: 5, name: 'Support' }],
        statuses: [{ id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false }],
        activities: [],
        capabilities: { timeTracking: false },
        containerIssues: [],
        activeDaySummary: null,
      };
    },
    async listIssues({ project } = {}) {
      return {
        issues: [
          {
            id: project === 20 ? 902 : 901,
            projectId: project || 10,
            subject: project === 20 ? 'Beta Only Issue' : 'Alpha Only Issue',
            tracker: { id: project === 20 ? 5 : 1, name: project === 20 ? 'Support' : 'Bug' },
            status: { id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false },
            assignees: [],
            customFields: {},
            mySprintSpentHours: 0,
            issueTotalSpentHours: 0,
          },
        ],
        trackerCounts: { 0: 1 },
        sprintProgress: { doneCount: 0, totalCount: 1 },
        poolTruncated: false,
        totalUpstreamCount: 1,
      };
    },
  };

  const wb = new RedmineWorkbenchView({
    mountEl: { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] },
    apiClient: fakeApi,
  });

  // Start slow Project 10 load
  wb.state.activeProjectId = 10;
  wb.state.selectionEpoch = 1;
  const pSlow = wb.loadBootstrapAndIssues();

  // Immediately switch to Project 20 before Project 10 finishes!
  wb.state.selectionEpoch = 2;
  wb.state.activeProjectId = 20;
  const pFast = wb.loadBootstrapAndIssues();

  await pFast;
  assert.equal(wb.state.bootstrap.project.id, 20);
  assert.equal(wb.state.bootstrap.capabilities.timeTracking, false);
  assert.deepEqual(wb.state.issues.map((i) => i.id), [902]);
  assert.ok(abortedSignals.includes(10), 'Switching projects must abort in-flight bootstrap AbortController');

  // Even when the slow mock ignores abort and resolves late, selectionEpoch drops it cleanly!
  resolveSlowBoot();
  await pSlow;
  assert.equal(bootCallCount, 2);
  assert.equal(wb.state.bootstrap.project.id, 20, 'Late Project 10 response must never overwrite Project 20 state');
  assert.deepEqual(wb.state.issues.map((i) => i.id), [902]);
  wb.dispose();
});

test('V24-05 & V24-06: Multi-session context isolation (workbench view never pollutes another session) & cross-project issue detail isolation', async () => {
  const mock = await startMultiProjectMockRedmine();
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'multi_sess_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });
    const projections = new RedmineProjectionService({ guardrails });
    const securityGuard = new RouteSecurityGuard();
    const handler = createRedmineHttpHandler({ config: cfg, guardrails, projections, securityGuard });
    const toolBridge = new RedmineToolBridge({ config: cfg, guardrails, projections });
    const tools = toolBridge.createToolHandlers();

    // Bind Session A to Alpha (#901, project 10, time_tracking ON)
    projections.ensureSession('sess-a');
    await projections.updateBinding('sess-a', { expectedRev: 1, boundIssueId: 901, includeSubtree: false });

    // Bind Session B to Beta (#902, project 20, time_tracking OFF)
    projections.ensureSession('sess-b');
    await projections.updateBinding('sess-b', { expectedRev: 1, boundIssueId: 902, includeSubtree: false });

    const host = await startHttpServer(async (req, res) => {
      await handler(req, res);
    });
    try {
      // Workbench UI switches view to Project 20 (Beta) — must NOT mutate any global server state!
      const wbBetaBoot = await (await fetch(`${host.origin}/api/redmine/bootstrap?project=20`)).json();
      assert.equal(wbBetaBoot.project.id, 20);
      const wbBetaIssues = await (await fetch(`${host.origin}/api/redmine/issues?project=20`)).json();
      assert.deepEqual(wbBetaIssues.issues.map((i) => i.id), [902]);

      // Meanwhile Session A calls without ?project= still resolve strictly to Session A's bound project #10!
      const sessABoot = await (await fetch(`${host.origin}/api/redmine/bootstrap?sessionId=sess-a`)).json();
      assert.equal(sessABoot.project.id, 10);
      const sessAIssues = await (await fetch(`${host.origin}/api/redmine/issues?sessionId=sess-a`)).json();
      assert.deepEqual(sessAIssues.issues.map((i) => i.id), [901]);

      // Unbound default request without ?project= or ?sessionId= still resolves to plugin default #10!
      const defaultIssues = await (await fetch(`${host.origin}/api/redmine/issues`)).json();
      assert.deepEqual(defaultIssues.issues.map((i) => i.id), [901]);

      // Agent tool `redmine_log_time` on Session A inherits bound project #10 -> succeeds!
      const logA = await tools.redmine_log_time(
        { hours: 1, activityId: 8, comments: 'Alpha work' },
        { session: { id: 'sess-a' } }
      );
      assert.equal(logA.ok, true);

      // Agent tool `redmine_log_time` on Session B inherits bound project #20 (no time_tracking) -> TIME_TRACKING_DISABLED!
      const logB = await tools.redmine_log_time(
        { hours: 1, activityId: 8, comments: 'Beta work' },
        { session: { id: 'sess-b' } }
      );
      assert.equal(logB.ok, false);
      assert.equal(logB.code, 'TIME_TRACKING_DISABLED');

      // Explicit string identifier `project: 'beta'` on Session A normalizes to #20 -> TIME_TRACKING_DISABLED!
      const logExplicitBeta = await tools.redmine_log_time(
        { project: 'beta', hours: 1, activityId: 8 },
        { session: { id: 'sess-a' } }
      );
      assert.equal(logExplicitBeta.ok, false);
      assert.equal(logExplicitBeta.code, 'TIME_TRACKING_DISABLED');

      // Cross-project issue detail isolation (#902 from Beta while default project is Alpha #10):
      // Wiki MUST fetch from Beta's project wiki, and projectCapabilities.timeTracking MUST be false!
      mock.stats.wikiRequests.length = 0;
      const crossDetail = await guardrails.getIssueDetail(902, { includeWiki: true, includeSubtree: false });
      assert.equal(crossDetail.issue.projectId, 20);
      assert.equal(crossDetail.issue.projectName, 'Beta Portal');
      assert.equal(crossDetail.issue.projectCapabilities.timeTracking, false);
      assert.equal(mock.stats.wikiRequests.length, 1);
      assert.equal(mock.stats.wikiRequests[0].project, 'beta');
      assert.equal(mock.stats.wikiRequests[0].title, 'BetaRunbook');
      assert.ok(crossDetail.issue.linkedWiki.rawTextile.includes('Wiki from beta'));
    } finally {
      host.server.close();
    }
  } finally {
    mock.server.close();
  }
});

test('V24-07: redmineSession v1-provisional projection contract snapshot, additive compatibility, and dual-host readRedmineSessionProjection', async () => {
  const mock = await startMultiProjectMockRedmine();
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'proj_secret_do_not_leak', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });
    const projections = new RedmineProjectionService({ guardrails });

    // 1. Unbound empty state snapshot
    projections.ensureSession('sess-contract', { workspaceRoot: os.tmpdir() });
    const emptySnap = projections.getProjection('sess-contract');
    assert.equal(emptySnap.schemaVersion, REDMINE_SESSION_SCHEMA_VERSION);
    assert.equal(emptySnap.contractStability, REDMINE_SESSION_CONTRACT_STABILITY);
    assert.equal(emptySnap.rev, 1);
    assert.equal(emptySnap.hasWorkspace, true);
    assert.equal(emptySnap.instanceBaseUrl, mock.baseUrl);
    assert.equal(emptySnap.projectId, null);
    assert.equal(emptySnap.issueId, null);
    assert.equal(emptySnap.updatedOn, null);
    assert.equal(emptySnap.boundIssue, null);
    assert.deepEqual(emptySnap.linkedTaskGroup, []);
    assert.equal(emptySnap.timer.running, false);

    // 2. Bind cross-project issue #902 (project 20) -> populates instanceBaseUrl, projectId, issueId, updatedOn without leaking apiKey
    const boundSnap = await projections.updateBinding('sess-contract', {
      expectedRev: 1,
      boundIssueId: 902,
      includeSubtree: false,
    });
    assert.equal(boundSnap.schemaVersion, 1);
    assert.equal(boundSnap.contractStability, 'v1-provisional');
    assert.equal(boundSnap.rev, 2);
    assert.equal(boundSnap.instanceBaseUrl, mock.baseUrl);
    assert.equal(boundSnap.projectId, 20);
    assert.equal(boundSnap.issueId, 902);
    assert.equal(boundSnap.updatedOn, '2026-12-24T02:00:00Z');
    assert.equal(boundSnap.boundIssue.id, 902);
    assert.equal(boundSnap.boundIssue.projectId, 20);
    assert.equal(boundSnap.boundIssue.projectName, 'Beta Portal');
    assert.equal(JSON.stringify(boundSnap).includes('proj_secret_do_not_leak'), false);

    // 3. Dual-host readers: DSH 0.2.3+/0.3.0-rc.1 `getProjections()` (Map & plain obj), async handle `get()`, legacy `stateOf()` / `getState()`
    const dshMapHost = {
      getProjections: async () => new Map([[REDMINE_SESSION_PROJECTION_KEY, boundSnap]]),
    };
    const dshObjHost = {
      getProjections: async () => ({ [REDMINE_SESSION_PROJECTION_KEY]: boundSnap }),
    };
    const asyncHandle = {
      get: async () => boundSnap,
    };
    const legacyStateOfHost = {
      stateOf: (sid, key) => (sid === 'sess-contract' && key === REDMINE_SESSION_PROJECTION_KEY ? boundSnap : null),
    };
    const legacyPreV24Host = {
      getState: () => ({
        rev: 3,
        hasWorkspace: false,
        boundIssue: { id: 901, projectId: 10, updatedOnUtc: '2026-12-24T01:00:00Z', trackerName: 'Bug', subject: 'Old' },
        linkedTaskGroup: [],
        timer: { running: false, accumulatedSec: 0, lastResumedAtMs: null, serverNowMs: 1 },
      }),
    };

    for (const reader of [dshMapHost, dshObjHost, asyncHandle, legacyStateOfHost]) {
      const read = await readRedmineSessionProjection(reader, 'sess-contract');
      assert.equal(read.schemaVersion, 1);
      assert.equal(read.contractStability, 'v1-provisional');
      assert.equal(read.instanceBaseUrl, mock.baseUrl);
      assert.equal(read.projectId, 20);
      assert.equal(read.issueId, 902);
      assert.equal(read.updatedOn, '2026-12-24T02:00:00Z');
    }

    // Legacy pre-v0.2.4 snapshot backfill
    const backfilled = await readRedmineSessionProjection(legacyPreV24Host, 'sess-contract');
    assert.equal(backfilled.schemaVersion, 1);
    assert.equal(backfilled.contractStability, 'v1-provisional');
    assert.equal(backfilled.projectId, 10);
    assert.equal(backfilled.issueId, 901);
    assert.equal(backfilled.updatedOn, '2026-12-24T01:00:00Z');

    // 4. Unbinding returns cleanly to empty null locators
    const unboundSnap = await projections.updateBinding('sess-contract', {
      expectedRev: 2,
      boundIssueId: null,
    });
    assert.equal(unboundSnap.rev, 3);
    assert.equal(unboundSnap.projectId, null);
    assert.equal(unboundSnap.issueId, null);
    assert.equal(unboundSnap.updatedOn, null);
    assert.equal(unboundSnap.boundIssue, null);
  } finally {
    mock.server.close();
  }
});
