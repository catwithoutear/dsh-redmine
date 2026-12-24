import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BranchIssueRecommender,
  CloseoutActionService,
  CloseoutLedgerStore,
  DomainGuardrailService,
  RedmineClient,
  RedmineProjectionService,
  TextileMacroCodec,
  createRedminePluginRuntime,
  extractCandidateIssueIdsFromBranch,
} from '../src/index.js';
import { DSH_ROUTE_DESCRIPTORS } from '../src/routes.js';
import { normalizePluginConfig } from '../src/config.js';
import { validateAndNormalizeProfile } from '../src/profile.js';
import { customFieldKey } from '../src/constants.js';
import { RedmineCompanionBar } from '../web/views/companion-bar.js';

function startHttpServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, origin: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function startV26MockRedmine() {
  const stats = {
    issueQueries: [],
    postTimeEntryCount: 0,
    deleteTimeEntryIds: [],
    putIssueCount: 0,
    nextTimeEntryId: 8002,
    nextJournalId: 701,
    failNextPutWith422: false,
    failNextTimeEntryPostWith422: false,
    failGetTimeEntriesWith500: false,
    failGetIssueWith500: false,
    forceTimeEntriesTotalCount: 0,
    delayNextPutMs: 0,
    timeoutAfterCommitStep1: false,
    timeoutBeforeCommitStep1: false,
    timeoutAfterCommitStep2: false,
    dropCfOnClosedStatus: false,
  };

  const projectsById = {
    10: {
      id: 10,
      identifier: 'alpha',
      name: 'Alpha Core',
      trackers: [{ id: 1, name: 'Bug' }, { id: 2, name: 'Feature' }],
      time_entry_activities: [{ id: 8, name: 'Development' }],
      enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }],
      issue_custom_fields: [
        { id: 11, name: 'Branch' },
        { id: 13, name: 'Root Cause' },
      ],
    },
    20: {
      id: 20,
      identifier: 'beta',
      name: 'Beta No-Time',
      trackers: [{ id: 1, name: 'Bug' }],
      time_entry_activities: [],
      enabled_modules: [{ name: 'issue_tracking' }], // NO time_tracking
      issue_custom_fields: [{ id: 11, name: 'Branch' }],
    },
  };

  const timeEntries = [
    // Pre-existing valid historical entry with same tuple on 2026-12-20 (`id = 8001`)
    {
      id: 8001,
      project: { id: 10, name: 'Alpha Core' },
      issue: { id: 1001 },
      user: { id: 7, name: 'Dev User' },
      activity: { id: 8, name: 'Development' },
      hours: 2.0,
      comments: 'Historical work',
      spent_on: '2026-12-20',
    },
  ];

  const issuesById = {
    1001: {
      id: 1001,
      project: { id: 10, name: 'Alpha Core' },
      tracker: { id: 1, name: 'Bug' },
      status: { id: 2, name: 'In Progress' },
      priority: { id: 2, name: 'Normal' },
      subject: 'Fix race in closeout',
      description: 'Details',
      assigned_to: { id: 7, name: 'Dev User' },
      updated_on: '2026-12-24T08:00:00Z',
      allowed_statuses: [
        { id: 2, name: 'In Progress' },
        { id: 3, name: 'Resolved' },
        { id: 5, name: 'Closed' },
      ],
      custom_fields: [
        { id: 11, name: 'Branch', value: 'feat/1001-closeout' },
        { id: 13, name: 'Root Cause', value: '' },
      ],
      journals: [
        { id: 501, user: { id: 7, name: 'Dev User' }, created_on: '2026-12-24T07:00:00Z', notes: 'Initial note', details: [] },
      ],
      attachments: [],
      relations: [],
    },
    1002: {
      id: 1002,
      project: { id: 10, name: 'Alpha Core' },
      tracker: { id: 2, name: 'Feature' },
      status: { id: 2, name: 'In Progress' },
      priority: { id: 2, name: 'Normal' },
      subject: 'Note-less status transition issue',
      description: 'Feature desc',
      assigned_to: { id: 7, name: 'Dev User' },
      updated_on: '2026-12-24T08:30:00Z',
      allowed_statuses: [
        { id: 2, name: 'In Progress' },
        { id: 5, name: 'Closed' },
      ],
      custom_fields: [{ id: 11, name: 'Branch', value: 'feat/custom-branch-match' }],
      journals: [
        { id: 601, user: { id: 7, name: 'Dev User' }, created_on: '2026-12-24T07:30:00Z', notes: 'Prior', details: [] },
      ],
      attachments: [],
      relations: [],
    },
    2001: {
      id: 2001,
      project: { id: 20, name: 'Beta No-Time' },
      tracker: { id: 1, name: 'Bug' },
      status: { id: 2, name: 'In Progress' },
      priority: { id: 2, name: 'Normal' },
      subject: 'Beta issue without time tracking',
      description: '',
      assigned_to: { id: 7, name: 'Dev User' },
      updated_on: '2026-12-24T08:40:00Z',
      allowed_statuses: [
        { id: 2, name: 'In Progress' },
        { id: 3, name: 'Resolved' },
      ],
      custom_fields: [{ id: 11, name: 'Branch', value: 'feat/beta-only' }],
      journals: [],
      attachments: [],
      relations: [],
    },
  };

  return startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/redmine/users/current.json') {
      return sendJson(res, 200, { user: { id: 7, login: 'dev', firstname: 'Dev', lastname: 'User' } });
    }
    if (u.pathname === '/redmine/projects.json') {
      return sendJson(res, 200, {
        projects: Object.values(projectsById).map((p) => ({ id: p.id, identifier: p.identifier, name: p.name, status: 1 })),
        total_count: 2,
      });
    }
    const pm = /^\/redmine\/projects\/([^/]+)\.json$/.exec(u.pathname);
    if (pm) {
      const seg = decodeURIComponent(pm[1]);
      const p = projectsById[seg] || Object.values(projectsById).find((x) => x.identifier === seg);
      if (!p) return sendJson(res, 404, { errors: ['Not found'] });
      return sendJson(res, 200, { project: p });
    }
    if (u.pathname === '/redmine/issue_statuses.json') {
      return sendJson(res, 200, {
        issue_statuses: [
          { id: 1, name: 'New', is_closed: false },
          { id: 2, name: 'In Progress', is_closed: false },
          { id: 3, name: 'Resolved', is_closed: false },
          { id: 5, name: 'Closed', is_closed: true },
        ],
      });
    }
    if (u.pathname === '/redmine/issues.json' && req.method === 'GET') {
      stats.issueQueries.push(u.search);
      const issueIdParam = u.searchParams.get('issue_id');
      const cf11Param = u.searchParams.get(customFieldKey(11));
      const limit = Number(u.searchParams.get('limit') || 25);
      let list = Object.values(issuesById);
      if (issueIdParam) {
        const wanted = new Set(issueIdParam.split(',').map((s) => Number(s.trim())));
        list = list.filter((x) => wanted.has(x.id));
      }
      if (cf11Param) {
        list = list.filter((x) =>
          (x.custom_fields || []).some((c) => c.id === 11 && String(c.value).toLowerCase() === cf11Param.toLowerCase())
        );
      }
      // Simulate large total_count (250) on bounded scan queries so tests verify single-page <= 100 cap!
      const totalCount = !issueIdParam && !cf11Param ? 250 : list.length;
      return sendJson(res, 200, { issues: list.slice(0, limit), total_count: totalCount });
    }
    const im = /^\/redmine\/issues\/(\d+)\.json$/.exec(u.pathname);
    if (im && req.method === 'GET') {
      if (stats.failGetIssueWith500) {
        return sendJson(res, 500, { errors: ['Mock GET issue 500'] });
      }
      const iss = issuesById[Number(im[1])];
      if (!iss) return sendJson(res, 404, { errors: ['Not found'] });
      return sendJson(res, 200, { issue: iss });
    }
    if (im && req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        if (stats.delayNextPutMs > 0) {
          const ms = stats.delayNextPutMs;
          stats.delayNextPutMs = 0;
          await new Promise((r) => setTimeout(r, ms));
        }
        stats.putIssueCount += 1;
        const iss = issuesById[Number(im[1])];
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (stats.failNextPutWith422) {
          stats.failNextPutWith422 = false;
          return sendJson(res, 422, { errors: ['Root Cause cannot be blank (server hook)'] });
        }
        const details = [];
        if (body.issue?.status_id && Number(body.issue.status_id) !== iss.status.id) {
          details.push({
            property: 'attr',
            name: 'status_id',
            old_value: String(iss.status.id),
            new_value: String(body.issue.status_id),
          });
          const statusNames = { 1: 'New', 2: 'In Progress', 3: 'Resolved', 5: 'Closed' };
          iss.status = { id: Number(body.issue.status_id), name: statusNames[Number(body.issue.status_id)] || 'Updated' };
        }
        if (Array.isArray(body.issue?.custom_fields)) {
          for (const cf of body.issue.custom_fields) {
            // Simulate closed-status readonly custom field silently dropped by Redmine
            if (stats.dropCfOnClosedStatus && iss.status.id === 5) {
              continue;
            }
            const existing = iss.custom_fields.find((x) => x.id === Number(cf.id));
            const oldVal = existing ? String(existing.value || '') : '';
            if (Array.isArray(cf.value)) {
              const prevArr = Array.isArray(existing?.value) ? existing.value.map(String) : [];
              const nextArr = cf.value.map(String);
              if (existing) existing.value = nextArr;
              else iss.custom_fields.push({ id: Number(cf.id), name: `CF${cf.id}`, value: nextArr });
              for (const added of nextArr.filter((v) => !prevArr.includes(v))) {
                details.push({ property: 'cf', name: String(cf.id), old_value: null, new_value: added });
              }
            } else {
              const unchanged = existing && String(existing.value ?? '') === String(cf.value ?? '');
              if (existing) existing.value = cf.value;
              else iss.custom_fields.push({ id: Number(cf.id), name: `CF${cf.id}`, value: cf.value });
              if (!unchanged) {
                details.push({
                  property: 'cf',
                  name: String(cf.id),
                  old_value: oldVal,
                  new_value: String(cf.value),
                });
              }
            }
          }
        }
        // Redmine normalizes notes newlines to `\r\n`
        const storedNotes = body.issue?.notes ? String(body.issue.notes).replace(/\n/g, '\r\n') : '';
        iss.journals.push({
          id: stats.nextJournalId++,
          user: { id: 7, name: 'Dev User' },
          created_on: '2026-12-24T09:00:00Z',
          notes: storedNotes,
          details,
        });
        iss.updated_on = '2026-12-24T09:00:00Z';

        if (stats.timeoutAfterCommitStep2) {
          stats.timeoutAfterCommitStep2 = false;
          return sendJson(res, 504, { errors: ['Gateway Timeout after commit'] });
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (u.pathname === '/redmine/time_entries.json' && req.method === 'GET') {
      if (stats.failGetTimeEntriesWith500) {
        return sendJson(res, 500, { errors: ['Mock GET time_entries 500'] });
      }
      const issueIdParam = u.searchParams.get('issue_id');
      const from = u.searchParams.get('from');
      const to = u.searchParams.get('to');
      let list = [...timeEntries];
      if (issueIdParam) list = list.filter((e) => e.issue.id === Number(issueIdParam));
      if (from) list = list.filter((e) => e.spent_on >= from);
      if (to) list = list.filter((e) => e.spent_on <= to);
      if (stats.forceTimeEntriesTotalCount > 0) {
        const pageSize = Math.min(100, Math.max(1, Number(u.searchParams.get('limit') || 100)));
        const offset = Math.max(0, Number(u.searchParams.get('offset') || 0));
        const synth = Array.from({ length: pageSize }, (_, idx) => ({
          id: 90_000 + offset + idx,
          project: { id: 10, name: 'Alpha Core' },
          issue: { id: 1001 },
          user: { id: 7, name: 'Dev User' },
          activity: { id: 8, name: 'Development' },
          hours: 0.5,
          comments: `overflow-${offset + idx}`,
          spent_on: '2026-12-20',
        }));
        return sendJson(res, 200, { time_entries: synth, total_count: stats.forceTimeEntriesTotalCount });
      }
      return sendJson(res, 200, { time_entries: list, total_count: list.length });
    }
    if (u.pathname === '/redmine/time_entries.json' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        stats.postTimeEntryCount += 1;
        if (stats.failNextTimeEntryPostWith422) {
          stats.failNextTimeEntryPostWith422 = false;
          return sendJson(res, 422, { errors: ['Activity is invalid'] });
        }
        if (stats.timeoutBeforeCommitStep1) {
          stats.timeoutBeforeCommitStep1 = false;
          return sendJson(res, 504, { errors: ['Gateway Timeout BEFORE commit'] });
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const te = {
          id: stats.nextTimeEntryId++,
          project: { id: 10, name: 'Alpha Core' },
          issue: { id: Number(body.time_entry.issue_id) },
          user: { id: 7, name: 'Dev User' },
          activity: { id: Number(body.time_entry.activity_id), name: 'Development' },
          hours: Number(body.time_entry.hours),
          comments: String(body.time_entry.comments || ''),
          spent_on: String(body.time_entry.spent_on),
        };
        timeEntries.push(te);
        if (stats.timeoutAfterCommitStep1) {
          stats.timeoutAfterCommitStep1 = false;
          return sendJson(res, 504, { errors: ['Gateway Timeout AFTER commit'] });
        }
        return sendJson(res, 201, { time_entry: te });
      });
      return;
    }
    const delTeMatch = /^\/redmine\/time_entries\/(\d+)\.json$/.exec(u.pathname);
    if (delTeMatch && req.method === 'DELETE') {
      const tid = Number(delTeMatch[1]);
      stats.deleteTimeEntryIds.push(tid);
      const idx = timeEntries.findIndex((e) => e.id === tid);
      if (idx >= 0) timeEntries.splice(idx, 1);
      res.writeHead(204);
      res.end();
      return;
    }
    return sendJson(res, 404, { errors: ['Not found'] });
  }).then((srv) => ({ ...srv, baseUrl: `${srv.origin}/redmine/`, stats, timeEntries, issuesById }));
}

