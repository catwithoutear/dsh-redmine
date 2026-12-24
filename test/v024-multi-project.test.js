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
  REDMINE_SESSION_CONTRACT_STABILITY as PKG_REDMINE_SESSION_CONTRACT_STABILITY,
  REDMINE_SESSION_PROJECTION_KEY as PKG_REDMINE_SESSION_PROJECTION_KEY,
  REDMINE_SESSION_SCHEMA_VERSION as PKG_REDMINE_SESSION_SCHEMA_VERSION,
  readRedmineSessionProjection as pkgReadRedmineSessionProjection,
} from '../src/index.js';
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
import { handleWorkbenchDelegatedClick } from '../web/views/workbench/click-actions.js';
import { currentHierarchyKey, toggleArchivedVersionsFlow } from '../web/views/workbench/status-pool.js';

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
    projectsListHits: 0,
    timeEntryQueries: [],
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
      stats.projectsListHits += 1;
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
      const issueIdParam = u.searchParams.get('issue_id');
      let list = Object.values(issuesById);
      if (issueIdParam) {
        const wanted = new Set(
          issueIdParam
            .split(',')
            .map((s) => Number(s.trim()))
            .filter((n) => Number.isInteger(n) && n > 0)
        );
        list = list.filter((x) => wanted.has(x.id));
      }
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
      stats.timeEntryQueries.push({
        projectId: u.searchParams.get('project_id'),
        from: u.searchParams.get('from'),
        to: u.searchParams.get('to'),
      });
      return sendJsonRes(res, 200, {
        time_entries: [
          {
            id: 6001,
            spent_on: '2026-12-24',
            issue: { id: 903 },
            user: { id: 7, name: 'Dev User' },
            activity: { id: 9, name: '' },
            hours: 2.0,
            comments: 'Gamma entry',
          },
        ],
        total_count: 1,
      });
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

