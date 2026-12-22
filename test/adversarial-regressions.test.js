import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TextileMacroCodec } from '../src/adapters/textile-macro-codec.js';
import { HierarchyAggregator, normalizeIssueRelations } from '../src/domain/hierarchy-aggregator.js';
import { TriageNoteStore } from '../src/domain/triage-note-store.js';
import { RedmineProjectionService } from '../src/projections.js';
import { RouteSecurityGuard } from '../src/security.js';
import { OverlayStackController } from '../web/core/overlay-stack.js';

test('Adversarial Goldfish audit regression suite (T-17 through T-21)', async (t) => {
  await t.test('T-17: freezes <pre><code> before Kroki scan, blocks prototype-chain diagram types, and avoids link double-encoding', async () => {
    const krokiCalls = [];
    const codec = new TextileMacroCodec({
      krokiBaseUrl: 'https://kroki.internal/api', // no trailing slash -> must preserve `/api/`!
      fetchImpl: async (url, init) => {
        krokiCalls.push({ url, body: init.body });
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml; charset=utf-8' },
        });
      },
    });

    // 1. Kroki inside <pre><code> + prototype property names (`toString`, `__proto__`, `constructor`) must issue ZERO requests!
    const input = [
      '<pre><code>',
      '{{kroki(mermaid)',
      'graph TD; SECRET-->LEAK;',
      '}}',
      '</code></pre>',
      '{{kroki(toString)',
      'graph TD; A-->B;',
      '}}',
      '{{kroki(constructor)',
      'graph TD; A-->B;',
      '}}',
      '{{kroki(mermaid/svg)',
      'graph LR; Safe-->Diagram;',
      '}}',
      '参见 [[Foo&Bar|A&B]] 以及 "Click":https://example.com"onmouseover="alert(1)',
    ].join('\n');

    const { renderedHtml, krokiFallbackBlocks } = await codec.renderTextileToSafeHtml(input);
    assert.equal(krokiCalls.length, 1, 'Only the legitimate outside-<pre> mermaid block may call Kroki');
    assert.equal(krokiCalls[0].url, 'https://kroki.internal/api/mermaid/svg', 'Must preserve /api/ sub-path');
    assert.equal(krokiCalls[0].body.includes('SECRET'), false);
    assert.equal(krokiFallbackBlocks.length, 2, 'toString and constructor fall back safely without HTTP requests');
    assert.ok(renderedHtml.includes('href="#wiki:Foo%26Bar"'), 'Wiki href must encode & once, not %26amp%3B');
    assert.ok(renderedHtml.includes('href="https://example.com"'), 'External link must stop before &quot;');
    assert.equal(renderedHtml.includes('onmouseover="alert'), false);
  });

  await t.test('T-18: TriageNoteStore blocks hardlinks (nlink > 1), directory masquerading, boolean issueId coercion, and memory mutation', async () => {
    const store = new TriageNoteStore();

    // Reject boolean `true` -> `1` coercion
    await assert.rejects(() => store.readNote(true), (err) => err.statusCode === 400);
    await assert.rejects(
      () => store.writeNote(true, { readiness: 'plan-ready', changeProposal: 'no', contentMd: 'x' }),
      (err) => err.statusCode === 400
    );

    // Memory fallback immutability
    await store.writeNote(10, { readiness: 'plan-ready', changeProposal: 'no', contentMd: 'original' });
    const m1 = await store.readNote(10);
    m1.contentMd = 'MUTATED_BY_CALLER';
    const m2 = await store.readNote(10);
    assert.equal(m2.contentMd, 'original');

    const wsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rm-hl-ws-'));
    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rm-hl-out-'));
    const secretFile = path.join(outDir, 'secret.md');
    await fs.writeFile(secretFile, 'TOP_SECRET_HARDLINK_TARGET', 'utf8');

    t.after(async () => {
      await fs.rm(wsRoot, { recursive: true, force: true });
      await fs.rm(outDir, { recursive: true, force: true });
    });

    const issue20Dir = path.join(wsRoot, '.changes', '20');
    await fs.mkdir(issue20Dir, { recursive: true });
    await fs.link(secretFile, path.join(issue20Dir, 'research.md'));

    await assert.rejects(
      () => store.readNote(20, { workspaceRoot: wsRoot }),
      (err) => err.statusCode === 403 && err.code === 'HARDLINK_ESCAPE_REJECTED'
    );
    await assert.rejects(
      () => store.writeNote(20, { readiness: 'plan-ready', changeProposal: 'no', contentMd: 'overwrite' }, { workspaceRoot: wsRoot }),
      (err) => err.statusCode === 403 && err.code === 'HARDLINK_ESCAPE_REJECTED'
    );

    // Directory placed at `.changes/50/research.md` -> controlled 403 INVALID_PATH_TYPE instead of raw EISDIR
    await fs.mkdir(path.join(wsRoot, '.changes', '50', 'research.md'), { recursive: true });
    await assert.rejects(
      () => store.readNote(50, { workspaceRoot: wsRoot }),
      (err) => err.statusCode === 403 && err.code === 'INVALID_PATH_TYPE'
    );
  });

  await t.test('T-19: RouteSecurityGuard blocks cross-scheme Origin, userinfo in Origin, and malformed Host ports', async () => {
    const guard = new RouteSecurityGuard();

    // Cross-scheme (`https:` Origin hitting unencrypted `http:` socket)
    await assert.rejects(
      () =>
        guard.assertAuthorized({
          method: 'POST',
          socket: { remoteAddress: '127.0.0.1', encrypted: false },
          headers: {
            host: 'localhost:3000',
            origin: 'https://localhost:3000',
            'x-dsh-redmine-client': '1',
          },
        }),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );

    // Userinfo in Origin
    await assert.rejects(
      () =>
        guard.assertAuthorized({
          method: 'POST',
          socket: { remoteAddress: '127.0.0.1', encrypted: false },
          headers: {
            host: 'localhost:3000',
            origin: 'http://user:pass@localhost:3000',
            'x-dsh-redmine-client': '1',
          },
        }),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );

    // Out-of-range port & multi-colon Host
    for (const badHost of ['localhost:99999', 'localhost:0', 'localhost:3000:4000']) {
      await assert.rejects(
        () =>
          guard.assertAuthorized({
            method: 'GET',
            socket: { remoteAddress: '127.0.0.1' },
            headers: { host: badHost },
          }),
        (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_HOST'
      );
    }
  });

  await t.test('T-20: RedmineProjectionService preserves full atomicity on async errors and rejects concurrent TOCTOU lost updates', async () => {
    let clockMs = 1_000_000;
    const mockGuardrails = {
      getIssueDetail: async (id) => {
        await new Promise((r) => setTimeout(r, 20));
        if (id === 404) {
          const e = new Error('Not found');
          e.statusCode = 404;
          throw e;
        }
        return {
          issue: {
            id,
            tracker: { name: 'Bug' },
            subject: `Issue #${id}`,
            status: { id: 2, name: 'In Progress', displayLabelZh: '进行中' },
            parentId: null,
            customFields: { cf_56: `fix/${id}` },
            relations: [],
            triageNote: { readiness: 'plan-ready' },
          },
          subtree: undefined,
        };
      },
    };

    const svc = new RedmineProjectionService({
      guardrails: mockGuardrails,
      nowFn: () => clockMs,
    });
    svc.ensureSession('s1');

    // Bind #100 (`rev -> 2`) and start timer (`rev -> 3`)
    await svc.updateBinding('s1', { expectedRev: 1, boundIssueId: 100 });
    await svc.updateBinding('s1', { expectedRev: 2, timerAction: 'start' });
    clockMs += 65_000;

    // Path A: Switch to failing #404 while timer is running -> MUST NOT pause timer or bump accumulatedSec!
    await assert.rejects(() => svc.updateBinding('s1', { expectedRev: 3, boundIssueId: 404 }));
    let snap = svc.getProjection('s1');
    assert.equal(snap.rev, 3);
    assert.equal(snap.boundIssue.id, 100);
    assert.equal(snap.timer.running, true);
    assert.equal(snap.timer.accumulatedSec, 0);

    // Path C: `boundIssueId: null` + `timerAction: 'start'` -> MUST throw 400 with ZERO state change!
    await assert.rejects(
      () => svc.updateBinding('s1', { expectedRev: 3, boundIssueId: null, timerAction: 'start' }),
      (err) => err.statusCode === 400
    );
    snap = svc.getProjection('s1');
    assert.equal(snap.rev, 3);
    assert.equal(snap.boundIssue.id, 100);
    assert.equal(snap.timer.running, true);

    // Pause timer legitimately (`rev -> 4, accumulatedSec = 65`)
    await svc.updateBinding('s1', { expectedRev: 3, timerAction: 'pause' });

    // Path B: `timerAction: 'reset'` + failing `boundIssueId: 404` -> MUST NOT wipe `accumulatedSec = 65`!
    await assert.rejects(() =>
      svc.updateBinding('s1', { expectedRev: 4, stagedIssueId: 100, timerAction: 'reset', boundIssueId: 404 })
    );
    snap = svc.getProjection('s1');
    assert.equal(snap.rev, 4);
    assert.equal(snap.timer.accumulatedSec, 65);

    // Concurrent TOCTOU race: two simultaneous `expectedRev: 4` switches (`#201` vs `#202`) -> exactly ONE wins!
    const outcomes = await Promise.allSettled([
      svc.updateBinding('s1', { expectedRev: 4, boundIssueId: 201 }),
      svc.updateBinding('s1', { expectedRev: 4, boundIssueId: 202 }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.statusCode, 409);
    assert.equal(rejected[0].reason.code, 'STALE_PROJECTION_REV');
  });

  await t.test('T-21: OverlayStackController viewport-dismiss restores focus, self-relations are dropped, and wide BFS discovers all grandchildren', async () => {
    const winListeners = new Map();
    const fakeDoc = { activeElement: null, addEventListener: () => {}, removeEventListener: () => {} };
    const fakeWin = {
      addEventListener: (tName, fn) => winListeners.set(tName, fn),
      removeEventListener: (tName) => winListeners.delete(tName),
    };
    const triggerBtn = {
      focused: false,
      focus() {
        this.focused = true;
        fakeDoc.activeElement = this;
      },
    };
    const menuOption = {
      focus() {
        fakeDoc.activeElement = this;
      },
    };

    const stack = new OverlayStackController(fakeDoc, fakeWin);
    let closed = false;
    stack.push({
      id: 'menu-test',
      triggerEl: triggerBtn,
      dismissOnViewportChange: true,
      onClose: () => {
        closed = true;
      },
    });
    menuOption.focus();
    assert.equal(fakeDoc.activeElement, menuOption);

    // Trigger scroll -> menu closes AND focus returns to `triggerBtn`!
    winListeners.get('scroll')();
    assert.equal(closed, true);
    assert.equal(fakeDoc.activeElement, triggerBtn);
    stack.destroy();

    // Self-relation rejection
    const selfRels = normalizeIssueRelations(
      10,
      [{ id: 1, issue_id: 10, issue_to_id: 10, relation_type: 'blocks' }],
      new Map()
    );
    assert.equal(selfRels.length, 0);

    // Wide BFS frontier: root #1 with 9 children (#10..#18), each having 1 grandchild (#100..#108)
    const childrenMap = new Map([[1, []]]);
    for (let c = 10; c <= 18; c += 1) {
      childrenMap.get(1).push({ id: c, parent: { id: 1 }, status: { id: 2, name: 'In Progress' } });
      childrenMap.set(c, [{ id: c * 10, parent: { id: c }, status: { id: 1, name: 'New' } }]);
    }
    const stubClient = {
      config: { defaultProjectId: 13 },
      fetchIssuesByIds: async () => [],
      fetchChildrenByParentId: async (pid) => childrenMap.get(pid) || [],
      mapRawIssueToSummary: (raw) => ({
        id: raw.id,
        isAccessible: true,
        projectId: 13,
        tracker: { id: 6, name: 'Task' },
        subject: `Node ${raw.id}`,
        status: { id: raw.status.id, name: raw.status.name, displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false },
        priority: { id: 2, name: 'Normal' },
        assignees: [],
        parentId: raw.parent ? raw.parent.id : null,
        customFields: { cf_56: 'feat/x', cf_90: '', cf_106: [], cf_127: '', cf_137: '', cf_142: '', cf_143: '', cf_144: '', cf_146: '' },
        relations: [],
        mySprintSpentHours: 1,
        issueTotalSpentHours: 1,
        subtreeTotalSpentHours: 1,
        updatedOnUtc: '',
      }),
    };

    const agg = new HierarchyAggregator(stubClient);
    const rootTree = await agg.buildSingleIssueSubtree(
      { id: 1, parent: null, status: { id: 2, name: 'In Progress' } },
      7
    );
    assert.equal(rootTree.children.length, 9);
    const child18 = rootTree.children.find((n) => n.issue.id === 18);
    assert.ok(child18);
    assert.equal(child18.children.length, 1);
    assert.equal(child18.children[0].issue.id, 180, '9th child grandchild #180 must not be dropped');
  });

  await t.test('T-22: prevents colon-delimiter collision in TimesheetLedger idemKey and blocks %2F encoded path traversal in buildUrl', async () => {
    const { ScutechRedmineClient } = await import('../src/adapters/scutech-redmine-client.js');
    const { TimesheetLedger } = await import('../src/domain/timesheet-ledger.js');
    const { normalizePluginConfig } = await import('../src/config.js');

    const cfg = normalizePluginConfig({ baseUrl: 'https://redmine.scutech.com/redmine/', apiKey: 'secret1234' });
    const client = new ScutechRedmineClient(cfg);
    assert.throws(() => client.buildUrl('..%2Fadmin.json'), (err) => err.code === 'SUB_URI_VIOLATION');
    assert.throws(() => client.buildUrl('issues/..%2e%2e/users.json'), (err) => err.code === 'SUB_URI_VIOLATION');

    let postCount = 0;
    const stubClient = {
      config: cfg,
      getCurrentUser: async () => ({ id: 7, login: 'dev', name: 'Dev' }),
      listMyTimeEntries: async () => [],
      createTimeEntry: async (tp) => ({ id: 9000 + ++postCount, ...tp }),
    };
    const ledger = new TimesheetLedger(stubClient);
    const r1 = await ledger.commitTimesheetBatch({
      batchIdempotencyKey: 'a:b',
      entries: [{ clientEntryId: 'c', spentOn: '2026-12-21', issueId: 101, hours: 1.0, activityId: 27 }],
    });
    const r2 = await ledger.commitTimesheetBatch({
      batchIdempotencyKey: 'a',
      entries: [{ clientEntryId: 'b:c', spentOn: '2026-12-21', issueId: 102, hours: 1.0, activityId: 27 }],
    });
    assert.equal(postCount, 2, 'Distinct (batchKey, clientEntryId) tuples containing colons must never collide');
    assert.equal(r1.committed[0].dedupedRetry, false);
    assert.equal(r2.committed[0].dedupedRetry, false);
  });

  await t.test('T-24: real DSH 0.3.x host & Chromium regressions (empty-string env fallback, fetch receiver binding, /redmine-workbench redirect, default timesheet date)', async () => {
    const { normalizePluginConfig } = await import('../src/config.js');
    const { RedmineWorkbenchApiClient } = await import('../web/core/api-client.js');
    const { createRedminePluginRuntime } = await import('../src/index.js');
    const { registerRoutesWithHost } = await import('../src/routes.js');

    // 1. Schemastery `.default('')` must not shadow REDMINE_API_KEY / REDMINE_BASE_URL env fallback
    const prevKey = process.env.REDMINE_API_KEY;
    const prevBase = process.env.REDMINE_BASE_URL;
    try {
      process.env.REDMINE_API_KEY = 'env-fallback-secret-key';
      process.env.REDMINE_BASE_URL = 'https://redmine.example.test/redmine';
      const normalized = normalizePluginConfig({ apiKey: '', baseUrl: '', krokiBaseUrl: '' });
      assert.equal(normalized.apiKey, 'env-fallback-secret-key');
      assert.equal(normalized.baseUrl, 'https://redmine.example.test/redmine/');
      assert.equal(normalized.krokiBaseUrl, undefined);
    } finally {
      if (prevKey === undefined) delete process.env.REDMINE_API_KEY;
      else process.env.REDMINE_API_KEY = prevKey;
      if (prevBase === undefined) delete process.env.REDMINE_BASE_URL;
      else process.env.REDMINE_BASE_URL = prevBase;
    }

    // 2. RedmineWorkbenchApiClient must never trigger Window Illegal invocation on globalThis.fetch
    const origFetch = globalThis.fetch;
    let strictFetchCalled = false;
    globalThis.fetch = function strictBrowserFetch() {
      if (this !== globalThis && this !== undefined) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      strictFetchCalled = true;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      });
    };
    try {
      const defaultClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
      const resDefault = await defaultClient.getBootstrap();
      assert.equal(resDefault.ok, true);
      assert.equal(strictFetchCalled, true);

      strictFetchCalled = false;
      const explicitClient = new RedmineWorkbenchApiClient({
        basePrefix: '/api/redmine',
        fetchImpl: globalThis.fetch,
      });
      const resExplicit = await explicitClient.getBootstrap();
      assert.equal(resExplicit.ok, true);
      assert.equal(strictFetchCalled, true);
    } finally {
      globalThis.fetch = origFetch;
    }

    // 3. `/redmine-workbench` without trailing slash redirects 302 -> `/redmine-workbench/` preserving query,
    //    and `GET /api/redmine/timesheet` without `from`/`to` defaults cleanly to today (200, not 500)
    const mockFetch = async (url) => {
      const p = new URL(String(url)).pathname;
      const jsonResp = (obj) =>
        new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (p.endsWith('/users/current.json')) {
        return jsonResp({ user: { id: 7, login: 'dev', firstname: 'D', lastname: 'E' } });
      }
      if (p.endsWith('/time_entries.json')) {
        return jsonResp({ time_entries: [], total_count: 0, offset: 0, limit: 100 });
      }
      if (p.endsWith('/issues.json')) {
        return jsonResp({ issues: [], total_count: 0, offset: 0, limit: 100 });
      }
      return jsonResp({});
    };

    const rt = createRedminePluginRuntime(
      { baseUrl: 'http://127.0.0.1:9999/redmine/', apiKey: 'k' },
      { fetchImpl: mockFetch, nowFn: () => Date.parse('2026-12-21T10:00:00+08:00') }
    );

    const invoke = async (method, urlPath, headers = {}, remoteAddress = '127.0.0.1', peer = undefined) => {
      let statusCode = 0;
      let respHeaders = {};
      const chunks = [];
      const req = {
        method,
        url: urlPath,
        headers: { host: '127.0.0.1:3000', ...headers },
        socket: { remoteAddress },
        async *[Symbol.asyncIterator]() {},
      };
      const res = {
        writableEnded: false,
        setHeader(k, v) { respHeaders[k.toLowerCase()] = v; },
        writeHead(code, hdrs = {}) {
          statusCode = code;
          for (const [k, v] of Object.entries(hdrs)) respHeaders[k.toLowerCase()] = v;
        },
        end(buf) {
          if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
          this.writableEnded = true;
        },
      };
      const registered = [];
      registerRoutesWithHost({ webServer: { register: (r) => { registered.push(r); return () => {}; } } }, rt.httpHandler);
      const matched = registered.find((r) => urlPath === r.path || urlPath.startsWith(`${r.path}/`) || urlPath.startsWith(`${r.path}?`));
      assert.ok(matched, `No webServer route matched ${urlPath}`);
      await matched.handler(req, res, peer);
      return { statusCode, headers: respHeaders, body: Buffer.concat(chunks).toString('utf8') };
    };

    const redir = await invoke('GET', '/redmine-workbench?sessionId=s1');
    assert.equal(redir.statusCode, 302);
    assert.equal(redir.headers.location, '/redmine-workbench/?sessionId=s1');

    const indexOk = await invoke('GET', '/redmine-workbench/?sessionId=s1');
    assert.equal(indexOk.statusCode, 200);
    assert.match(indexOk.headers['content-type'], /text\/html/);

    const tsDefault = await invoke('GET', '/api/redmine/timesheet');
    assert.equal(tsDefault.statusCode, 200, `Unexpected timesheet status: ${tsDefault.statusCode} ${tsDefault.body}`);
    const tsJson = JSON.parse(tsDefault.body);
    assert.equal(tsJson.days.length, 1);
    assert.equal(tsJson.days[0].spentOn, '2026-12-21');

    // Authenticated DSH webServer peer from non-loopback address passes GET auth, still enforces CSRF on POST
    const peerGet = await invoke('GET', '/api/redmine/timesheet', {}, '10.20.30.40', { id: 'peer-1' });
    assert.equal(peerGet.statusCode, 200);
    const peerPostNoCsrf = await invoke('POST', '/api/redmine/preview', { origin: 'http://127.0.0.1:3000' }, '10.20.30.40', { id: 'peer-1' });
    assert.equal(peerPostNoCsrf.statusCode, 403);

    rt.dispose();
  });

  await t.test('T-25: graceful unconfigured activation, volatile config hot-reload, and native DSH client slot registration', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const vm = await import('node:vm');
    const { fileURLToPath } = await import('node:url');
    const { apply } = await import('../src/index.js');

    const prevKey = process.env.REDMINE_API_KEY;
    const prevBase = process.env.REDMINE_BASE_URL;
    delete process.env.REDMINE_API_KEY;
    delete process.env.REDMINE_BASE_URL;

    let volatileKey = '';
    const volatileConfig = {
      apiKey: { get: () => volatileKey },
      baseUrl: { get: () => 'http://127.0.0.1:19999/redmine/' },
      defaultProjectId: { get: () => 13 },
      defaultProjectKey: { get: () => 'dbackup2' },
      defaultQaAssigneeId: { get: () => 0 },
      allowInsecureTls: { get: () => false },
      krokiBaseUrl: { get: () => '' },
      cacheTtlMs: { get: () => 60000 },
      dailyQuota: { get: () => ({ monToThuHours: 8, fridayHours: 6, weekendHours: 0, quotaOverrides: {} }) },
    };

    const webRoutes = [];
    const registeredTools = new Map();
    const disposers = [];
    const mockHostCtx = {
      sessionProjections: { register: async () => ({ stateOf: () => ({}), dispose: async () => {} }) },
      webServer: { register: (r) => { webRoutes.push(r); return () => {}; } },
      tools: { register: (tDef) => { registeredTools.set(tDef.name, tDef); return () => {}; } },
      on: (evt, cb) => { if (evt === 'dispose') disposers.push(cb); },
    };

    try {
      // 1. Activates cleanly even when apiKey is empty
      await apply(mockHostCtx, volatileConfig);
      assert.equal(webRoutes.length, 2);
      assert.equal(registeredTools.size, 5);

      const apiRoute = webRoutes.find((r) => r.path === '/api/redmine');
      const invokeApi = async (method, urlPath) => {
        let statusCode = 0;
        const chunks = [];
        const req = {
          method,
          url: urlPath,
          headers: { host: '127.0.0.1:3000' },
          socket: { remoteAddress: '127.0.0.1' },
          async *[Symbol.asyncIterator]() {},
        };
        const res = {
          writableEnded: false,
          setHeader() {},
          writeHead(code) { statusCode = code; },
          end(buf) {
            if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
            this.writableEnded = true;
          },
        };
        await apiRoute.handler(req, res, { id: 'peer-1' });
        return { statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      };

      const boot = await invokeApi('GET', '/api/redmine/bootstrap');
      assert.equal(boot.statusCode, 200);
      assert.equal(boot.body.configured, false);
      assert.equal(boot.body.configSource, 'none');

      const issuesUnconfigured = await invokeApi('GET', '/api/redmine/issues');
      assert.equal(issuesUnconfigured.statusCode, 503);
      assert.equal(issuesUnconfigured.body.code, 'REDMINE_NOT_CONFIGURED');

      const toolUnconfigured = await registeredTools.get('redmine_get_issue_context').execute({ issueId: 1 }, {});
      assert.equal(toolUnconfigured.ok, false);
      assert.equal(toolUnconfigured.code, 'NOT_CONFIGURED');

      // 2. Volatile update takes effect without reload (verified by attempting upstream connection instead of NOT_CONFIGURED)
      volatileKey = 'live-updated-key';
      const afterVolatile = await registeredTools.get('redmine_get_issue_context').execute({ issueId: 1 }, {});
      assert.notEqual(afterVolatile.code, 'NOT_CONFIGURED', 'Volatile apiKey update must hot-activate runtime');
    } finally {
      for (const d of disposers) d();
      if (prevKey !== undefined) process.env.REDMINE_API_KEY = prevKey;
      if (prevBase !== undefined) process.env.REDMINE_BASE_URL = prevBase;
    }

    // 3. Verify built client.js loads in window.__ModuleLoader__ and registers all 4 DSH UI slots
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const clientCode = fs.readFileSync(path.join(rootDir, 'client.js'), 'utf8');
    let loadedEntry = null;
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry) {
            loadedEntry = entry;
          },
        },
      },
      globalThis: {},
    };
    vm.runInNewContext(clientCode, sandbox);
    assert.equal(loadedEntry?.id, 'dsh-redmine');

    const fakeReact = { createElement: () => null, useRef: () => ({ current: null }), useEffect: () => {}, useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useCallback: (f) => f, useSyncExternalStore: (_s, g) => g() };
    const plugin = loadedEntry.factory((id) => {
      if (id === 'react') return fakeReact;
      throw new Error(`unexpected require: ${id}`);
    });
    assert.deepEqual([...plugin.inject], ['slots', 'locale', 'layout']);

    const registeredSlots = [];
    let connectedFormNs = null;
    const clientCtx = {
      effect: (fn) => fn(),
      locale: { register: () => () => {}, bind: () => (k) => k },
      layout: { selectPanel: () => {} },
      inject: (deps, cb) => {
        if (deps.includes('configForms')) {
          cb({
            effect: (fn) => fn(),
            configForms: {
              get: (ns) => {
                connectedFormNs = ns;
                return { getSnapshot: () => ({ status: 'ready', value: {}, writable: true }), subscribe: () => () => {} };
              },
            },
          });
        }
      },
      slots: {
        inject: (_name, cb) => cb(),
        register: (opts, comp) => {
          registeredSlots.push({ opts, comp });
          return () => {};
        },
      },
    };
    plugin.apply(clientCtx);
    assert.equal(connectedFormNs, 'dsh-redmine');
    assert.deepEqual(
      registeredSlots.map((s) => `${s.opts.name}:${s.opts.id || s.opts.key}`).sort(),
      ['conversation.view:dsh-redmine', 'main:dsh-redmine', 'settings.section:dsh-redmine', 'sidebar.panellist:dsh-redmine']
    );
  });

  await t.test('T-26: P0 concurrent paginateAll (dedupe, exact truncation, fail-fast), zero-hydration kanban, rel->lite deterministic relations, and epoch-safe in-flight caching', async () => {
    const { ScutechRedmineClient } = await import('../src/adapters/scutech-redmine-client.js');
    const { DomainGuardrailService } = await import('../src/domain/guardrail-service.js');
    const { TextileMacroCodec } = await import('../src/adapters/textile-macro-codec.js');
    const { normalizePluginConfig } = await import('../src/config.js');

    const cfg = normalizePluginConfig({
      baseUrl: 'http://127.0.0.1:19998/redmine/',
      apiKey: 'secret_p0_key',
      cacheTtlMs: 60_000,
    });

    // 1. Concurrent paginateAll: offset-shift dedupe + exact truncation when last page shrinks by 1 (total_count=200, maxPages=2, page 1 has 99 items -> truncated MUST be false!)
    const seenOffsets = [];
    const pagingClient = new ScutechRedmineClient(cfg, {
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const offset = Number(u.searchParams.get('offset') || 0);
        seenOffsets.push(offset);
        if (offset === 0) {
          const page0 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1 }));
          return new Response(JSON.stringify({ issues: page0, total_count: 200, offset: 0, limit: 100 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        // Page 1 returns 99 items (1 deleted mid-fetch) AND includes duplicate id=100 from offset shift
        const page1 = [{ id: 100 }, ...Array.from({ length: 98 }, (_, i) => ({ id: 101 + i }))];
        return new Response(JSON.stringify({ issues: page1, total_count: 199, offset: 100, limit: 100 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const shrinkRes = await pagingClient.paginateAll('issues.json?project_id=13', 'issues', { pageSize: 100, maxPages: 2 });
    assert.deepEqual(seenOffsets, [0, 100]);
    assert.equal(shrinkRes.truncated, false, 'Short last page must NOT falsely report truncated=true');
    assert.equal(shrinkRes.items.length, 198, 'Duplicate id=100 across pages must be deduplicated');
    assert.equal(new Set(shrinkRes.items.map((x) => x.id)).size, 198);

    // 2. Concurrent paginateAll fail-fast: error on page 1 stops remaining queued pages from launching
    let launchedOffsets = [];
    const failFastClient = new ScutechRedmineClient(cfg, {
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const offset = Number(u.searchParams.get('offset') || 0);
        launchedOffsets.push(offset);
        if (offset === 0) {
          return new Response(
            JSON.stringify({ issues: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })), total_count: 1000, offset: 0, limit: 100 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (offset === 100) {
          return new Response(JSON.stringify({ errors: ['boom'] }), { status: 500 });
        }
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({ issues: Array.from({ length: 100 }, (_, i) => ({ id: offset + i + 1 })), total_count: 1000, offset, limit: 100 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    });
    await assert.rejects(() => failFastClient.paginateAll('issues.json', 'issues', { pageSize: 100, maxPages: 10, concurrency: 2 }));
    assert.ok(launchedOffsets.length < 10, `Fail-fast worker pool should stop launching remaining pages (launched ${launchedOffsets.length})`);

    // 3. Kanban mode: includeClosed=0 pushes status_id=open & sort=updated_on:desc, omits include=relations,
    //    issues ZERO fetchIssuesByIds calls, and deterministically returns relations: [] even after warm :rel cache!
    const upstreamUrls = [];
    let timeEntriesFailOnce = true;
    let timeEntriesCalls = 0;
    const guardClient = new ScutechRedmineClient(cfg, {
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        upstreamUrls.push(u.pathname + u.search);
        if (u.pathname.endsWith('/users/current.json')) {
          return new Response(JSON.stringify({ user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } }), { status: 200 });
        }
        if (u.pathname.endsWith('/time_entries.json')) {
          timeEntriesCalls += 1;
          if (timeEntriesFailOnce) {
            timeEntriesFailOnce = false;
            return new Response('err', { status: 500 });
          }
          return new Response(
            JSON.stringify({
              time_entries: [{ id: 1, user: { id: 7 }, issue: { id: 501 }, hours: 2.5, activity: { id: 27 }, spent_on: '2026-12-21' }],
              total_count: 1,
            }),
            { status: 200 }
          );
        }
        if (u.pathname.endsWith('/issues.json')) {
          const issueIdParam = u.searchParams.get('issue_id');
          if (issueIdParam) {
            return new Response(
              JSON.stringify({
                issues: [{ id: 999, project: { id: 13 }, tracker: { id: 6, name: 'Task' }, status: { id: 2, name: 'In Progress' }, subject: 'Ext Target' }],
                total_count: 1,
              }),
              { status: 200 }
            );
          }
          const withRel = (u.searchParams.get('include') || '').includes('relations');
          return new Response(
            JSON.stringify({
              issues: [
                {
                  id: 501,
                  project: { id: 13 },
                  tracker: { id: 6, name: 'Task' },
                  status: { id: 2, name: 'In Progress' },
                  subject: 'Active Task',
                  parent: { id: 999 },
                  ...(withRel ? { relations: [{ id: 10, issue_id: 999, issue_to_id: 501, relation_type: 'blocks' }] } : {}),
                },
              ],
              total_count: 1,
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      },
    });
    const guardrails = new DomainGuardrailService({
      client: guardClient,
      codec: new TextileMacroCodec({}),
    });

    // First kanban call with includeClosed=false: time_entries fails once -> MUST NOT be cached
    const kanbanRes1 = await guardrails.listIssues({ versionId: 'all', scope: 'collab', includeHierarchy: false, includeClosed: false });
    assert.equal(kanbanRes1.issues.length, 1);
    assert.deepEqual(kanbanRes1.issues[0].relations, []);
    const firstIssueUrl = upstreamUrls.find((s) => s.includes('/issues.json'));
    assert.ok(firstIssueUrl.includes('status_id=open'), `Expected status_id=open in ${firstIssueUrl}`);
    assert.ok(firstIssueUrl.includes('sort=updated_on%3Adesc'), `Expected sort=updated_on:desc in ${firstIssueUrl}`);
    assert.equal(firstIssueUrl.includes('include=relations'), false, 'Kanban must omit include=relations');
    assert.equal(upstreamUrls.some((s) => s.includes('issue_id=')), false, 'Kanban must issue ZERO fetchIssuesByIds calls');

    // Second call: hierarchy warms :rel pool AND retries time_entries (proving failed hours map was not cached!)
    const hierRes = await guardrails.listIssues({ versionId: 'all', scope: 'collab', includeHierarchy: true, includeClosed: false });
    assert.equal(timeEntriesCalls, 2, 'Failed _getRecentMyHoursMap must not cache empty map');
    assert.equal(hierRes.issues[0].mySprintSpentHours, 2.5);
    assert.equal(hierRes.issues[0].relations.length, 1);
    assert.equal(hierRes.issues[0].relations[0].isAccessible, true);

    // Clear lite cache only indirectly: now call kanban again -> reuses :rel cache (0 new pool fetches!) AND deterministically emits relations: []
    guardClient._sprintPoolCache.delete('13:all:collab:open:lite');
    const urlCountBeforeReuse = upstreamUrls.length;
    const kanbanReuse = await guardrails.listIssues({ versionId: 'all', scope: 'collab', includeHierarchy: false, includeClosed: false });
    assert.equal(upstreamUrls.length, urlCountBeforeReuse, 'Kanban should reuse warm :rel pool with 0 upstream requests');
    assert.deepEqual(kanbanReuse.issues[0].relations, [], 'Kanban must deterministically emit relations: [] even when reusing :rel pool');

    // 4. In-flight coalescing + post-write _cacheEpoch protection + fetchIssuesByIds TTL cache
    let poolCalls = 0;
    let releaseFirstFetch;
    const epochClient = new ScutechRedmineClient(cfg, {
      fetchImpl: async (url, init) => {
        const u = new URL(String(url));
        if (init?.method === 'PUT') {
          return new Response(null, { status: 204 });
        }
        if (u.searchParams.get('issue_id')) {
          poolCalls += 1;
          return new Response(JSON.stringify({ issues: [{ id: 801, subject: 'CachedById' }], total_count: 1 }), { status: 200 });
        }
        poolCalls += 1;
        const callNum = poolCalls;
        if (callNum === 1) {
          await new Promise((r) => {
            releaseFirstFetch = r;
          });
        }
        return new Response(JSON.stringify({ issues: [{ id: callNum, subject: `V${callNum}` }], total_count: 1 }), { status: 200 });
      },
    });
    // Start 2 concurrent identical pool reads -> coalesced to 1 upstream call
    const pA = epochClient.fetchSprintIssuePool({ versionId: 'all', scope: 'sole', includeClosed: false });
    const pB = epochClient.fetchSprintIssuePool({ versionId: 'all', scope: 'sole', includeClosed: false });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(poolCalls, 1, 'Concurrent identical pool requests must coalesce into 1 upstream call');

    // Mutate mid-flight -> bumps _cacheEpoch and clears _inFlightPools
    await epochClient.putIssue(1, { status_id: 2 });
    // Now start a post-write read BEFORE releasing pre-write read!
    const pPostWrite = epochClient.fetchSprintIssuePool({ versionId: 'all', scope: 'sole', includeClosed: false });
    releaseFirstFetch();
    const [resA, resB, resPost] = await Promise.all([pA, pB, pPostWrite]);
    assert.equal(resA.rawIssues[0].id, 1);
    assert.equal(resB.rawIssues[0].id, 1);
    assert.equal(resPost.rawIssues[0].id, 2, 'Post-write fetch must NOT be overwritten by stale pre-write read');
    // Subsequent cached read must see post-write V2, not pre-write V1
    const resCached = await epochClient.fetchSprintIssuePool({ versionId: 'all', scope: 'sole', includeClosed: false });
    assert.equal(resCached.rawIssues[0].id, 2);

    // fetchIssuesByIds TTL cache hit + invalidation
    const callsBeforeById = poolCalls;
    const byId1 = await epochClient.fetchIssuesByIds([801]);
    const byId2 = await epochClient.fetchIssuesByIds([801]);
    assert.equal(byId1.length, 1);
    assert.equal(byId2.length, 1);
    assert.equal(poolCalls - callsBeforeById, 1, 'Second fetchIssuesByIds for same ID must hit TTL cache');
    epochClient.invalidateCaches();
    await epochClient.fetchIssuesByIds([801]);
    assert.equal(poolCalls - callsBeforeById, 2, 'invalidateCaches must clear fetchIssuesByIds cache');
  });

  await t.test('T-27: P1+P2 single dispose() cleanup, AbortController stale-response drop, banner preservation, local vs Enter search, and progressive render caps', async () => {
    const { RedmineWorkbenchView } = await import('../web/views/workbench.js');

    // Build an event-capable minimal mount stub to assert listener registration/removal cleanly
    const mountListeners = new Map();
    const fakeMount = {
      ownerDocument: {
        activeElement: null,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type, fn) => {
        if (!mountListeners.has(type)) mountListeners.set(type, new Set());
        mountListeners.get(type).add(fn);
      },
      removeEventListener: (type, fn) => {
        mountListeners.get(type)?.delete(fn);
      },
    };

    const listCalls = [];
    const signals = [];
    let pendingResolvers = [];

    const mockApi = {
      getBootstrap: async () => ({
        configured: true,
        openVersions: [{ id: 101, name: 'Sprint 1', status: 'open' }],
        archivedVersionsCount: 5,
        trackers: [
          { id: 6, name: 'Task' },
          { id: 1, name: 'Bug' },
        ],
        activities: [],
        containerIssues: [],
        activeDaySummary: { spentOn: '2026-12-21', loggedHours: 2, quotaHours: 8, gapHours: 6, entries: [] },
      }),
      listIssues: (opts) => {
        listCalls.push(opts);
        if (opts.signal) signals.push(opts.signal);
        return new Promise((resolve, reject) => {
          pendingResolvers.push({ opts, resolve, reject });
        });
      },
    };

    const wb = new RedmineWorkbenchView({ mountEl: fakeMount, apiClient: mockApi });
    wb._ensureDelegatedListeners();
    assert.equal(mountListeners.get('click')?.size, 1);
    assert.equal(mountListeners.get('input')?.size, 1);
    assert.equal(mountListeners.get('change')?.size, 1);
    assert.equal(mountListeners.get('keydown')?.size, 1);

    // 1. Preserve bannerMessage across reloadIssues() success & failure (loadErrorMessage isolated)
    wb.state.bannerMessage = '单据更新成功横幅';
    const r1 = wb.reloadIssues();
    assert.equal(wb.state.isLoadingIssues, true);
    assert.equal(listCalls[0].includeClosed, false, 'Default versionId=all must request includeClosed=false');

    // Trigger rapid second switch -> MUST abort first request and ignore first response if it resolves late
    wb.state.scope = 'collab';
    const r2 = wb.reloadIssues();
    assert.equal(signals[0].aborted, true, 'Rapid second switch must abort previous in-flight AbortController');
    assert.equal(signals[1].aborted, false);

    // Resolve stale r1 first, then fresh r2
    pendingResolvers[0].resolve({
      issues: [{ id: 1, subject: 'Stale', tracker: { id: 6, name: 'Task' }, status: { id: 1, columnKey: 'todo', displayLabelZh: '新建' }, assignees: [], customFields: { cf_56: '' } }],
      trackerCounts: { 0: 1, 6: 1 },
      sprintProgress: { doneCount: 0, totalCount: 1 },
    });
    await r1;
    assert.equal(wb.state.issues.length, 0, 'Stale response must be dropped');
    assert.equal(wb.state.isLoadingIssues, true, 'Stale completion must not clear active loading flag');

    // Resolve fresh r2 with 120 todo items (plus 1 matching search item)
    const freshIssues = Array.from({ length: 120 }, (_, i) => ({
      id: 2000 + i,
      subject: i === 5 ? '目标关键字修复' : `普通任务 ${i}`,
      tracker: { id: i % 2 === 0 ? 6 : 1, name: i % 2 === 0 ? 'Task' : 'Bug' },
      status: { id: 1, name: 'New', displayLabelZh: '新建', columnKey: 'todo', isClosed: false, isOnHold: false },
      assignees: [{ id: 7, name: '张工' }],
      customFields: { cf_56: i === 5 ? 'fix/fast-switch' : 'feat/base' },
      mySprintSpentHours: 1,
      issueTotalSpentHours: 2,
    }));
    pendingResolvers[1].resolve({
      issues: freshIssues,
      trackerCounts: { 0: 120, 6: 60, 1: 60 },
      sprintProgress: { doneCount: 0, totalCount: 120 },
    });
    await r2;
    assert.equal(wb.state.isLoadingIssues, false);
    assert.equal(wb.state.issues.length, 120);
    assert.equal(wb.state.bannerMessage, '单据更新成功横幅', 'reloadIssues must NOT wipe action bannerMessage');

    // 2. Progressive rendering: 120 cards in todo column -> renders 50 cards + load-more (剩余 70 条) while header badge stays 120
    const kanbanHtml = wb._renderKanban(wb.getFilteredIssues());
    assert.equal((kanbanHtml.match(/class="rm-card"/g) || []).length, 50);
    assert.ok(kanbanHtml.includes('>120<'), 'Column header badge must show full count 120');
    assert.ok(kanbanHtml.includes('加载更多（剩余 70 条）'));

    // List view progressive rendering: 120 rows -> renders 100 rows + load-more (剩余 20 条)
    const listHtml = wb._renderListTable(wb.getFilteredIssues());
    assert.equal((listHtml.match(/data-issue-card="/g) || []).length, 100);
    assert.ok(listHtml.includes('加载更多（剩余 20 条）'));

    // 3. Local search & single-source metrics derivation (Reviewer R2 Note #1)
    wb.state.searchQuery = 'fast-switch';
    const localMetrics = wb._deriveDisplayMetrics();
    assert.equal(localMetrics.visibleIssues.length, 1);
    assert.equal(localMetrics.visibleIssues[0].id, 2005);
    assert.equal(localMetrics.trackerCounts[0], 1);
    assert.equal(localMetrics.sprintProgress.totalCount, 1);

    // Server description-match preservation: when serverSearchQuery === searchQuery.trim(), skip local re-filter
    wb.state.issues = [
      {
        id: 3001,
        subject: '不显含关键词的标题',
        tracker: { id: 6, name: 'Task' },
        status: { id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false },
        assignees: [],
        customFields: { cf_56: '' },
      },
    ];
    wb.state.searchQuery = 'only-in-description';
    wb.state.serverSearchQuery = 'only-in-description';
    const serverDescMetrics = wb._deriveDisplayMetrics();
    assert.equal(serverDescMetrics.visibleIssues.length, 1, 'Server description-matched issue must not be filtered out locally');

    // 4. Error on reloadIssues sets loadErrorMessage without wiping bannerMessage
    const r3 = wb.reloadIssues();
    pendingResolvers[2].reject(new Error('网络波动'));
    await r3;
    assert.equal(wb.state.loadErrorMessage, '网络波动');
    assert.equal(wb.state.bannerMessage, '单据更新成功横幅');

    // 5. Single consolidated dispose() aborts active request and removes all delegated listeners
    const r4 = wb.reloadIssues();
    const activeSignal = signals[signals.length - 1];
    assert.equal(activeSignal.aborted, false);
    wb.dispose();
    assert.equal(activeSignal.aborted, true, 'dispose() must abort in-flight request');
    assert.equal(mountListeners.get('click')?.size, 0, 'dispose() must remove delegated click listener');
    assert.equal(mountListeners.get('input')?.size, 0, 'dispose() must remove delegated input listener');
    assert.equal(mountListeners.get('change')?.size, 0, 'dispose() must remove delegated change listener');
    assert.equal(mountListeners.get('keydown')?.size, 0, 'dispose() must remove delegated keydown listener');
    pendingResolvers[3].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    await r4;
  });
});