test('V26-01: Local Git branch auto-recommend respects per-session workingDirectory, <= 100 bounded scan when non-filterable, and filterable=true direct query', async () => {
  assert.deepEqual(extractCandidateIssueIdsFromBranch('feat/#1001-fix-closeout'), [1001]);
  assert.deepEqual(extractCandidateIssueIdsFromBranch('fix/bug-2048-race'), [2048]);
  assert.deepEqual(extractCandidateIssueIdsFromBranch('main'), []);
  assert.deepEqual(extractCandidateIssueIdsFromBranch('release/20261224-nightly'), []);

  const mock = await startV26MockRedmine();
  try {
    // Profile with branchFieldId = 11, filterable: 'unknown' -> MUST use single-page bounded <= 100 scan!
    const profileNonFilterable = validateAndNormalizeProfile({
      schemaVersion: 2,
      name: 'non-filterable-branch',
      instanceBaseUrl: mock.baseUrl,
      fieldMapping: { branchFieldId: 11 },
      fieldMeta: [{ id: 11, expectedName: 'Branch', format: 'string', filterable: 'unknown' }],
    }).profile;

    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v26_branch_key', defaultProjectId: 10, defaultProjectKey: 'alpha', profile: profileNonFilterable },
      {}
    );
    const client = new RedmineClient(cfg);
    const branchMap = new Map([
      ['/repo-session-a', 'feat/1001-closeout'],
      ['/repo-session-b', 'feat/custom-branch-match'],
      ['/repo-session-main', 'main'],
    ]);
    const recommender = new BranchIssueRecommender({
      client,
      readCurrentBranchFn: async (ws) => branchMap.get(ws) || '',
    });

    // Session A: matches BOTH regex #1001 AND branchField -> `branch_field_and_id`
    mock.stats.issueQueries.length = 0;
    const recA = await recommender.recommendForWorkspace({ workspaceRoot: '/repo-session-a' });
    assert.equal(recA.branch, 'feat/1001-closeout');
    assert.equal(recA.scanBounded, true);
    assert.equal(recA.scanLimit, 100);
    assert.equal(recA.scanTruncated, true);
    assert.equal(recA.recommendations[0].id, 1001);
    assert.equal(recA.recommendations[0].matchReason, 'branch_field_and_id');
    // Strictly 1 bounded scan request (no page 2 despite total_count=250!)
    const boundedScans = mock.stats.issueQueries.filter((q) => q.includes('assigned_to_id=me') && q.includes('limit=100'));
    assert.equal(boundedScans.length, 1, 'Non-filterable branchFieldId must issue strictly 1 bounded <= 100 request');

    // Session B (different workspaceRoot): matches #1002 by branchField without regex ID
    const recB = await recommender.recommendForWorkspace({ workspaceRoot: '/repo-session-b' });
    assert.equal(recB.recommendations[0].id, 1002);
    assert.equal(recB.recommendations[0].matchReason, 'branch_field');

    // Protected branch & missing workspace skipped cleanly
    const recMain = await recommender.recommendForWorkspace({ workspaceRoot: '/repo-session-main' });
    assert.equal(recMain.skippedReason, 'protected_branch');
    assert.deepEqual(recMain.recommendations, []);
    const recNone = await recommender.recommendForWorkspace({ workspaceRoot: null });
    assert.equal(recNone.skippedReason, 'no_workspace');

    // Filterable === true -> uses server-filtered `cf_11=...` query (no bounded 100-item scan!)
    const profileFilterable = validateAndNormalizeProfile({
      schemaVersion: 2,
      name: 'filterable-branch',
      instanceBaseUrl: mock.baseUrl,
      fieldMapping: { branchFieldId: 11 },
      fieldMeta: [{ id: 11, expectedName: 'Branch', format: 'string', filterable: true }],
    }).profile;
    const clientF = new RedmineClient(
      normalizePluginConfig(
        { baseUrl: mock.baseUrl, apiKey: 'v26_branch_key', defaultProjectId: 10, defaultProjectKey: 'alpha', profile: profileFilterable },
        {}
      )
    );
    const recFilterable = new BranchIssueRecommender({
      client: clientF,
      readCurrentBranchFn: async () => 'feat/custom-branch-match',
    });
    mock.stats.issueQueries.length = 0;
    const resF = await recFilterable.recommendForWorkspace({ workspaceRoot: '/repo-session-b' });
    assert.equal(resF.scanBounded, false);
    assert.equal(resF.recommendations[0].id, 1002);
    assert.ok(mock.stats.issueQueries.some((q) => q.includes(`${customFieldKey(11)}=feat%2Fcustom-branch-match`)));
  } finally {
    mock.server.close();
  }
});