test('V24-08 (P0 #1 & P1 #5): Package entry exports, real DSH ctx/session reader, boolean rejection, and bound instanceBaseUrl preservation', async () => {
  assert.equal(PKG_REDMINE_SESSION_PROJECTION_KEY, REDMINE_SESSION_PROJECTION_KEY);
  assert.equal(PKG_REDMINE_SESSION_SCHEMA_VERSION, REDMINE_SESSION_SCHEMA_VERSION);
  assert.equal(PKG_REDMINE_SESSION_CONTRACT_STABILITY, REDMINE_SESSION_CONTRACT_STABILITY);
  assert.equal(pkgReadRedmineSessionProjection, readRedmineSessionProjection);

  const mock = await startMultiProjectMockRedmine();
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'p01_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      {}
    );
    const client = new RedmineClient(cfg);
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec });
    const projections = new RedmineProjectionService({ guardrails });

    projections.ensureSession('sess-bound');
    projections.ensureSession('sess-unbound');
    const boundSnap = await projections.updateBinding('sess-bound', {
      expectedRev: 1,
      boundIssueId: 901,
      includeSubtree: false,
    });
    assert.equal(boundSnap.boundIssue.timeTracking, true);
    assert.equal(boundSnap.instanceBaseUrl, mock.baseUrl);

    // Real DSH 0.2.3+/0.3.0-rc.1 Cordis ctx with ctx.get('sessionProjections') -> getProjections(session, keys) -> { values }
    const sessionObj = { id: 'sess-bound', workspaceRoot: os.tmpdir() };
    let capturedArgs = null;
    const spService = {
      async getProjections(sess, keys) {
        capturedArgs = { sess, keys };
        return { values: { redmineSession: boundSnap } };
      },
      stateOf() {
        throw new Error('Deprecated stateOf must never be called when getProjections exists');
      },
    };
    const realCordisCtx = {
      inject() {},
      effect() {},
      get(name) {
        if (name === 'sessionProjections') return spService;
        throw new Error(`Unexpected Cordis ctx.get(${String(name)})`);
      },
    };
    const fromCordisCtx = await pkgReadRedmineSessionProjection(realCordisCtx, sessionObj);
    assert.equal(capturedArgs.sess, sessionObj, 'Must pass real session object through without String coercion');
    assert.deepEqual(capturedArgs.keys, ['redmineSession']);
    assert.equal(fromCordisCtx.issueId, 901);
    assert.equal(fromCordisCtx.projectId, 10);

    // Empty `{ values: {} }` must return null AND must NOT fall through to deprecated `stateOf()`!
    let deprecatedStateOfCalls = 0;
    const emptyValuesCtx = {
      sessionProjections: {
        getProjections: async () => ({ values: {} }),
        stateOf: () => {
          deprecatedStateOfCalls += 1;
          return boundSnap;
        },
      },
    };
    assert.equal(await pkgReadRedmineSessionProjection(emptyValuesCtx, sessionObj), null);
    assert.equal(deprecatedStateOfCalls, 0, 'Must never call deprecated stateOf when getProjections exists');

    // Cordis v4 proxy ctx that throws synchronously on direct `.sessionProjections` access must return null safely
    const throwingProxyCtx = {
      inject() {},
      effect() {},
      get(name) {
        if (name === 'sessionProjections') return undefined;
        return undefined;
      },
      get sessionProjections() {
        throw new Error('Cordis proxy throw: service not injected');
      },
    };
    assert.equal(await pkgReadRedmineSessionProjection(throwingProxyCtx, sessionObj), null);

    // Handle `stateOf(session)` + throwing host graceful null + boolean ID rejection
    const handleHost = { stateOf: (sess) => (sess === sessionObj ? boundSnap : null) };
    assert.equal((await pkgReadRedmineSessionProjection(handleHost, sessionObj)).issueId, 901);

    const throwingHost = {
      getProjections: async () => {
        throw new Error('session not loaded');
      },
      stateOf: () => {
        throw new Error('stateOf failed');
      },
    };
    assert.equal(await pkgReadRedmineSessionProjection(throwingHost, sessionObj), null);

    const boolPoisonedHost = {
      getState: () => ({ rev: 1, issueId: true, projectId: true, boundIssue: { id: true, projectId: true } }),
    };
    const sanitizedBool = await pkgReadRedmineSessionProjection(boolPoisonedHost, 'sess-bound');
    assert.equal(sanitizedBool.issueId, null);
    assert.equal(sanitizedBool.projectId, null);

    // P1 #5: Switching client baseUrl preserves already-bound issue's original instanceBaseUrl across timer mutations
    const newInstanceUrl = 'https://instance-b.example.com/redmine/';
    client.updateBaseUrl(newInstanceUrl);
    const afterBaseSwitch = projections.getProjection('sess-bound');
    assert.equal(afterBaseSwitch.instanceBaseUrl, mock.baseUrl, 'Bound session must retain original instanceBaseUrl');
    const afterTimerStart = await projections.updateBinding('sess-bound', {
      expectedRev: 2,
      timerAction: 'start',
    });
    assert.equal(afterTimerStart.instanceBaseUrl, mock.baseUrl, 'Timer update must not overwrite bound instanceBaseUrl');
    const unboundAfterSwitch = projections.getProjection('sess-unbound');
    assert.equal(unboundAfterSwitch.instanceBaseUrl, newInstanceUrl, 'Unbound session reflects current instanceBaseUrl');
  } finally {
    mock.server.close();
  }
});

