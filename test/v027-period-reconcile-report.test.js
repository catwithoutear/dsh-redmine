import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  PeriodTimesheetReconciler,
  RedmineClient,
  computeWeekCalendarRange,
  createRedminePluginRuntime,
  escapeCsvCell,
  renderPeriodReportDraft,
  shiftCalendarDate,
} from '../src/index.js';
import { normalizePluginConfig } from '../src/config.js';
import { DSH_ROUTE_DESCRIPTORS } from '../src/routes.js';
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

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function startV27MockRedmine({ entries = [], issues = [], user = { id: 7, login: 'dev', firstname: 'Dev', lastname: 'User' } } = {}) {
  const stats = {
    timeEntryRequests: [],
    writeRequests: [],
    issueRequests: [],
    forceTotalCount: 0,
  };

  return startHttpServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      stats.writeRequests.push(`${req.method} ${u.pathname}`);
      return sendJson(res, 405, { errors: ['Read-only mock rejects mutations'] });
    }
    if (u.pathname === '/redmine/users/current.json') {
      return sendJson(res, 200, { user });
    }
    if (u.pathname === '/redmine/projects.json') {
      return sendJson(res, 200, {
        projects: [
          { id: 10, identifier: 'alpha', name: 'Alpha Core', status: 1 },
          { id: 20, identifier: 'beta', name: 'Beta Infra', status: 1 },
        ],
        total_count: 2,
      });
    }
    if (u.pathname === '/redmine/time_entries.json') {
      stats.timeEntryRequests.push(u.search);
      const from = u.searchParams.get('from') || '';
      const to = u.searchParams.get('to') || '';
      const projectId = u.searchParams.get('project_id') || '';
      const limit = Math.max(1, Math.min(100, Number(u.searchParams.get('limit') || 100)));
      const offset = Math.max(0, Number(u.searchParams.get('offset') || 0));

      let list = [...entries];
      if (from) list = list.filter((e) => !e.spent_on || e.spent_on >= from);
      if (to) list = list.filter((e) => !e.spent_on || e.spent_on <= to);
      if (projectId) {
        list = list.filter((e) => String(e.project?.id) === projectId || String(e.project?.identifier) === projectId);
      }
      const totalCount = stats.forceTotalCount > 0 ? stats.forceTotalCount : list.length;
      const page = list.slice(offset, offset + limit);
      return sendJson(res, 200, {
        time_entries: page,
        total_count: totalCount,
        offset,
        limit,
      });
    }
    if (u.pathname === '/redmine/issues.json') {
      stats.issueRequests.push(u.search);
      const idParam = u.searchParams.get('issue_id') || '';
      const wanted = new Set(idParam.split(',').map((s) => Number(s.trim())).filter(Boolean));
      const matched = wanted.size > 0 ? issues.filter((i) => wanted.has(i.id)) : issues;
      return sendJson(res, 200, { issues: matched, total_count: matched.length, offset: 0, limit: 100 });
    }
    return sendJson(res, 404, { errors: ['Not found'] });
  }).then((srv) => ({
    ...srv,
    baseUrl: `${srv.origin}/redmine/`,
    stats,
  }));
}