test('V26-02: Step 1 succeeds + Step 2 fails 422 + simulated plugin reload recovery skips Step 1 and completes Step 2 with zero duplicate hours', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-ledger-'));
  const ledgerPath = path.join(tmpDir, 'closeout-ledger.json');
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v26_closeout_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      {}
    );
    const client1 = new RedmineClient(cfg);
    const guardrails1 = new DomainGuardrailService({ client: client1, codec: new TextileMacroCodec({ krokiBaseUrl: '' }) });
    const service1 = new CloseoutActionService({
      guardrails: guardrails1,
      ledger: new CloseoutLedgerStore({ ledgerPath }),
    });

    // Simulate server plugin Hook 422 on Step 2 AFTER Step 1 creates time_entry #8002
    mock.stats.failNextPutWith422 = true;
    const opId = 'op-reload-recovery-1';
    const firstRun = await service1.executeOrResume({
      issueId: 1001,
      operationId: opId,
      confirmed: true,
      expectedUpdatedOnUtc: '2026-12-24T08:00:00Z',
      timeEntry: { spentOn: '2026-12-24', hours: 1.5, activityId: 8, comments: 'Closeout fix' },
      issueUpdate: { statusId: 3, commentMd: 'Fixed closeout race' },
    });

    assert.equal(firstRun.status, 'step1_done_step2_failed');
    assert.equal(firstRun.ledger.step1.status, 'succeeded');
    const createdTeId = firstRun.ledger.step1.timeEntryId;
    assert.ok(createdTeId > 8001);
    assert.equal(firstRun.error.code, 'MISSING_REQUIRED_FIELDS');
    assert.equal(mock.stats.postTimeEntryCount, 1);

    // Simulate plugin hot-reload / page refresh: brand-new CloseoutLedgerStore & CloseoutActionService reading from disk!
    const client2 = new RedmineClient(cfg);
    const guardrails2 = new DomainGuardrailService({ client: client2, codec: new TextileMacroCodec({ krokiBaseUrl: '' }) });
    const service2 = new CloseoutActionService({
      guardrails: guardrails2,
      ledger: new CloseoutLedgerStore({ ledgerPath }),
    });

    const draftAfterReload = await service2.draftProposal({ issueId: 1001 });
    assert.equal(draftAfterReload.activeLedgerEntries.length, 1);
    assert.equal(draftAfterReload.activeLedgerEntries[0].step1.timeEntryId, createdTeId);

    // Resume with patched required field cf_13 -> MUST SKIP Step 1 (still 1 POST total!) and complete Step 2
    const resumed = await service2.executeOrResume({
      issueId: 1001,
      operationId: opId,
      confirmed: true,
      issueUpdate: { statusId: 3, customFields: { [customFieldKey(13)]: 'Root cause fixed' } },
    });
    assert.equal(resumed.status, 'completed');
    assert.equal(mock.stats.postTimeEntryCount, 1, 'Resume after Step-1 success must NEVER re-post time_entries');
    assert.equal(resumed.ledger.step1.timeEntryId, createdTeId);
    assert.equal(resumed.issue.status.id, 3);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-03: Step 1 timeout reconciliation honors historical spentOn + cross-midnight resume and protects pre-existing identical tuple via preStepMaxTimeEntryId watermark', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-s1-'));
  const ledgerPath = path.join(tmpDir, 'closeout-ledger.json');
  try {
    let fakeNowMs = Date.parse('2026-12-24T23:55:00Z');
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v26_s1_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      {}
    );
    const client = new RedmineClient(cfg, { nowFn: () => fakeNowMs });
    const guardrails = new DomainGuardrailService({ client, codec: new TextileMacroCodec({ krokiBaseUrl: '' }), nowFn: () => fakeNowMs });
    const service = new CloseoutActionService({
      guardrails,
      ledger: new CloseoutLedgerStore({ ledgerPath, nowFn: () => fakeNowMs }),
      nowFn: () => fakeNowMs,
    });

    // Case A: Pre-existing entry #8001 on historical `2026-12-20` has IDENTICAL tuple.
    // Step 1 times out AFTER server commits #8002. Clock advances across midnight to `2026-12-25`!
    mock.stats.timeoutAfterCommitStep1 = true;
    const opA = 'op-s1-timeout-after';
    const rA1 = await service.executeOrResume({
      issueId: 1001,
      operationId: opA,
      confirmed: true,
      timeEntry: { spentOn: '2026-12-20', hours: 2.0, activityId: 8, comments: 'Historical work' },
      issueUpdate: { statusId: 3, commentMd: 'Done A' },
    });
    assert.equal(rA1.status, 'step1_uncertain');
    assert.equal(rA1.ledger.watermarks.preStepMaxTimeEntryId, 8001);
    assert.equal(mock.stats.postTimeEntryCount, 1);

    // Advance clock past midnight into next day (`2026-12-25`) -> resume MUST reconcile #8002 (NOT #8001) and skip re-POST!
    fakeNowMs = Date.parse('2026-12-25T00:15:00Z');
    const rA2 = await service.executeOrResume({
      issueId: 1001,
      operationId: opA,
      confirmed: true,
    });
    assert.equal(rA2.status, 'completed');
    assert.equal(rA2.ledger.step1.reconciled, true);
    assert.equal(rA2.ledger.step1.timeEntryId, 8002, 'Watermark id > 8001 must match newly created #8002, not old #8001');
    assert.equal(mock.stats.postTimeEntryCount, 1, 'Reconciled Step 1 must not duplicate POST');

    // Case B: Step 1 times out BEFORE server commits (only #8001 & #8002 exist, watermark = 8002).
    // Resume must NOT confuse #8001/#8002 as the new entry and MUST create fresh #8003!
    mock.stats.timeoutBeforeCommitStep1 = true;
    const opB = 'op-s1-timeout-before';
    const rB1 = await service.executeOrResume({
      issueId: 1001,
      operationId: opB,
      confirmed: true,
      timeEntry: { spentOn: '2026-12-20', hours: 2.0, activityId: 8, comments: 'Historical work' },
      issueUpdate: { statusId: 3, commentMd: 'Done B' },
    });
    assert.equal(rB1.status, 'step1_uncertain');
    assert.equal(rB1.ledger.watermarks.preStepMaxTimeEntryId, 8002);

    const rB2 = await service.executeOrResume({
      issueId: 1001,
      operationId: opB,
      confirmed: true,
    });
    assert.equal(rB2.status, 'completed');
    assert.equal(rB2.ledger.step1.reconciled, false);
    assert.equal(rB2.ledger.step1.timeEntryId, 8003);
    assert.equal(mock.stats.postTimeEntryCount, 3); // 1 (A) + 1 (B timeout before commit) + 1 (B retry)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-04: Step 2 timeout reconciliation covers both commented notes (CRLF normalized) and note-less pure status/field updates, plus closed-status readonly field drop warning', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-s2-'));
  const ledgerPath = path.join(tmpDir, 'closeout-ledger.json');
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v26_s2_key', defaultProjectId: 10, defaultProjectKey: 'alpha', textFormatting: 'markdown' },
      {}
    );
    const client = new RedmineClient(cfg);
    const guardrails = new DomainGuardrailService({ client, codec: new TextileMacroCodec({ krokiBaseUrl: '' }) });
    const service = new CloseoutActionService({
      guardrails,
      ledger: new CloseoutLedgerStore({ ledgerPath }),
    });

    // Case A: Commented Step 2 times out AFTER server commits (stored with \r\n newlines) -> reconciles cleanly!
    mock.stats.timeoutAfterCommitStep2 = true;
    const opNotes = 'op-s2-notes';
    const r1 = await service.executeOrResume({
      issueId: 1001,
      operationId: opNotes,
      confirmed: true,
      timeEntry: null, // No-hours -> single atomic PUT
      issueUpdate: { statusId: 3, commentMd: 'Line 1\nLine 2 resolved' },
    });
    assert.equal(r1.status, 'step2_uncertain');
    assert.equal(r1.ledger.step1.status, 'skipped');
    assert.equal(mock.stats.postTimeEntryCount, 0);
    assert.equal(mock.stats.putIssueCount, 1);

    const r2 = await service.executeOrResume({
      issueId: 1001,
      operationId: opNotes,
      confirmed: true,
    });
    assert.equal(r2.status, 'completed');
    assert.equal(r2.ledger.step2.reconciled, true);
    assert.equal(mock.stats.putIssueCount, 1, 'Reconciled Step 2 with notes must NEVER re-send PUT');

    // Case B: Note-less pure status + custom-field update times out AFTER commit -> reconciles via journal.details!
    mock.stats.timeoutAfterCommitStep2 = true;
    const opNoteless = 'op-s2-noteless';
    const n1 = await service.executeOrResume({
      issueId: 1002,
      operationId: opNoteless,
      confirmed: true,
      timeEntry: null,
      issueUpdate: { statusId: 5, commentMd: '' },
    });
    assert.equal(n1.status, 'step2_uncertain');
    assert.equal(mock.stats.putIssueCount, 2);

    const n2 = await service.executeOrResume({
      issueId: 1002,
      operationId: opNoteless,
      confirmed: true,
    });
    assert.equal(n2.status, 'completed');
    assert.equal(n2.ledger.step2.reconciled, true);
    assert.equal(mock.stats.putIssueCount, 2, 'Reconciled note-less Step 2 must NEVER re-send PUT');

    // Case C: Closed-status readonly custom field silently dropped by Redmine -> post-PUT read-back emits explicit warning!
    mock.issuesById[1001].status = { id: 2, name: 'In Progress' };
    mock.stats.dropCfOnClosedStatus = true;
    const dropRes = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-readonly-drop',
      confirmed: true,
      timeEntry: null,
      issueUpdate: {
        statusId: 5,
        customFields: { [customFieldKey(11)]: 'feat/dropped-on-close' },
        commentMd: 'Closing now',
      },
    });
    assert.equal(dropRes.status, 'completed');
    assert.deepEqual(dropRes.ledger.step2.silentlyDroppedFieldIds, [11]);
    assert.ok(
      dropRes.warnings.some((w) => w.includes('Branch') && w.includes('静默丢弃')),
      `Expected human-readable dropped field label in warning, got: ${JSON.stringify(dropRes.warnings)}`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-05: Client pre-flight blocks before Step 1 (CAS/allowed_statuses/Profile trackerIds/time_tracking), abandon double-confirmation compensation delete, and HTTP ledger cleanup', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-pre-'));
  const ledgerPath = path.join(tmpDir, 'closeout-ledger.json');
  try {
    const profile = validateAndNormalizeProfile({
      schemaVersion: 2,
      name: 'preflight-v26',
      instanceBaseUrl: mock.baseUrl,
      fieldMapping: { branchFieldId: 11 },
      fieldMeta: [
        { id: 11, expectedName: 'Branch', format: 'string' },
        { id: 13, expectedName: 'Root Cause', format: 'string' },
      ],
      transitionRequiredFields: [
        // Only Bug (trackerId: 1) requires cf_13 when moving to Resolved (3)
        { trackerIds: [1], fromStatusIds: [2], toStatusIds: [3], requiredFieldIds: [13] },
      ],
    }).profile;

    const runtime = createRedminePluginRuntime(
      { baseUrl: mock.baseUrl, apiKey: 'v26_http_key', defaultProjectId: 10, defaultProjectKey: 'alpha', profile },
      { closeoutLedgerPath: ledgerPath }
    );
    const service = runtime.closeoutService;

    // 1. Confirmation gate (`confirmed !== true`)
    await assert.rejects(
      () => service.executeOrResume({ issueId: 1001, confirmed: false, issueUpdate: { statusId: 3 } }),
      (e) => e?.statusCode === 400 && e?.code === 'CONFIRMATION_REQUIRED'
    );

    // 2. Client pre-flight blocks missing Profile required field (trackerIds: [1]) BEFORE posting Step 1!
    await assert.rejects(
      () =>
        service.executeOrResume({
          issueId: 1001,
          confirmed: true,
          timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8 },
          issueUpdate: { statusId: 3 },
        }),
      (e) => e?.statusCode === 422 && e?.code === 'MISSING_REQUIRED_FIELDS' && e.payload.preflightBlocked === true
    );
    assert.equal(mock.stats.postTimeEntryCount, 0, 'Pre-flight failure must prevent orphan Step-1 time entry');

    // 3. Client pre-flight blocks disallowed status via `allowed_statuses` BEFORE Step 1!
    await assert.rejects(
      () =>
        service.executeOrResume({
          issueId: 1002, // allowed_statuses only [2, 5], NOT 3!
          confirmed: true,
          timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8 },
          issueUpdate: { statusId: 3 },
        }),
      (e) => e?.statusCode === 409 && e?.code === 'WORKFLOW_TRANSITION_DENIED'
    );
    assert.equal(mock.stats.postTimeEntryCount, 0);

    // 4. Client pre-flight blocks stale `updated_on` CAS BEFORE Step 1!
    await assert.rejects(
      () =>
        service.executeOrResume({
          issueId: 1002,
          confirmed: true,
          expectedUpdatedOnUtc: '2026-01-01T00:00:00Z',
          timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8 },
          issueUpdate: { statusId: 5 },
        }),
      (e) => e?.statusCode === 409 && e?.code === 'STALE_ISSUE'
    );
    assert.equal(mock.stats.postTimeEntryCount, 0);

    // 5. Client pre-flight blocks `time_tracking` disabled on Project 20 (#2001) BEFORE Step 1!
    await assert.rejects(
      () =>
        service.executeOrResume({
          issueId: 2001,
          confirmed: true,
          timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8 },
          issueUpdate: { statusId: 3 },
        }),
      (e) => e?.statusCode === 403 && e?.code === 'TIME_TRACKING_DISABLED'
    );
    assert.equal(mock.stats.postTimeEntryCount, 0);

    // 6. Abandon after Step 1 succeeded + Step 2 failed -> requires double confirmation for DELETE compensation!
    mock.stats.failNextPutWith422 = true;
    const abandonOpId = 'op-abandon-compensate';
    const partial = await service.executeOrResume({
      issueId: 1001,
      operationId: abandonOpId,
      confirmed: true,
      timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8, comments: 'To compensate' },
      issueUpdate: { statusId: 3, customFields: { [customFieldKey(13)]: 'filled' } },
    });
    assert.equal(partial.status, 'step1_done_step2_failed');
    const orphanId = partial.ledger.step1.timeEntryId;

    // First abandon call WITHOUT double confirmation -> surfaces orphanId, does NOT delete!
    const ab1 = await service.abandonOperation({ operationId: abandonOpId, compensateDeleteTimeEntry: true, confirmCompensationDelete: false });
    assert.equal(ab1.status, 'abandoned_pending_compensation');
    assert.equal(ab1.orphanTimeEntryId, orphanId);
    assert.equal(ab1.requiresDoubleConfirmation, true);
    assert.equal(mock.stats.deleteTimeEntryIds.length, 0);

    // Double-confirmed abandon -> calls DELETE /time_entries/:id.json!
    const ab2 = await service.abandonOperation({ operationId: abandonOpId, compensateDeleteTimeEntry: true, confirmCompensationDelete: true });
    assert.equal(ab2.status, 'abandoned_compensated');
    assert.equal(ab2.compensationExecuted, true);
    assert.deepEqual(mock.stats.deleteTimeEntryIds, [orphanId]);

    // 7. Manual cleanup removes terminal record cleanly
    const cleaned = await runtime.closeoutLedger.cleanup({ instanceBaseUrl: mock.baseUrl, mode: 'finished' });
    assert.equal(cleaned.removed, 1);
    assert.equal(cleaned.remaining, 0);

    // 8. Symlink ledger path is rejected fail-closed (`LEDGER_PATH_UNSAFE`)
    const symlinkLedgerPath = path.join(tmpDir, 'symlink-ledger.json');
    const realTarget = path.join(tmpDir, 'real-target.json');
    await fs.writeFile(realTarget, '{}', 'utf8');
    await fs.symlink(realTarget, symlinkLedgerPath);
    const unsafeLedger = new CloseoutLedgerStore({ ledgerPath: symlinkLedgerPath });
    await assert.rejects(
      () => unsafeLedger.listRecords(),
      (e) => e?.code === 'LEDGER_PATH_UNSAFE'
    );

    runtime.dispose();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-06 (P0-1 & P0-2): Watermark capture & pagination overflow fail closed; abandonOperation fails closed on reconcile error & blocks abandoning an already-landed Step 2', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-p0-'));
  const ledgerPath = path.join(tmpDir, 'closeout-ledger.json');
  try {
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v26_p0_key', defaultProjectId: 10, defaultProjectKey: 'alpha', textFormatting: 'markdown' },
      {}
    );
    const client = new RedmineClient(cfg);
    const guardrails = new DomainGuardrailService({ client, codec: new TextileMacroCodec({ krokiBaseUrl: '' }) });
    const ledger = new CloseoutLedgerStore({ ledgerPath });
    const service = new CloseoutActionService({ guardrails, ledger });

    // 1. Watermark capture fails closed when GET /time_entries.json returns 500 (NEVER falls back to preStepMaxTimeEntryId=0)
    mock.stats.failGetTimeEntriesWith500 = true;
    await assert.rejects(
      () =>
        service.executeOrResume({
          issueId: 1001,
          operationId: 'op-wm-fail',
          confirmed: true,
          timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8, comments: 'WM check' },
          issueUpdate: { statusId: 3 },
        }),
      (e) => e?.statusCode >= 500
    );
    assert.equal(mock.stats.postTimeEntryCount, 0, 'Must never POST Step 1 when watermark capture fails');
    assert.equal((await ledger.listRecords()).length, 0, 'Must never persist partial ledger on watermark failure');
    mock.stats.failGetTimeEntriesWith500 = false;

    // 2. listMyTimeEntriesRaw fails closed with UPSTREAM_PAGINATION_OVERFLOW when truncated
    mock.stats.forceTimeEntriesTotalCount = 500;
    await assert.rejects(
      () => client.listMyTimeEntriesRaw({ issueId: 1001, fromYmd: '2026-12-20', toYmd: '2026-12-20', maxPages: 1 }),
      (e) => e?.code === 'UPSTREAM_PAGINATION_OVERFLOW' && e?.statusCode === 502
    );
    mock.stats.forceTimeEntriesTotalCount = 0;

    // 3. abandonOperation fails closed (503 RECONCILE_FAILED) when step1_uncertain cannot reach Redmine
    mock.stats.timeoutAfterCommitStep1 = true;
    const s1 = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-abandon-s1-uncertain',
      confirmed: true,
      timeEntry: { spentOn: '2026-12-24', hours: 1.5, activityId: 8, comments: 'Real committed S1' },
      issueUpdate: { statusId: 3 },
    });
    assert.equal(s1.status, 'step1_uncertain');

    mock.stats.failGetTimeEntriesWith500 = true;
    await assert.rejects(
      () => service.abandonOperation({ operationId: 'op-abandon-s1-uncertain', issueId: 1001 }),
      (e) => e?.statusCode === 503 && e?.code === 'RECONCILE_FAILED'
    );
    // Record must STILL be step1_uncertain (not silently abandoned!)
    const stillUncertain = await ledger.getByOperationId(mock.baseUrl, 'op-abandon-s1-uncertain', { issueId: 1001 });
    assert.equal(stillUncertain.status, 'step1_uncertain');
    mock.stats.failGetTimeEntriesWith500 = false;

    // Once Redmine is reachable, abandon reconciles the real timeEntryId and preserves it until double-confirmed!
    const abAfterRecover = await service.abandonOperation({ operationId: 'op-abandon-s1-uncertain', issueId: 1001 });
    assert.equal(abAfterRecover.status, 'abandoned_pending_compensation');
    assert.ok(abAfterRecover.orphanTimeEntryId > 8001);

    // 4. abandonOperation on step2_uncertain: fails closed on 500, and rejects with 409 ALREADY_COMPLETED when Step 2 actually landed!
    mock.stats.timeoutAfterCommitStep2 = true;
    const s2 = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-abandon-s2-landed',
      confirmed: true,
      timeEntry: { spentOn: '2026-12-24', hours: 0.5, activityId: 8, comments: 'Step1 before S2 commit' },
      issueUpdate: { statusId: 3, commentMd: 'Committed before 504' },
    });
    assert.equal(s2.status, 'step2_uncertain');
    assert.ok(s2.ledger.step1.timeEntryId > 8001);

    mock.stats.failGetIssueWith500 = true;
    await assert.rejects(
      () => service.abandonOperation({ operationId: 'op-abandon-s2-landed', issueId: 1001 }),
      (e) => e?.statusCode === 503 && e?.code === 'RECONCILE_FAILED'
    );
    mock.stats.failGetIssueWith500 = false;

    await assert.rejects(
      () =>
        service.abandonOperation({
          operationId: 'op-abandon-s2-landed',
          issueId: 1001,
          compensateDeleteTimeEntry: true,
          confirmCompensationDelete: true,
        }),
      (e) => e?.statusCode === 409 && e?.code === 'ALREADY_COMPLETED'
    );
    assert.equal(mock.stats.deleteTimeEntryIds.length, 0, 'Must NEVER delete time entry after Step 2 already landed');
    const finalized = await ledger.getByOperationId(mock.baseUrl, 'op-abandon-s2-landed', { issueId: 1001 });
    assert.equal(finalized.status, 'completed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-07 (P1-1, P1-3, P1-4): Strict note-less journal reconciliation, QA post-reconcile status transition, single-flight lock, and Step-1/Step-2 failure patching', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-p1-'));
  const ledgerPath = path.join(tmpDir, 'closeout-ledger.json');
  try {
    const profile = validateAndNormalizeProfile({
      schemaVersion: 2,
      name: 'v26-p1-profile',
      instanceBaseUrl: mock.baseUrl,
      fieldMapping: { branchFieldId: 11 },
      fieldMeta: [
        { id: 11, expectedName: 'Branch', format: 'string' },
        { id: 14, expectedName: 'Tags', format: 'list', multiple: true },
      ],
    }).profile;
    const cfg = normalizePluginConfig(
      { baseUrl: mock.baseUrl, apiKey: 'v26_p1_key', defaultProjectId: 10, defaultProjectKey: 'alpha', textFormatting: 'markdown', profile },
      {}
    );
    const client = new RedmineClient(cfg);
    const guardrails = new DomainGuardrailService({ client, codec: new TextileMacroCodec({ krokiBaseUrl: '' }) });
    const ledger = new CloseoutLedgerStore({ ledgerPath });
    const service = new CloseoutActionService({ guardrails, ledger });

    // 1. Note-less Step 2 with unchanged Branch CF + multi-value CF + QA moving 3 -> 5 before resume
    // Also inject a commented journal with same status_id detail BEFORE the note-less commit to prove note-less won't falsely match commented journals!
    mock.issuesById[1001].custom_fields.push({ id: 14, name: 'Tags', value: [] });
    mock.issuesById[1001].journals.push({
      id: 700,
      user: { id: 7, name: 'Dev User' },
      created_on: '2026-12-24T08:59:00Z',
      notes: 'Unrelated commented update',
      details: [{ property: 'attr', name: 'status_id', old_value: '2', new_value: '3' }],
    });
    mock.stats.timeoutAfterCommitStep2 = true;
    const nl1 = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-noteless-unchanged-cf',
      confirmed: true,
      timeEntry: null,
      issueUpdate: {
        statusId: 3,
        branch: 'feat/1001-closeout', // UNCHANGED from rawIssue -> Redmine emits 0 cf_11 details!
        customFields: { [customFieldKey(14)]: ['tagA', 'tagB'] },
        commentMd: '',
      },
    });
    assert.equal(nl1.status, 'step2_uncertain');

    // Simulate QA moving #1001 from Resolved (3) -> Closed (5) BEFORE user clicks resume!
    mock.issuesById[1001].status = { id: 5, name: 'Closed' };
    mock.issuesById[1001].journals.push({
      id: mock.stats.nextJournalId++,
      user: { id: 99, name: 'QA Reviewer' },
      created_on: '2026-12-24T09:05:00Z',
      notes: 'QA verified and closed',
      details: [{ property: 'attr', name: 'status_id', old_value: '3', new_value: '5' }],
    });

    const nl2 = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-noteless-unchanged-cf',
      confirmed: true,
    });
    assert.equal(nl2.status, 'completed', 'Reconciled Step 2 must stay completed even if QA subsequently moved 3 -> 5');
    assert.equal(nl2.ledger.step2.reconciled, true);
    assert.equal(mock.stats.putIssueCount, 1, 'Must NOT re-send PUT after note-less journal reconciled');

    // 2. Concurrent overlapping executeOrResume on same operationId -> 409 CLOSEOUT_IN_PROGRESS
    mock.issuesById[1002].status = { id: 2, name: 'In Progress' };
    mock.stats.delayNextPutMs = 150;
    const p1 = service.executeOrResume({
      issueId: 1002,
      operationId: 'op-concurrent-lock',
      confirmed: true,
      timeEntry: null,
      issueUpdate: { statusId: 5, commentMd: 'First flight' },
    });
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(
      () =>
        service.executeOrResume({
          issueId: 1002,
          operationId: 'op-concurrent-lock',
          confirmed: true,
          timeEntry: null,
          issueUpdate: { statusId: 5, commentMd: 'Overlapping flight' },
        }),
      (e) => e?.statusCode === 409 && e?.code === 'CLOSEOUT_IN_PROGRESS'
    );
    const r1 = await p1;
    assert.equal(r1.status, 'completed');

    // 3. Deterministic Step-1 422 failure -> resume allows patching/clearing timeEntry cleanly
    mock.issuesById[1001].status = { id: 2, name: 'In Progress' };
    mock.stats.failNextTimeEntryPostWith422 = true;
    const s1Fail = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-s1-patch',
      confirmed: true,
      timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 999, comments: 'Bad activity' },
      issueUpdate: { statusId: 3, commentMd: 'Patch S1 test' },
    });
    assert.equal(s1Fail.status, 'step1_failed');

    const s1Fixed = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-s1-patch',
      confirmed: true,
      timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8, comments: 'Fixed activity' },
      issueUpdate: { statusId: 3, commentMd: 'Patch S1 test' },
    });
    assert.equal(s1Fixed.status, 'completed');
    assert.ok(s1Fixed.ledger.step1.timeEntryId > 8001);

    // 4. Step-2 422 retry allows patching via `statusName` (without statusId collision) and refreshes `preStepLastJournalId`
    mock.issuesById[1001].status = { id: 2, name: 'In Progress' };
    mock.stats.failNextPutWith422 = true;
    const s2Fail = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-s2-statusname-patch',
      confirmed: true,
      timeEntry: null,
      issueUpdate: { statusId: 3, commentMd: 'Initial attempt' },
    });
    assert.equal(s2Fail.status, 'step2_failed');
    const oldWatermarkJid = s2Fail.ledger.watermarks.preStepLastJournalId;
    // Another user comments on the issue before retry
    mock.issuesById[1001].journals.push({
      id: mock.stats.nextJournalId++,
      user: { id: 7, name: 'Dev User' },
      created_on: '2026-12-24T09:10:00Z',
      notes: 'Intervening comment',
      details: [],
    });
    const s2Retried = await service.executeOrResume({
      issueId: 1001,
      operationId: 'op-s2-statusname-patch',
      confirmed: true,
      issueUpdate: { statusName: 'Closed', commentMd: 'Patched by statusName' },
    });
    assert.equal(s2Retried.status, 'completed');
    assert.equal(s2Retried.issue.status.id, 5);
    assert.ok(s2Retried.ledger.watermarks.preStepLastJournalId > oldWatermarkJid);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-08 (P1-2, P2-1, P2-2): Intermediate parent symlink rejection, corrupt ledger fail-closed, cleanup modes, HTTP issueId validation, 0.004h rejection, idempotent abandon, and DSH_ROUTE_DESCRIPTORS', async () => {
  const mock = await startV26MockRedmine();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-redmine-v26-p2-'));
  try {
    // 1. Intermediate parent directory symlink must be rejected fail-closed
    const realParent = path.join(tmpDir, 'real-dir');
    await fs.mkdir(realParent, { recursive: true });
    const symlinkParent = path.join(tmpDir, 'link-dir');
    await fs.symlink(realParent, symlinkParent);
    const escapedLedger = new CloseoutLedgerStore({ ledgerPath: path.join(symlinkParent, 'nested', 'ledger.json') });
    await assert.rejects(
      () =>
        escapedLedger.upsert({
          key: `${mock.baseUrl}::1::op-1`,
          operationId: 'op-1',
          instanceBaseUrl: mock.baseUrl,
          issueId: 1,
          status: 'in_progress',
        }),
      (e) => e?.code === 'LEDGER_PATH_UNSAFE'
    );

    // 2. Corrupt JSON ledger fails closed (500 LEDGER_CORRUPTED) — never silently wiped; explicit mode=all resets it!
    const corruptPath = path.join(tmpDir, 'corrupt-ledger.json');
    await fs.writeFile(corruptPath, '{not-valid-json', 'utf8');
    const corruptStore = new CloseoutLedgerStore({ ledgerPath: corruptPath });
    await assert.rejects(() => corruptStore.listRecords(), (e) => e?.code === 'LEDGER_CORRUPTED' && e?.statusCode === 500);
    await assert.rejects(
      () =>
        corruptStore.upsert({
          key: `${mock.baseUrl}::1::op-2`,
          operationId: 'op-2',
          instanceBaseUrl: mock.baseUrl,
          issueId: 1,
          status: 'in_progress',
        }),
      (e) => e?.code === 'LEDGER_CORRUPTED'
    );
    const resetRes = await corruptStore.cleanup({ mode: 'all' });
    assert.equal(resetRes.remaining, 0);
    assert.deepEqual(await corruptStore.listRecords(), []);

    // 3. cleanup({ mode: 'expired' }) reports accurate removed > 0 and rejects bogus mode with 400
    let fakeNow = Date.parse('2026-12-01T00:00:00Z');
    const ttlStore = new CloseoutLedgerStore({
      ledgerPath: path.join(tmpDir, 'ttl-ledger.json'),
      nowFn: () => fakeNow,
      finishedTtlMs: 1000,
    });
    await ttlStore.upsert({
      key: `${mock.baseUrl}::1001::op-old`,
      operationId: 'op-old',
      instanceBaseUrl: mock.baseUrl,
      issueId: 1001,
      status: 'completed',
    });
    fakeNow += 5000;
    const expClean = await ttlStore.cleanup({ instanceBaseUrl: mock.baseUrl, mode: 'expired' });
    assert.equal(expClean.before, 1);
    assert.equal(expClean.removed, 1);
    assert.equal(expClean.remaining, 0);
    await assert.rejects(
      () => ttlStore.cleanup({ mode: 'bogus_mode' }),
      (e) => e?.statusCode === 400 && e?.code === 'INVALID_PARAMS'
    );

    // 4. Hours rounding to 0 (`0.004`) rejected with 400 INVALID_PARAMS; duplicate abandon is idempotent
    const runtime = createRedminePluginRuntime(
      { baseUrl: mock.baseUrl, apiKey: 'v26_p2_key', defaultProjectId: 10, defaultProjectKey: 'alpha' },
      { closeoutLedgerPath: path.join(tmpDir, 'rt-ledger.json') }
    );
    await assert.rejects(
      () =>
        runtime.closeoutService.executeOrResume({
          issueId: 1001,
          confirmed: true,
          timeEntry: { spentOn: '2026-12-24', hours: 0.004, activityId: 8 },
          issueUpdate: { statusId: 3 },
        }),
      (e) => e?.statusCode === 400 && e?.code === 'INVALID_PARAMS'
    );

    // Trigger abandoned_compensated then call abandon again -> stays abandoned_compensated!
    mock.stats.failNextPutWith422 = true;
    await runtime.closeoutService.executeOrResume({
      issueId: 1001,
      operationId: 'op-dup-abandon',
      confirmed: true,
      timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8, comments: 'Dup abandon check' },
      issueUpdate: { statusId: 3 },
    });
    const comp1 = await runtime.closeoutService.abandonOperation({
      operationId: 'op-dup-abandon',
      issueId: 1001,
      compensateDeleteTimeEntry: true,
      confirmCompensationDelete: true,
    });
    assert.equal(comp1.status, 'abandoned_compensated');
    const comp2 = await runtime.closeoutService.abandonOperation({
      operationId: 'op-dup-abandon',
      issueId: 1001,
    });
    assert.equal(comp2.status, 'abandoned_compensated');
    assert.equal(comp2.deduped, true);

    // 5. HTTP GET /api/redmine/closeout/ledger?issueId=abc returns 400 INVALID_PARAMS
    // AND HTTP POST /execute omitting `timeEntry` on `step1_failed` retries Step 1 (does NOT coerce omitted key to null/skip!)
    const apiSrv = await startHttpServer((req, res) => runtime.httpHandler(req, res));
    try {
      const badRes = await fetch(`${apiSrv.origin}/api/redmine/closeout/ledger?issueId=abc`);
      assert.equal(badRes.status, 400);
      const badJson = await badRes.json();
      assert.equal(badJson.code, 'INVALID_PARAMS');

      mock.issuesById[1001].status = { id: 2, name: 'In Progress' };
      mock.stats.failNextTimeEntryPostWith422 = true;
      const failS1Res = await fetch(`${apiSrv.origin}/api/redmine/issues/1001/closeout/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DSH-Redmine-Client': '1', Origin: apiSrv.origin },
        body: JSON.stringify({
          operationId: 'op-http-s1-omit-retry',
          confirmed: true,
          timeEntry: { spentOn: '2026-12-24', hours: 1.0, activityId: 8, comments: 'HTTP retry S1' },
          issueUpdate: { statusId: 3, commentMd: 'HTTP omit timeEntry retry' },
        }),
      });
      assert.equal(failS1Res.status, 200);
      const failS1Json = await failS1Res.json();
      assert.equal(failS1Json.status, 'step1_failed');

      // Resume via HTTP WITHOUT `timeEntry` key in body -> must retry original persisted Step 1, NOT skip it!
      const retryS1Res = await fetch(`${apiSrv.origin}/api/redmine/issues/1001/closeout/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DSH-Redmine-Client': '1', Origin: apiSrv.origin },
        body: JSON.stringify({
          operationId: 'op-http-s1-omit-retry',
          confirmed: true,
        }),
      });
      assert.equal(retryS1Res.status, 200);
      const retryS1Json = await retryS1Res.json();
      assert.equal(retryS1Json.status, 'completed');
      assert.equal(retryS1Json.ledger.step1.status, 'succeeded', 'Omitting timeEntry on HTTP resume must retry Step 1, not skip');
      assert.ok(retryS1Json.ledger.step1.timeEntryId > 8001);
    } finally {
      apiSrv.server.close();
    }

    // 6. DSH_ROUTE_DESCRIPTORS includes all 6 v0.2.6 routes
    const routeKeys = new Set(DSH_ROUTE_DESCRIPTORS.map((r) => `${r.method} ${r.path}`));
    for (const expected of [
      'GET /api/redmine/sessions/:sid/branch-recommend',
      'POST /api/redmine/issues/:id/closeout/draft',
      'POST /api/redmine/issues/:id/closeout/execute',
      'POST /api/redmine/closeout/:operationId/abandon',
      'GET /api/redmine/closeout/ledger',
      'DELETE /api/redmine/closeout/ledger',
    ]) {
      assert.ok(routeKeys.has(expected), `DSH_ROUTE_DESCRIPTORS missing ${expected}`);
    }

    runtime.dispose();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    mock.server.close();
  }
});