test('V24-09 (P0 #2 & P2 #2): Cross-project timesheet enforcement blocks disabled-project bypass and allows explicit cross-project logging', async () => {
  const mock = await startMultiProjectMockRedmine();
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'p02_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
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

    // Session A -> Alpha #901 (time_tracking ON); Session B -> Beta #902 (time_tracking OFF)
    projections.ensureSession('sess-a');
    await projections.updateBinding('sess-a', { expectedRev: 1, boundIssueId: 901, includeSubtree: false });
    projections.ensureSession('sess-b');
    await projections.updateBinding('sess-b', { expectedRev: 1, boundIssueId: 902, includeSubtree: false });

    // Detail exposes project-scoped activities cleanly
    const detailAlpha = await guardrails.getIssueDetail(901);
    const detailBeta = await guardrails.getIssueDetail(902);
    assert.deepEqual(detailAlpha.issue.projectActivities, [{ id: 8, name: 'Alpha Coding' }]);
    assert.deepEqual(detailBeta.issue.projectActivities, []);

    // 1. Cross-project bypass attempt: body.project=10 (enabled) with entry targeting #902 (project 20, disabled) MUST fail 403!
    await assert.rejects(
      () =>
        guardrails.commitTimesheet({
          batchIdempotencyKey: 'bypass-attempt-1',
          project: 10,
          entries: [
            { clientEntryId: 'e1', spentOn: '2026-12-24', issueId: 902, hours: 1, activityId: 8, comments: 'bypass' },
          ],
        }),
      (err) => err?.statusCode === 403 && err?.code === 'TIME_TRACKING_DISABLED'
    );

    // 2. Mixed batch [#901 (enabled), #902 (disabled)] MUST also fail 403 before posting anything!
    const postsBefore = mock.stats.timeEntriesCreated.length;
    await assert.rejects(
      () =>
        guardrails.commitTimesheet({
          batchIdempotencyKey: 'mixed-batch-1',
          entries: [
            { clientEntryId: 'e1', spentOn: '2026-12-24', issueId: 901, hours: 1, activityId: 8 },
            { clientEntryId: 'e2', spentOn: '2026-12-24', issueId: 902, hours: 1, activityId: 8 },
          ],
        }),
      (err) => err?.statusCode === 403 && err?.code === 'TIME_TRACKING_DISABLED'
    );
    assert.equal(mock.stats.timeEntriesCreated.length, postsBefore);

    // 3. Agent tool on Session B (bound to Beta #902, disabled) logging explicitly against Alpha #901 MUST SUCCEED!
    const crossLogAllowed = await tools.redmine_log_time(
      { issueId: 901, hours: 1, activityId: 8, comments: 'Cross-project valid work' },
      { session: { id: 'sess-b' } }
    );
    assert.equal(crossLogAllowed.ok, true);

    // 4. Agent tool on Session A (bound to Alpha #901, enabled) logging explicitly against Beta #902 MUST FAIL 403!
    const crossLogBlocked = await tools.redmine_log_time(
      { issueId: 902, hours: 1, activityId: 8, comments: 'Cross-project disabled work' },
      { session: { id: 'sess-a' } }
    );
    assert.equal(crossLogBlocked.ok, false);
    assert.equal(crossLogBlocked.code, 'TIME_TRACKING_DISABLED');

    // 5. P2 #2: HTTP route rejects boolean `project: true` directly with 400 INVALID_PARAMS
    const host = await startHttpServer(async (req, res) => {
      await handler(req, res);
    });
    try {
      const badRes = await fetch(`${host.origin}/api/redmine/timesheet/commit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DSH-Redmine-Client': '1',
        },
        body: JSON.stringify({ batchIdempotencyKey: 'bool-proj', project: true, entries: [] }),
      });
      assert.equal(badRes.status, 400);
      assert.equal((await badRes.json()).code, 'INVALID_PARAMS');
    } finally {
      host.server.close();
    }
  } finally {
    mock.server.close();
  }
});

test('V24-10 (P0 #3, P1 #4 & P2 #4): Path traversal rejection, updateBaseUrl validation & full cross-instance cache clearing, TTL expiry, and project-scoped timesheet query', async () => {
  let nowMs = 1_700_000_000_000;
  const mock = await startMultiProjectMockRedmine();
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'p03_key', defaultProjectId: 10, defaultProjectKey: 'alpha', cacheTtlMs: 1000 },
      {}
    );
    const client = new RedmineClient(cfg, { nowFn: () => nowMs });
    const codec = new TextileMacroCodec({ krokiBaseUrl: '' });
    const guardrails = new DomainGuardrailService({ client, codec, nowFn: () => nowMs });

    // P0 #3: Reject traversal/dot/negative/non-finite/boolean project refs and dot-segments in buildUrl
    for (const badRef of ['..', '.', 'foo..bar', '-1', -1, 0, NaN, Infinity, -Infinity, true, false, {}]) {
      await assert.rejects(
        () => client.resolveProjectRef(badRef),
        (err) => err?.statusCode === 400 && err?.code === 'INVALID_PARAMS',
        `Expected resolveProjectRef(${String(badRef)}) to reject with 400 INVALID_PARAMS`
      );
    }
    assert.throws(
      () => client.buildUrl('projects/../versions.json'),
      (err) => err?.statusCode === 400 && err?.code === 'SUB_URI_VIOLATION'
    );

    // P2 #4: getTimesheet({ project: 'gamma' }) resolves Gamma's project activity catalog (id=9 -> 'Gamma Dev')
    // while keeping user-level personal quota aggregation across projects intact
    const tsGamma = await guardrails.getTimesheet('2026-12-24', '2026-12-24', { project: 'gamma' });
    assert.equal(tsGamma.days[0].entries.length, 1);
    assert.equal(tsGamma.days[0].entries[0].activityName, 'Gamma Dev');

    // P1 #4: Fresh _cachedProjectsList serves from cache; expired _cachedProjectsList triggers fresh listProjects()
    const hits0 = mock.stats.projectsListHits;
    const beta1 = await client.resolveProjectRef('beta');
    assert.equal(beta1.id, 20);
    assert.equal(mock.stats.projectsListHits, hits0, 'Fresh projects catalog must serve from cache');
    nowMs += 2000; // exceed 1000ms cacheTtlMs
    const beta2 = await client.resolveProjectRef('beta');
    assert.equal(beta2.id, 20);
    assert.equal(mock.stats.projectsListHits, hits0 + 1, 'Expired projects catalog must refresh from upstream');

    // Warm user, status, recentHours, and activityDigest caches before baseUrl switch
    await client.getCurrentUser();
    await client.getIssueStatuses();
    await guardrails._getRecentMyHoursMap();
    await guardrails.getActivityDigest('2026-12-20T00:00:00Z');
    assert.ok(client._cachedCurrentUser);
    assert.ok(client._cachedStatuses);
    assert.ok(guardrails._recentHoursCache);
    assert.ok(guardrails._activityDigestCache.size > 0);

    // P1 #4: updateBaseUrl rejects credentials in URL and strips query/hash cleanly while clearing all caches
    assert.throws(
      () => client.updateBaseUrl('https://user:secret@other.example.com/redmine/'),
      (err) => err?.statusCode === 400 && err?.code === 'INVALID_PARAMS'
    );
    client.updateBaseUrl('http://127.0.0.1:1/redmine?leak=1#frag');
    assert.equal(client.baseUrl, 'http://127.0.0.1:1/redmine/');
    assert.equal(client._cachedCurrentUser, null, 'baseUrl switch must clear _cachedCurrentUser');
    assert.equal(client._cachedStatuses, null, 'baseUrl switch must clear _cachedStatuses');

    // Guardrail caches detect client.baseUrl change on next access and never leak old-instance data
    assert.equal(guardrails._recentHoursCache.baseUrl, mock.baseUrl);
    const hoursAfterSwitch = await guardrails._getRecentMyHoursMap();
    assert.equal(hoursAfterSwitch.size, 0, 'Guardrail _getRecentMyHoursMap must not serve stale Instance A hours after baseUrl switch');
    assert.equal(guardrails._recentHoursCache, null, 'Guardrail _recentHoursCache must clear on baseUrl switch');
    await guardrails.getActivityDigest('2026-12-20T00:00:00Z').catch(() => {});
    assert.equal(guardrails._activityDigestCache.size, 0, 'Guardrail _activityDigestCache must clear on baseUrl switch');
  } finally {
    mock.server.close();
  }
});

test('V24-11 (P1 #7, P1 #8 & P2 #3): Workbench same-project click closes menu, toggleArchivedVersionsFlow never cancels loadBootstrapAndIssues, and currentHierarchyKey isolates projects', async () => {
  let resolveArchivedBoot;
  let resolveInitBoot;
  const fakeApi = {
    async getBootstrap({ includeClosedVersions = false } = {}) {
      if (includeClosedVersions) {
        return await new Promise((resolve) => {
          resolveArchivedBoot = () =>
            resolve({
              configured: true,
              projectConfigured: true,
              project: { id: 10, identifier: 'alpha', name: 'Alpha Core' },
              openVersions: [{ id: 101, name: 'Alpha v1.0', status: 'open' }],
              archivedVersionsCount: 1,
              allVersions: [
                { id: 101, name: 'Alpha v1.0', status: 'open' },
                { id: 100, name: 'Alpha v0.9', status: 'closed' },
              ],
              trackers: [{ id: 1, name: 'Bug' }],
              statuses: [{ id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false }],
              activities: [{ id: 8, name: 'Alpha Coding' }],
              capabilities: { timeTracking: true },
              containerIssues: [],
              activeDaySummary: null,
            });
        });
      }
      return await new Promise((resolve) => {
        resolveInitBoot = () =>
          resolve({
            configured: true,
            projectConfigured: true,
            project: { id: 10, identifier: 'alpha', name: 'Alpha Core' },
            openVersions: [{ id: 101, name: 'Alpha v1.0', status: 'open' }],
            archivedVersionsCount: 1,
            trackers: [{ id: 1, name: 'Bug' }],
            statuses: [{ id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false }],
            activities: [{ id: 8, name: 'Alpha Coding' }],
            capabilities: { timeTracking: true },
            containerIssues: [],
            activeDaySummary: null,
          });
      });
    },
    async listIssues() {
      return {
        issues: [
          {
            id: 901,
            projectId: 10,
            subject: 'Alpha #901',
            tracker: { id: 1, name: 'Bug' },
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

  // P1 #8: Start loadBootstrapAndIssues(), then toggleArchivedVersionsFlow() mid-flight;
  // loadBootstrapAndIssues() MUST NOT drop reloadIssues() when init bootstrap resolves!
  const pInit = wb.loadBootstrapAndIssues();
  const pArch = toggleArchivedVersionsFlow(wb);
  resolveInitBoot();
  await pInit;
  assert.deepEqual(wb.state.issues.map((i) => i.id), [901], 'toggleArchivedVersionsFlow must not abort loadBootstrapAndIssues');
  resolveArchivedBoot();
  await pArch;
  assert.equal(wb.state.bootstrap.allVersions.length, 2);

  // P1 #7: Clicking the already-active project closes the project dropdown cleanly
  wb.state.activeProjectId = 10;
  wb.state.openMenuId = 'project';
  const attrs = {
    'data-action': 'pick-project',
    'data-project-id': '10',
    'data-project-key': 'alpha',
  };
  const fakeEvent = {
    target: {
      closest(sel) {
        if (sel === '[data-action]') {
          return {
            getAttribute: (name) => attrs[name] ?? null,
          };
        }
        return null;
      },
    },
    preventDefault() {},
  };
  await handleWorkbenchDelegatedClick(wb, fakeEvent);
  assert.equal(wb.state.openMenuId, null, 'Clicking current project must close the open project menu');

  // P2 #3: currentHierarchyKey distinguishes projects + resetActiveProject resets state & bumps epoch
  const key10 = currentHierarchyKey(wb);
  wb.state.activeProjectId = 20;
  const key20 = currentHierarchyKey(wb);
  assert.notEqual(key10, key20);

  const epochBefore = wb.state.selectionEpoch;
  wb.resetActiveProject();
  assert.equal(wb.state.activeProjectId, null);
  assert.equal(wb.state.selectionEpoch, epochBefore + 1);
  wb.dispose();
});