test('V27-01: Pure calendar math across UTC-8/UTC+8, DST spring/fall transitions, midnight boundaries, leap years, and zero spent_on shift', async () => {
  // 1. Pure calendar date shifts across DST spring-forward (2026-03-08), fall-back (2026-11-01), leap day, year boundary
  assert.equal(shiftCalendarDate('2024-02-28', 1), '2024-02-29');
  assert.equal(shiftCalendarDate('2024-02-29', 1), '2024-03-01');
  assert.equal(shiftCalendarDate('2025-12-31', 1), '2026-01-01');
  assert.equal(shiftCalendarDate('2026-01-01', -1), '2025-12-31');

  // US DST spring-forward Sunday 2026-03-08 (23h day in America/Los_Angeles)
  const dstSpringMon = computeWeekCalendarRange({ anchorYmd: '2026-03-08', weekStartDay: 1 });
  assert.deepEqual(dstSpringMon, { from: '2026-03-02', to: '2026-03-08', weekStartDay: 1 });
  const dstSpringSun = computeWeekCalendarRange({ anchorYmd: '2026-03-08', weekStartDay: 0 });
  assert.deepEqual(dstSpringSun, { from: '2026-03-08', to: '2026-03-14', weekStartDay: 0 });

  // US DST fall-back Sunday 2026-11-01 (25h day in America/Los_Angeles)
  const dstFallMon = computeWeekCalendarRange({ anchorYmd: '2026-11-01', weekStartDay: 1 });
  assert.deepEqual(dstFallMon, { from: '2026-10-26', to: '2026-11-01', weekStartDay: 1 });
  const dstFallSun = computeWeekCalendarRange({ anchorYmd: '2026-11-01', weekStartDay: 0 });
  assert.deepEqual(dstFallSun, { from: '2026-11-01', to: '2026-11-07', weekStartDay: 0 });

  // 2. Midnight boundary: 2026-03-09T01:30:00Z is:
  //    - 2026-03-08 18:30 PDT in America/Los_Angeles (UTC-7 after DST spring-forward!) -> week 2026-03-02..2026-03-08
  //    - 2026-03-09 09:30 CST in Asia/Shanghai (UTC+8)                                -> week 2026-03-09..2026-03-15
  //    And Redmine `spent_on: '2026-03-08'` MUST bucket strictly into `'2026-03-08'` in BOTH timezones (zero off-by-one!).
  const mock = await startV27MockRedmine({
    entries: [
      {
        id: 1,
        project: { id: 10, name: 'Alpha Core' },
        issue: { id: 101 },
        user: { id: 7, name: 'Dev User' },
        activity: { id: 8, name: 'Development' },
        hours: 8.0,
        comments: 'DST boundary entry',
        spent_on: '2026-03-08',
      },
      {
        id: 2,
        project: { id: 10, name: 'Alpha Core' },
        issue: { id: 101 },
        user: { id: 7, name: 'Dev User' },
        activity: { id: 8, name: 'Development' },
        hours: 8.0,
        comments: 'Monday entry',
        spent_on: '2026-03-09',
      },
    ],
    issues: [{ id: 101, project: { id: 10, name: 'Alpha Core' }, tracker: { id: 1, name: 'Bug' }, status: { id: 2, name: 'In Progress' }, subject: 'DST verify' }],
  });

  const fixedNowMs = Date.parse('2026-03-09T01:30:00Z');
  try {
    // America/Los_Angeles (UTC-8 / UTC-7 PDT)
    const cfgLa = normalizePluginConfig({
      baseUrl: mock.baseUrl,
      apiKey: 'v27_la_key',
      timezone: 'America/Los_Angeles',
    });
    const recLa = new PeriodTimesheetReconciler({ client: new RedmineClient(cfgLa), nowFn: () => fixedNowMs });
    const resLa = await recLa.reconcilePeriod({ preset: 'this_week', weekStartDay: 1 });
    assert.equal(resLa.summary.todayYmd, '2026-03-08');
    assert.equal(resLa.summary.from, '2026-03-02');
    assert.equal(resLa.summary.to, '2026-03-08');
    const day08La = resLa.days.find((d) => d.spentOn === '2026-03-08');
    assert.equal(day08La.loggedHours, 8.0, 'UTC-8/PDT must NEVER shift spent_on="2026-03-08" back to 2026-03-07');
    assert.equal(resLa.days.find((d) => d.spentOn === '2026-03-07').loggedHours, 0);

    // Asia/Shanghai (UTC+8)
    const cfgSh = normalizePluginConfig({
      baseUrl: mock.baseUrl,
      apiKey: 'v27_sh_key',
      timezone: 'Asia/Shanghai',
    });
    const recSh = new PeriodTimesheetReconciler({ client: new RedmineClient(cfgSh), nowFn: () => fixedNowMs });
    const resSh = await recSh.reconcilePeriod({ preset: 'this_week', weekStartDay: 1 });
    assert.equal(resSh.summary.todayYmd, '2026-03-09');
    assert.equal(resSh.summary.from, '2026-03-09');
    assert.equal(resSh.summary.to, '2026-03-15');
    const day09Sh = resSh.days.find((d) => d.spentOn === '2026-03-09');
    assert.equal(day09Sh.loggedHours, 8.0, 'UTC+8 must bucket spent_on="2026-03-09" verbatim');

    // Cross-DST custom range in America/Los_Angeles (2026-03-07..2026-03-10 -> exact 4 calendar days)
    const resCustomLa = await recLa.reconcilePeriod({ preset: 'custom', from: '2026-03-07', to: '2026-03-10' });
    assert.deepEqual(
      resCustomLa.days.map((d) => d.spentOn),
      ['2026-03-07', '2026-03-08', '2026-03-09', '2026-03-10']
    );
    assert.equal(resCustomLa.days[1].loggedHours, 8.0);
    assert.equal(resCustomLa.days[2].loggedHours, 8.0);
    assert.equal(mock.stats.writeRequests.length, 0);
  } finally {
    mock.server.close();
  }
});