test('V26-09 (P1-7): RedmineCompanionBar recovers from 409 STALE_PROJECTION_REV and resets branch recommendation latch on error & unbind', async () => {
  const notices = [];
  let rev = 1;
  let recCalls = 0;
  let failFirstRec = true;
  let failFirstBindWith409 = true;
  let serverBoundIssue = null;

  const fakeApi = {
    async getSessionBinding() {
      return { projection: { rev, boundIssue: serverBoundIssue, timer: { running: false, accumulatedSec: 0 } } };
    },
    async getSessionBranchRecommend() {
      recCalls += 1;
      if (failFirstRec) {
        failFirstRec = false;
        throw new Error('Transient network failure');
      }
      return { branch: 'feat/1001-retry', recommendations: [{ id: 1001, subject: 'Retry rec' }] };
    },
    async updateSessionBinding(_sid, payload) {
      if (failFirstBindWith409) {
        failFirstBindWith409 = false;
        rev = 2; // Simulate concurrent rev bump (still unbound)
        const err = new Error('Stale rev');
        err.status = 409;
        err.payload = {
          code: 'STALE_PROJECTION_REV',
          projection: { rev: 2, boundIssue: null, timer: { running: false, accumulatedSec: 0 } },
        };
        throw err;
      }
      assert.equal(payload.expectedRev, 2, 'Retry after 409 must use refreshed rev=2');
      rev = 3;
      serverBoundIssue = { id: payload.boundIssueId, subject: 'Retry rec', trackerName: 'Bug', statusLabelZh: '进行中' };
      return { projection: { rev, boundIssue: serverBoundIssue, timer: { running: false, accumulatedSec: 0 } } };
    },
  };

  const fakeMount = { innerHTML: '', querySelector: () => null };
  const bar = new RedmineCompanionBar({
    mountEl: fakeMount,
    apiClient: fakeApi,
    sessionId: 'sess-p1-7',
    onNotify: (m) => notices.push(m),
  });

  // 1. First load fails -> latch must reset to false so subsequent refresh succeeds!
  await bar.refresh();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(recCalls, 1);
  assert.equal(bar._recommendFetched, false, 'Failed recommendation fetch must release _recommendFetched latch');

  await bar.refresh();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(recCalls, 2);
  assert.equal(bar.branchRecommendation?.recommendations?.[0]?.id, 1001);

  // 2. bindRecommendedIssue hits 409 STALE_PROJECTION_REV -> refreshes rev & succeeds on retry!
  await bar.bindRecommendedIssue(1001);
  assert.equal(bar.projection.boundIssue?.id, 1001);
  assert.equal(bar.projection.rev, 3);
  assert.ok(notices.some((m) => m.includes('#1001')));

  // 3. Transitioning bound -> unbound resets latch and fetches branch recommendation again!
  bar._applyProjection({ rev: 4, boundIssue: null, timer: { running: false, accumulatedSec: 0 } });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(recCalls, 3, 'Bound -> unbound transition must trigger fresh branch recommendation');

  bar.dispose();
});