test('V27-02: Personal numeric user_id scope filtering, >100 entry multi-page pagination aggregation, and fail-closed pagination overflow', async () => {
  // Build 145 entries for current user (id=7) across 2 pages + 15 leaked foreign entries (user.id=99)
  const entries = [];
  let eid = 1000;
  for (let i = 0; i < 145; i += 1) {
    const dayNum = (i % 5) + 1; // 2026-12-21..2026-12-25 (Mon..Fri)
    entries.push({
      id: eid++,
      project: { id: i % 2 === 0 ? 10 : 20, name: i % 2 === 0 ? 'Alpha Core' : 'Beta Infra' },
      issue: { id: 500 + (i % 4) },
      user: { id: 7, name: 'Dev User' },
      activity: { id: 8, name: 'Development' },
      hours: 0.25,
      comments: `Entry ${i}`,
      spent_on: `2026-12-${String(20 + dayNum).padStart(2, '0')}`,
    });
  }
  for (let f = 0; f < 15; f += 1) {
    entries.push({
      id: eid++,
      project: { id: 10, name: 'Alpha Core' },
      issue: { id: 500 },
      user: { id: 99, name: 'Other Teammate' },
      activity: { id: 8, name: 'Development' },
      hours: 8.0,
      comments: 'Foreign teammate work (must be excluded!)',
      spent_on: '2026-12-21',
    });
  }

  const mock = await startV27MockRedmine({
    entries,
    issues: [500, 501, 502, 503].map((id) => ({
      id,
      project: { id: id % 2 === 0 ? 10 : 20, name: id % 2 === 0 ? 'Alpha Core' : 'Beta Infra' },
      tracker: { id: 1, name: 'Bug' },
      status: { id: 2, name: 'In Progress' },
      subject: `Task #${id}`,
    })),
  });

  try {
    const cfg = normalizePluginConfig({
      baseUrl: mock.baseUrl,
      apiKey: 'v27_page_key',
      timezone: 'Asia/Shanghai',
    });
    const client = new RedmineClient(cfg);
    const reconciler = new PeriodTimesheetReconciler({ client, nowFn: () => Date.parse('2026-12-24T04:00:00Z') });

    const res = await reconciler.reconcilePeriod({ preset: 'this_week', weekStartDay: 1 });
    // Verify explicit numeric user_id=7 was sent on every time_entries.json request
    assert.ok(mock.stats.timeEntryRequests.length >= 2, 'Must paginate across >= 2 pages for 160 raw entries');
    for (const qs of mock.stats.timeEntryRequests) {
      assert.ok(qs.includes('user_id=7'), `Expected explicit user_id=7 query param, got: ${qs}`);
    }
    // Foreign user's 15 entries (120h) MUST be excluded; all 145 personal entries (36.25h) MUST be aggregated!
    assert.equal(res.summary.entryCount, 145);
    assert.equal(res.summary.totalLoggedHours, 36.25);
    assert.equal(res.summary.pagesFetched, 2);
    assert.equal(res.summary.projectCount, 2);
    assert.equal(res.summary.issueCount, 4);

    // Fail-closed pagination overflow when total_count exceeds maxPages * 100
    mock.stats.forceTotalCount = 500;
    await assert.rejects(
      () => reconciler.reconcilePeriod({ preset: 'this_week', maxPages: 1 }),
      (e) => e?.statusCode === 502 && e?.code === 'UPSTREAM_PAGINATION_OVERFLOW'
    );
  } finally {
    mock.server.close();
  }
});

test('V27-03: Multi-project mixed hours, configurable weekStartDay & daily baseline, and missing/under/over/excessive/unlinked anomaly detection', async () => {
  // Week 2026-12-21 (Mon) .. 2026-12-27 (Sun)
  // Mon 21: Alpha 4h + Beta 4h = 8h -> ok
  // Tue 22: 0h -> missing_day (漏填日)
  // Wed 23: Alpha 5h -> under_quota (缺口 3h)
  // Thu 24: Alpha 13h single entry -> over_quota (+5h) + single_entry_excessive (>12h)
  // Fri 25: Beta 8h (unlinked issueId=0) -> ok + unlinked_entry
  // Sat 26: Alpha 2h (weekend quota 0) -> over_quota (休息日填报 2h)
  // Sun 27: 0h -> off
  const entries = [
    { id: 1, project: { id: 10, name: 'Alpha Core' }, issue: { id: 101 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 4, comments: 'Alpha part', spent_on: '2026-12-21' },
    { id: 2, project: { id: 20, name: 'Beta Infra' }, issue: { id: 201 }, user: { id: 7 }, activity: { id: 9, name: 'Ops' }, hours: 4, comments: 'Beta part', spent_on: '2026-12-21' },
    { id: 3, project: { id: 10, name: 'Alpha Core' }, issue: { id: 101 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 5, comments: 'Short day', spent_on: '2026-12-23' },
    { id: 4, project: { id: 10, name: 'Alpha Core' }, issue: { id: 102 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 13, comments: 'Long incident', spent_on: '2026-12-24' },
    { id: 5, project: { id: 20, name: 'Beta Infra' }, issue: null, user: { id: 7 }, activity: { id: 9, name: 'Ops' }, hours: 8, comments: 'General ops', spent_on: '2026-12-25' },
    { id: 6, project: { id: 10, name: 'Alpha Core' }, issue: { id: 102 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 2, comments: 'Weekend patch', spent_on: '2026-12-26' },
  ];
  const mock = await startV27MockRedmine({
    entries,
    issues: [
      { id: 101, project: { id: 10, name: 'Alpha Core' }, tracker: { id: 1, name: 'Bug' }, status: { id: 3, name: 'Resolved' }, subject: 'Fix auth' },
      { id: 102, project: { id: 10, name: 'Alpha Core' }, tracker: { id: 1, name: 'Bug' }, status: { id: 2, name: 'In Progress' }, subject: 'Hotfix crash' },
      { id: 201, project: { id: 20, name: 'Beta Infra' }, tracker: { id: 2, name: 'Task' }, status: { id: 5, name: 'Closed' }, subject: 'CI upgrade' },
    ],
  });

  try {
    const cfg = normalizePluginConfig({
      baseUrl: mock.baseUrl,
      apiKey: 'v27_multi_key',
      timezone: 'Asia/Shanghai',
      dailyQuota: { monToThuHours: 8, fridayHours: 8, weekendHours: 0, weekStartDay: 0 }, // default Sunday in config
    });
    const reconciler = new PeriodTimesheetReconciler({
      client: new RedmineClient(cfg),
      nowFn: () => Date.parse('2026-12-24T04:00:00Z'),
    });

    // Respects config default weekStartDay = 0 (Sun 2026-12-20 .. Sat 2026-12-26)
    const sunWeek = await reconciler.reconcilePeriod({ preset: 'this_week' });
    assert.equal(sunWeek.summary.weekStartDay, 0);
    assert.equal(sunWeek.summary.from, '2026-12-20');
    assert.equal(sunWeek.summary.to, '2026-12-26');

    // Explicit Monday weekStartDay = 1 (Mon 2026-12-21 .. Sun 2026-12-27)
    const monWeek = await reconciler.reconcilePeriod({ preset: 'this_week', weekStartDay: 1 });
    assert.equal(monWeek.summary.from, '2026-12-21');
    assert.equal(monWeek.summary.to, '2026-12-27');
    assert.equal(monWeek.summary.totalLoggedHours, 36);
    assert.equal(monWeek.summary.totalQuotaHours, 40);
    assert.equal(monWeek.summary.missingDaysCount, 1);
    assert.equal(monWeek.summary.underQuotaDaysCount, 1);
    assert.equal(monWeek.summary.overQuotaDaysCount, 2);

    const statusByDate = Object.fromEntries(monWeek.days.map((d) => [d.spentOn, d.status]));
    assert.deepEqual(statusByDate, {
      '2026-12-21': 'ok',
      '2026-12-22': 'missing',
      '2026-12-23': 'under',
      '2026-12-24': 'over',
      '2026-12-25': 'ok',
      '2026-12-26': 'over',
      '2026-12-27': 'off',
    });

    const anomalyKinds = new Set(monWeek.anomalies.map((a) => a.kind));
    assert.ok(anomalyKinds.has('missing_day'));
    assert.ok(anomalyKinds.has('under_quota'));
    assert.ok(anomalyKinds.has('over_quota'));
    assert.ok(anomalyKinds.has('single_entry_excessive'));
    assert.ok(anomalyKinds.has('unlinked_entry'));

    // Multi-project totals: Alpha Core = 4 + 5 + 13 + 2 = 24h; Beta Infra = 4 + 8 = 12h
    assert.equal(monWeek.byProject.length, 2);
    assert.equal(monWeek.byProject[0].projectName, 'Alpha Core');
    assert.equal(monWeek.byProject[0].totalHours, 24);
    assert.equal(monWeek.byProject[1].projectName, 'Beta Infra');
    assert.equal(monWeek.byProject[1].totalHours, 12);

    // Ad-hoc dailyBaselineHours override (e.g. 6h/day -> total quota 30h; Wed 23 5h still under by 1h, Mon 21 8h now over!)
    const baseline6 = await reconciler.reconcilePeriod({ preset: 'this_week', weekStartDay: 1, dailyBaselineHours: 6 });
    assert.equal(baseline6.summary.totalQuotaHours, 30);
    assert.equal(baseline6.days.find((d) => d.spentOn === '2026-12-21').status, 'over');
    assert.equal(baseline6.days.find((d) => d.spentOn === '2026-12-23').gapHours, 1);

    // last_week preset shifts exact 7 calendar days backward
    const lastWeek = await reconciler.reconcilePeriod({ preset: 'last_week', weekStartDay: 1 });
    assert.equal(lastWeek.summary.from, '2026-12-14');
    assert.equal(lastWeek.summary.to, '2026-12-20');
  } finally {
    mock.server.close();
  }
});

test('V27-04: Read-only Markdown / CSV (RFC-4180 + formula-injection neutralization) / JSON report export and HTTP download headers', async () => {
  const entries = [
    {
      id: 11,
      project: { id: 10, name: 'Alpha | Core' },
      issue: { id: 101 },
      user: { id: 7 },
      activity: { id: 8, name: 'Dev' },
      hours: 8,
      comments: '=CMD("evil") | line1\nline2',
      spent_on: '2026-12-21',
    },
    {
      id: 12,
      project: { id: 20, name: 'Beta Infra' },
      issue: { id: 202 },
      user: { id: 7 },
      activity: { id: 9, name: 'Review' },
      hours: 4,
      comments: '  +SUM(A1:A2), "quoted"',
      spent_on: '2026-12-22',
    },
  ];
  const mock = await startV27MockRedmine({
    entries,
    issues: [
      { id: 101, project: { id: 10, name: 'Alpha | Core' }, tracker: { id: 1, name: 'Bug' }, status: { id: 3, name: 'Resolved' }, subject: 'Fix | pipe' },
      { id: 202, project: { id: 20, name: 'Beta Infra' }, tracker: { id: 2, name: 'Task' }, status: { id: 2, name: 'In Progress' }, subject: '@FormulaSubject' },
    ],
  });

  try {
    // Unit-check CSV formula-injection neutralization directly
    assert.equal(escapeCsvCell('=1+1'), "'=1+1");
    assert.equal(escapeCsvCell('  +SUM(A1)'), "'  +SUM(A1)");
    assert.equal(escapeCsvCell('-2+3'), "'-2+3");
    assert.equal(escapeCsvCell('@HYPERLINK("x")'), `"'@HYPERLINK(""x"")"`);
    assert.equal(escapeCsvCell('\t=cmd'), "'\t=cmd");

    const secretKey = 'v27_super_secret_api_key_999';
    const runtime = createRedminePluginRuntime(
      { baseUrl: mock.baseUrl, apiKey: secretKey, timezone: 'Asia/Shanghai' },
      { nowFn: () => Date.parse('2026-12-24T04:00:00Z') }
    );
    const apiSrv = await startHttpServer((req, res) => runtime.httpHandler(req, res));

    try {
      // 1. Markdown draft
      const mdRes = await fetch(`${apiSrv.origin}/api/redmine/timesheet/report?preset=this_week&weekStartDay=1&format=markdown`);
      assert.equal(mdRes.status, 200);
      const mdDto = await mdRes.json();
      assert.equal(mdDto.format, 'markdown');
      assert.equal(mdDto.filename, 'redmine-timesheet-2026-12-21-to-2026-12-27.md');
      assert.ok(mdDto.content.includes('只读草稿声明'));
      assert.ok(mdDto.content.includes('Alpha \\| Core'), 'Pipe in Markdown table must be escaped');
      assert.ok(mdDto.content.includes('2026-12-23') && mdDto.content.includes('漏填日'));
      assert.ok(!mdDto.content.includes(secretKey));

      // 2. CSV draft + HTTP download=1 security headers
      const csvDlRes = await fetch(
        `${apiSrv.origin}/api/redmine/timesheet/report?preset=this_week&weekStartDay=1&format=csv&download=1`
      );
      assert.equal(csvDlRes.status, 200);
      assert.match(csvDlRes.headers.get('content-type') || '', /^text\/csv/i);
      assert.equal(
        csvDlRes.headers.get('content-disposition'),
        'attachment; filename="redmine-timesheet-2026-12-21-to-2026-12-27.csv"'
      );
      assert.equal(csvDlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(csvDlRes.headers.get('cache-control'), 'no-store');
      const csvText = await csvDlRes.text();
      assert.ok(csvText.startsWith('spent_on,weekday,project_id,project_name,issue_id,issue_subject,activity,hours,comments,'));
      assert.ok(csvText.includes(`"'=CMD(""evil"") | line1`), 'Formula comment must be neutralized with leading single quote');
      assert.ok(csvText.includes("'@FormulaSubject"), 'Formula subject must be neutralized');
      assert.ok(csvText.includes('2026-12-23,周三,,,,,,0,,8,0,漏填日'), 'Missing workdays must be represented in CSV');

      // 3. JSON draft
      const jsonRes = await fetch(`${apiSrv.origin}/api/redmine/timesheet/report?preset=this_week&weekStartDay=1&format=json`);
      assert.equal(jsonRes.status, 200);
      const jsonDto = await jsonRes.json();
      assert.equal(jsonDto.format, 'json');
      const parsed = JSON.parse(jsonDto.content);
      assert.equal(parsed.schemaVersion, 1);
      assert.equal(parsed.readOnlyDraft, true);
      assert.equal(parsed.summary.totalLoggedHours, 12);
      assert.equal(parsed.byProject.length, 2);

      // Zero mutations against upstream Redmine!
      assert.equal(mock.stats.writeRequests.length, 0);
    } finally {
      apiSrv.server.close();
      runtime.dispose();
    }
  } finally {
    mock.server.close();
  }
});

test('V27-05: Strict HTTP query validation, explicit project filter vs multi-project default, and DSH_ROUTE_DESCRIPTORS coverage', async () => {
  const entries = [
    { id: 1, project: { id: 10, name: 'Alpha Core' }, issue: { id: 101 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 3, comments: 'Alpha', spent_on: '2026-12-21' },
    { id: 2, project: { id: 20, name: 'Beta Infra' }, issue: { id: 201 }, user: { id: 7 }, activity: { id: 9, name: 'Ops' }, hours: 5, comments: 'Beta', spent_on: '2026-12-21' },
  ];
  const mock = await startV27MockRedmine({ entries });
  const runtime = createRedminePluginRuntime(
    { baseUrl: mock.baseUrl, apiKey: 'v27_val_key', timezone: 'Asia/Shanghai', defaultProjectId: 10, defaultProjectKey: 'alpha' },
    { nowFn: () => Date.parse('2026-12-24T04:00:00Z') }
  );
  const apiSrv = await startHttpServer((req, res) => runtime.httpHandler(req, res));

  try {
    // Omitted ?project= aggregates ALL projects (even when defaultProjectId=10 is configured!)
    const allRes = await fetch(`${apiSrv.origin}/api/redmine/timesheet/reconcile?preset=this_week`);
    assert.equal(allRes.status, 200);
    const allJson = await allRes.json();
    assert.equal(allJson.summary.totalLoggedHours, 8);
    assert.equal(allJson.summary.projectCount, 2);

    // Explicit ?project=20 filters strictly to Beta Infra (5h)
    const betaRes = await fetch(`${apiSrv.origin}/api/redmine/timesheet/reconcile?preset=this_week&project=20`);
    assert.equal(betaRes.status, 200);
    const betaJson = await betaRes.json();
    assert.equal(betaJson.summary.totalLoggedHours, 5);
    assert.equal(betaJson.summary.projectCount, 1);
    assert.equal(betaJson.byProject[0].projectId, 20);

    // Invalid parameters rejected cleanly with 400
    for (const badPath of [
      '/api/redmine/timesheet/reconcile?preset=bogus',
      '/api/redmine/timesheet/reconcile?weekStartDay=7',
      '/api/redmine/timesheet/reconcile?weekStartDay=abc',
      '/api/redmine/timesheet/reconcile?dailyBaselineHours=0',
      '/api/redmine/timesheet/reconcile?dailyBaselineHours=25',
      '/api/redmine/timesheet/reconcile?preset=custom&from=2026-12-25&to=2026-12-20',
      '/api/redmine/timesheet/reconcile?preset=custom&from=2026-01-01&to=2026-06-01',
      '/api/redmine/timesheet/report?format=xlsx',
    ]) {
      const r = await fetch(`${apiSrv.origin}${badPath}`);
      assert.equal(r.status, 400, `Expected 400 for ${badPath}, got ${r.status}`);
    }

    // DSH_ROUTE_DESCRIPTORS includes both v0.2.7 routes
    const routeKeys = new Set(DSH_ROUTE_DESCRIPTORS.map((r) => `${r.method} ${r.path}`));
    assert.ok(routeKeys.has('GET /api/redmine/timesheet/reconcile'));
    assert.ok(routeKeys.has('GET /api/redmine/timesheet/report'));
  } finally {
    apiSrv.server.close();
    runtime.dispose();
    mock.server.close();
  }
});

test('V27-06: Workbench reconcile modal aborts in-flight requests on dispose and drops stale out-of-order responses', async () => {
  let resolveFirst;
  let resolveSecond;
  let callIdx = 0;
  let abortedCount = 0;

  const fakeApi = {
    async reconcileTimesheetPeriod({ preset, signal }) {
      callIdx += 1;
      const myCall = callIdx;
      if (signal) {
        signal.addEventListener('abort', () => {
          abortedCount += 1;
        });
      }
      return await new Promise((resolve) => {
        const payload = {
          summary: {
            preset,
            from: myCall === 1 ? '2026-12-21' : '2026-12-14',
            to: myCall === 1 ? '2026-12-27' : '2026-12-20',
            spanDays: 7,
            timezone: 'Asia/Shanghai',
            todayYmd: '2026-12-24',
            weekStartDay: 1,
            userId: 7,
            userName: 'Dev',
            totalLoggedHours: myCall === 1 ? 8 : 40,
            totalQuotaHours: 40,
            totalGapHours: myCall === 1 ? 32 : 0,
            totalOvertimeHours: 0,
            entryCount: 1,
            projectCount: 1,
            issueCount: 1,
            missingDaysCount: 0,
            underQuotaDaysCount: 0,
            overQuotaDaysCount: 0,
            anomalyCount: 0,
            pagesFetched: 1,
            readOnly: true,
          },
          days: [],
          byProject: [],
          byIssue: [],
          anomalies: [],
        };
        if (myCall === 1) resolveFirst = () => resolve(payload);
        else resolveSecond = () => resolve(payload);
      });
    },
  };

  const wb = new RedmineWorkbenchView({
    mountEl: { innerHTML: '', querySelector: () => null },
    apiClient: fakeApi,
  });

  wb.openReconcileModal();
  await new Promise((r) => setTimeout(r, 10));
  // Trigger a second request (e.g., switching to last_week) before first resolves -> aborts #1!
  wb.state.activeModal.preset = 'last_week';
  const secondPromise = wb._handleDelegatedClick({
    target: { closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'reconcile-apply-query' : null) }) },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(abortedCount, 1, 'New reconcile query must abort superseded in-flight request');

  // Resolve #2 first, then stale #1 late -> modal must keep #2 (totalLoggedHours=40), NOT regress to #1 (8)!
  resolveSecond();
  await secondPromise;
  assert.equal(wb.state.activeModal.data.summary.totalLoggedHours, 40);
  resolveFirst();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(wb.state.activeModal.data.summary.totalLoggedHours, 40, 'Stale reconcile response must be dropped');

  // Render pure draft format sanity check via exported renderPeriodReportDraft
  const mdDraft = renderPeriodReportDraft(wb.state.activeModal.data, 'markdown');
  assert.equal(mdDraft.format, 'markdown');
  assert.ok(mdDraft.content.includes('2026-12-14 至 2026-12-20'));

  wb.dispose();
});

test('V27-07 (Review Hardening #1..#6): Strict arg coercion, 0.004 baseline rejection, issue-hydrated projectName fallback, and reconcile modal state consistency on error/custom/format', async () => {
  // 1. Finding #6: computeWeekCalendarRange & shiftCalendarDate reject null / "" / "   " / [] / booleans
  for (const bad of [null, '', '   ', [], true, false, 1.5, NaN]) {
    assert.throws(
      () => computeWeekCalendarRange({ anchorYmd: '2026-12-24', weekStartDay: bad }),
      (e) => e?.code === 'INVALID_PARAMS'
    );
    assert.throws(
      () => shiftCalendarDate('2026-12-24', bad),
      (e) => e?.code === 'INVALID_PARAMS'
    );
  }

  // 2. Findings #4, #5, #6: issue-hydrated projectName prevents "未归属项目" poisoning; 0.004 baseline rejected; whitespace weekStartDay falls back to config
  const entries = [
    // First entry omits `project` entirely but links issue #101 (hydrated to Alpha Core, id 10)
    { id: 1, project: null, issue: { id: 101 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 4, comments: 'No project field', spent_on: '2026-12-21' },
    // Second entry has full project metadata for id 10
    { id: 2, project: { id: 10, name: 'Alpha Core' }, issue: { id: 101 }, user: { id: 7 }, activity: { id: 8, name: 'Dev' }, hours: 4, comments: 'With project', spent_on: '2026-12-21' },
  ];
  const mock = await startV27MockRedmine({
    entries,
    issues: [
      { id: 101, project: { id: 10, name: 'Alpha Core' }, tracker: { id: 1, name: 'Bug' }, status: { id: 2, name: 'In Progress' }, subject: 'Hydrated project check' },
    ],
  });

  try {
    const cfg = normalizePluginConfig({
      baseUrl: mock.baseUrl,
      apiKey: 'v27_h_key',
      timezone: 'Asia/Shanghai',
      dailyQuota: { monToThuHours: 8, fridayHours: 8, weekendHours: 0, weekStartDay: 1 },
    });
    const reconciler = new PeriodTimesheetReconciler({
      client: new RedmineClient(cfg),
      nowFn: () => Date.parse('2026-12-24T04:00:00Z'),
    });

    // Sub-cent dailyBaselineHours (`0.004` rounds to `0`) must be rejected with 400 INVALID_PARAMS
    await assert.rejects(
      () => reconciler.reconcilePeriod({ preset: 'this_week', dailyBaselineHours: 0.004 }),
      (e) => e?.statusCode === 400 && e?.code === 'INVALID_PARAMS'
    );

    // Whitespace-only weekStartDay falls back to config weekStartDay (1 = Monday), NOT Sunday (0)
    const wsRes = await reconciler.reconcilePeriod({ preset: 'this_week', weekStartDay: '   ' });
    assert.equal(wsRes.summary.weekStartDay, 1);
    assert.equal(wsRes.summary.from, '2026-12-21');
    // Issue-hydrated projectName must be 'Alpha Core', NOT '未归属项目'
    assert.equal(wsRes.byProject.length, 1);
    assert.equal(wsRes.byProject[0].projectId, 10);
    assert.equal(wsRes.byProject[0].projectName, 'Alpha Core');
    assert.equal(wsRes.byProject[0].totalHours, 8);
  } finally {
    mock.server.close();
  }

  // 3. Findings #2 & #3: Reconcile Modal syncs `from`/`to` after non-custom load, clears stale summary/anomalies on error,
  //    clears stale Markdown draft on CSV failure, and blocks exporting stale draft after unapplied edits
  const { renderReconcileModalMarkup } = await import('../web/views/workbench/reconcile-modal.js');
  let failNextReconcile = false;
  let failCsvExport = false;
  const fakeApi = {
    async reconcileTimesheetPeriod({ preset }) {
      if (failNextReconcile) {
        failNextReconcile = false;
        throw new Error('Mock reconcile 400 error');
      }
      return {
        summary: {
          preset,
          from: preset === 'last_week' ? '2026-12-14' : '2026-12-21',
          to: preset === 'last_week' ? '2026-12-20' : '2026-12-27',
          spanDays: 7,
          timezone: 'Asia/Shanghai',
          todayYmd: '2026-12-24',
          weekStartDay: 1,
          userId: 7,
          userName: 'Dev',
          totalLoggedHours: 8,
          totalQuotaHours: 40,
          totalGapHours: 32,
          totalOvertimeHours: 0,
          entryCount: 1,
          projectCount: 1,
          issueCount: 1,
          missingDaysCount: 4,
          underQuotaDaysCount: 0,
          overQuotaDaysCount: 0,
          anomalyCount: 4,
          pagesFetched: 1,
          readOnly: true,
        },
        days: [],
        byProject: [],
        byIssue: [],
        anomalies: [{ kind: 'missing_day', severity: 'warning', spentOn: '2026-12-22', message: '漏填' }],
      };
    },
    async exportTimesheetReport({ format }) {
      if (format === 'csv' && failCsvExport) {
        failCsvExport = false;
        throw new Error('CSV export failed');
      }
      return { format, filename: `report.${format === 'markdown' ? 'md' : format}`, mimeType: 'text/plain', content: `DRAFT:${format}` };
    },
  };

  const wb = new RedmineWorkbenchView({
    mountEl: { innerHTML: '', querySelector: () => null },
    apiClient: fakeApi,
  });
  wb.state.bootstrap = { activeDaySummary: { spentOn: '2026-12-24' } };

  wb.openReconcileModal();
  await new Promise((r) => setTimeout(r, 15));
  // Finding #3: `from`/`to` synced from this_week (2026-12-21..2026-12-27), NOT stuck on defaultToday (2026-12-24..2026-12-24)
  assert.equal(wb.state.activeModal.from, '2026-12-21');
  assert.equal(wb.state.activeModal.to, '2026-12-27');

  // Generate Markdown draft -> switch to CSV with failure -> stale Markdown draft MUST be cleared & buttons disabled!
  wb.state.activeModal.tab = 'draft';
  await wb._handleDelegatedClick({
    target: { closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'reconcile-format' : k === 'data-format' ? 'markdown' : null) }) },
  });
  assert.equal(wb.state.activeModal.reportDraft?.format, 'markdown');

  failCsvExport = true;
  await wb._handleDelegatedClick({
    target: { closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'reconcile-format' : k === 'data-format' ? 'csv' : null) }) },
  });
  assert.equal(wb.state.activeModal.reportDraft, null, 'Failed CSV fetch must clear prior Markdown draft');
  const csvErrHtml = renderReconcileModalMarkup(wb.state.activeModal);
  assert.ok(!csvErrHtml.includes('DRAFT:markdown'), 'Failed CSV view must never display stale Markdown draft');
  assert.ok(csvErrHtml.includes('data-action="download-report-draft" disabled'));

  // Subsequent reconcile error MUST clear stale summary & anomalies from markup
  failNextReconcile = true;
  await wb._handleDelegatedClick({
    target: { closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'reconcile-apply-query' : null) }) },
  });
  const errHtml = renderReconcileModalMarkup(wb.state.activeModal);
  assert.ok(!errHtml.includes('data-role="reconcile-summary"'), 'Error state must not render stale summary');
  assert.ok(!errHtml.includes('data-role="reconcile-anomalies"'), 'Error state must not render stale anomalies');
  assert.ok(errHtml.includes('Mock reconcile 400 error'));

  wb.dispose();
});
