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

test('Adversarial Goldfish audit regression suite (T-17 through T-35)', async (t) => {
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
    const { RedmineClient } = await import('../src/adapters/redmine-client.js');
    const { TimesheetLedger } = await import('../src/domain/timesheet-ledger.js');
    const { normalizePluginConfig } = await import('../src/config.js');

    const cfg = normalizePluginConfig({ baseUrl: 'https://redmine.example.com/redmine/', apiKey: 'secret1234' });
    const client = new RedmineClient(cfg);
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
    const peerPostNoCsrf = await invoke('POST', '/api/redmine/preview', {}, '10.20.30.40', { id: 'peer-1' });
    assert.equal(peerPostNoCsrf.statusCode, 403, 'POST without same-origin proof or client marker must stay rejected');
    const peerPostWithClientMarker = await invoke(
      'POST',
      '/api/redmine/preview',
      { 'x-dsh-redmine-client': '1' },
      '10.20.30.40',
      { id: 'peer-1' }
    );
    assert.equal(
      peerPostWithClientMarker.statusCode,
      200,
      'Authenticated peer with explicit X-DSH-Redmine-Client: 1 must pass even without Origin/Sec-Fetch-Site'
    );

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
      defaultProjectKey: { get: () => 'demo-proj' },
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
    const registeredRightTabs = [];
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
        if (deps.includes('sidebarRightTabs')) {
          cb({
            effect: (fn) => fn(),
            sidebarRight: { openTab: () => {}, openResource: () => {} },
            sidebarRightTabs: {
              register: (def) => {
                registeredRightTabs.push(def);
                return () => {};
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
    assert.equal(registeredRightTabs.length, 1);
    assert.equal(registeredRightTabs[0].id, 'dsh-redmine/issue-drawer');
    assert.equal(registeredRightTabs[0].kind, 'dsh-redmine-issue');
    assert.equal(Array.isArray(registeredRightTabs[0].guide), true);
    assert.deepEqual(
      registeredSlots.map((s) => `${s.opts.name}:${s.opts.id || s.opts.key}`).sort(),
      [
        'conversation.session.header.utilities:dsh-redmine-drawer-trigger',
        'conversation.view:dsh-redmine',
        'forge.change-request.card.actions:dsh-redmine-open-issue',
        'main:dsh-redmine',
        'settings.section:dsh-redmine',
        'sidebar.panellist.trailing:dsh-redmine',
        'sidebar.panellist:dsh-redmine',
        'sidebar.right.pane.tab.title:dsh-redmine/issue-drawer',
        'sidebar.right.pane.tab:dsh-redmine/issue-drawer',
      ]
    );
  });

  await t.test('T-26: P0 concurrent paginateAll (dedupe, exact truncation, fail-fast), zero-hydration kanban, rel->lite deterministic relations, and epoch-safe in-flight caching', async () => {
    const { RedmineClient } = await import('../src/adapters/redmine-client.js');
    const { DomainGuardrailService } = await import('../src/domain/guardrail-service.js');
    const { TextileMacroCodec } = await import('../src/adapters/textile-macro-codec.js');
    const { normalizePluginConfig } = await import('../src/config.js');

    const cfg = normalizePluginConfig({
      baseUrl: 'http://127.0.0.1:19998/redmine/',
      apiKey: 'secret_p0_key',
      defaultProjectId: 13,
      defaultProjectKey: 'demo-proj',
      cacheTtlMs: 60_000,
    });

    // 1. Concurrent paginateAll: offset-shift dedupe + exact truncation when last page shrinks by 1 (total_count=200, maxPages=2, page 1 has 99 items -> truncated MUST be false!)
    const seenOffsets = [];
    const pagingClient = new RedmineClient(cfg, {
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
    const failFastClient = new RedmineClient(cfg, {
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
    const guardClient = new RedmineClient(cfg, {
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
    const epochClient = new RedmineClient(cfg, {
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

  await t.test('T-28: 8-status semantics without fake IDs, dynamic issue_statuses discovery & isClosed propagation, and strict statusIds/statusColumn filtering', async () => {
    const { getStatusMetadataById, resolveStatusAlias } = await import('../src/constants.js');
    const { createRedminePluginRuntime } = await import('../src/index.js');

    // 1. Extended statuses map to 'review' by name while resolveStatusAlias never returns fake numeric IDs
    assert.equal(resolveStatusAlias('Testable'), null);
    assert.equal(resolveStatusAlias('Mergable'), null);
    assert.equal(resolveStatusAlias('Verified'), null);
    for (const [id, name, expectedZh] of [
      [11, 'Testable', '待测试'],
      [12, 'Verified', '已验证'],
      [13, 'Mergable', '待合入'],
      [14, 'Mergeable', '待合入'],
    ]) {
      const meta = getStatusMetadataById(id, name);
      assert.equal(meta.id, id);
      assert.equal(meta.columnKey, 'review');
      assert.equal(meta.displayLabelZh, expectedZh);
      assert.equal(meta.isClosed, false);
    }

    // 2. Dynamic issue_statuses.json discovery, invalid/dup filtering, custom is_closed propagation into mapRawIssueToSummary & doneCount
    let failStatuses = false;
    const mockIssues = [
      { id: 1, project: { id: 13 }, tracker: { id: 6, name: 'Task' }, status: { id: 1, name: 'New' }, subject: 'S1' },
      { id: 2, project: { id: 13 }, tracker: { id: 6, name: 'Task' }, status: { id: 11, name: 'Testable' }, subject: 'S2' },
      { id: 3, project: { id: 13 }, tracker: { id: 6, name: 'Task' }, status: { id: 13, name: 'Mergable' }, subject: 'S3' },
      { id: 4, project: { id: 13 }, tracker: { id: 6, name: 'Task' }, status: { id: 19, name: 'Rejected' }, subject: 'S4' }, // no is_closed on issue payload!
    ];
    let wokeSessionWorkspace = null;
    const rt = createRedminePluginRuntime(
      { baseUrl: 'http://127.0.0.1:19997/redmine/', apiKey: 'secret_t28_key', defaultProjectId: 13, defaultProjectKey: 'demo-proj' },
      {
        resolveSession: (sid) => (sid === 'wake-dsh-uuid' && wokeSessionWorkspace ? { workspaceRoot: wokeSessionWorkspace } : null),
        fetchImpl: async (url, init = {}) => {
          const u = new URL(String(url));
          const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
          if (init.method === 'PUT' && /\/issues\/\d+\.json$/.test(u.pathname)) {
            return new Response(null, { status: 204 });
          }
          if (u.pathname.endsWith('/users/current.json')) {
            return json({ user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } });
          }
          if (u.pathname.endsWith('/projects/13/versions.json')) {
            return json({ versions: [{ id: 101, name: 'Sprint 1', status: 'open' }], total_count: 1 });
          }
          if (u.pathname.endsWith('/projects/demo-proj.json')) {
            return json({ project: { id: 13, trackers: [{ id: 6, name: 'Task' }] } });
          }
          if (u.pathname.endsWith('/issue_statuses.json')) {
            if (failStatuses) return new Response('Forbidden', { status: 403 });
            return json({
              issue_statuses: [
                { id: 1, name: 'New', is_closed: false },
                { id: 1, name: 'DupNew', is_closed: false },
                { id: -5, name: 'BadId', is_closed: false },
                { id: 11, name: 'Testable', is_closed: false },
                { id: 13, name: 'Mergable', is_closed: false },
                { id: 19, name: 'Rejected', is_closed: true },
              ],
            });
          }
          if (u.pathname.endsWith('/time_entries.json')) {
            return json({ time_entries: [], total_count: 0 });
          }
          if (u.pathname.endsWith('/issues.json')) {
            return json({ issues: mockIssues, total_count: mockIssues.length, offset: 0, limit: 100 });
          }
          const detailMatch = /\/issues\/(\d+)\.json$/.exec(u.pathname);
          if (detailMatch) {
            const found = mockIssues.find((x) => x.id === Number(detailMatch[1]));
            return json({ issue: found });
          }
          return json({});
        },
      }
    );

    const boot = await rt.guardrails.getBootstrap();
    assert.equal(boot.statuses.length, 4, 'Invalid & duplicate status IDs must be filtered');
    assert.equal('aliases' in boot.statuses[0], false, 'Public status DTO must not expose internal aliases');
    const rejStatus = boot.statuses.find((s) => s.id === 19);
    assert.equal(rejStatus.isClosed, true);
    assert.equal(rejStatus.columnKey, 'done');

    // mapRawIssueToSummary inherits cached isClosed=true for #4 (Rejected) -> done column, doneCount, AND hierarchy subtreeProgress.done
    const fullList = await rt.guardrails.listIssues({ versionId: 'all', scope: 'all', includeClosed: true, includeHierarchy: true });
    const iss4 = fullList.issues.find((x) => x.id === 4);
    assert.equal(iss4.status.isClosed, true);
    assert.equal(iss4.status.columnKey, 'done');
    assert.equal(fullList.sprintProgress.doneCount, 1);
    const root4 = fullList.hierarchyRoots.find((n) => n.issue.id === 4);
    assert.equal(root4.subtreeProgress.done, 1, 'Hierarchy subtreeProgress.done must respect dynamic isClosed=true');

    // Finding 2 regression: putIssue() must NOT wipe _cachedStatuses, so Rejected stays isClosed=true / columnKey='done' after writes
    await rt.client.putIssue(1, { notes: 'comment triggers invalidateCaches' });
    const listAfterWrite = await rt.guardrails.listIssues({ versionId: 'all', scope: 'all', includeClosed: true });
    const iss4AfterWrite = listAfterWrite.issues.find((x) => x.id === 4);
    assert.equal(iss4AfterWrite.status.isClosed, true, 'putIssue must not wipe dynamic status metadata');
    assert.equal(iss4AfterWrite.status.columnKey, 'done');
    assert.equal(listAfterWrite.sprintProgress.doneCount, 1);

    // Finding 5 regression: server _matchesQuery must match English & Chinese status names (Mergable / 待测试)
    const searchMergable = await rt.guardrails.listIssues({ versionId: 'all', scope: 'all', q: 'mergable' });
    assert.deepEqual(searchMergable.issues.map((x) => x.id), [3]);
    const searchTestableZh = await rt.guardrails.listIssues({ versionId: 'all', scope: 'all', q: '待测试' });
    assert.deepEqual(searchTestableZh.issues.map((x) => x.id), [2]);

    // statusColumn=review matches Testable & Mergable even after issue_statuses.json degrades to 403
    failStatuses = true;
    rt.client.invalidateCaches({ includeMetadata: true });
    const fallbackBoot = await rt.guardrails.getBootstrap();
    assert.equal(fallbackBoot.statuses.length, 6, '403 issue_statuses.json must fall back cleanly to 6-item catalog');
    const reviewOnly = await rt.guardrails.listIssues({ versionId: 'all', scope: 'all', statusColumn: 'review' });
    assert.deepEqual(reviewOnly.issues.map((x) => x.id).sort((a, b) => a - b), [2, 3]);

    // Strict 400 validation via HTTP handler for malformed statusIds / statusColumn
    const invokeGet = async (urlPath) => {
      let statusCode = 0;
      const chunks = [];
      await rt.httpHandler(
        { method: 'GET', url: urlPath, headers: { host: '127.0.0.1:3000' }, socket: { remoteAddress: '127.0.0.1' } },
        {
          writableEnded: false,
          setHeader() {},
          writeHead(code) { statusCode = code; },
          end(buf) {
            if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
            this.writableEnded = true;
          },
        }
      );
      return { statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    };
    const badIds = await invokeGet('/api/redmine/issues?statusIds=2,abc');
    assert.equal(badIds.statusCode, 400);
    assert.equal(badIds.body.code, 'INVALID_PARAMS');
    const badCol = await invokeGet('/api/redmine/issues?statusColumn=bogus');
    assert.equal(badCol.statusCode, 400);
    assert.equal(badCol.body.code, 'INVALID_PARAMS');
    const okIds = await invokeGet('/api/redmine/issues?statusIds=11,13');
    assert.equal(okIds.statusCode, 200);
    assert.deepEqual(okIds.body.issues.map((x) => x.id).sort((a, b) => a - b), [2, 3]);

    // Unregistered DSH sessionId on issue detail & session binding GET must NOT fail with 404 SESSION_NOT_FOUND!
    const detailWithIdleSession = await invokeGet('/api/redmine/issues/2?includeSubtree=0&sessionId=idle-dsh-uuid-999');
    assert.equal(detailWithIdleSession.statusCode, 200, 'Idle/unregistered DSH sessionId must not block issue detail with 404');
    assert.equal(detailWithIdleSession.body.issue.id, 2);
    assert.equal(detailWithIdleSession.body.issue.triageNote.storageMode, 'memory_fallback');

    const bindingWithIdleSession = await invokeGet('/api/redmine/sessions/wake-dsh-uuid/binding');
    assert.equal(bindingWithIdleSession.statusCode, 200, 'Companion bar GET binding must initialize cleanly for idle DSH session');
    assert.equal(bindingWithIdleSession.body.projection.boundIssue, null);
    assert.equal(bindingWithIdleSession.body.projection.hasWorkspace, false);

    // Finding 3 regression: once idle session wakes up with a real workspaceRoot, resolveSessionRecord must upgrade it
    wokeSessionWorkspace = '/tmp/dsh-woke-workspace';
    assert.equal(
      rt.projections.getWorkspaceRootForSession('wake-dsh-uuid'),
      '/tmp/dsh-woke-workspace',
      'Idle session cached with workspaceRoot:null must upgrade once host session wakes up'
    );
    const bindingAfterWake = await invokeGet('/api/redmine/sessions/wake-dsh-uuid/binding');
    assert.equal(bindingAfterWake.body.projection.hasWorkspace, true);
    rt.dispose();
  });

  await t.test('T-29: OverlayStack internal scroll guard, detail drawer loading/abort/error/retry focus preservation, and multi-select status filter state machine', async () => {
    const { RedmineWorkbenchView } = await import('../web/views/workbench.js');

    // 1. OverlayStackController ignores scroll originating inside listbox container, dismisses on outside scroll
    const winListeners = new Map();
    const fakeDoc = { activeElement: null, addEventListener: () => {}, removeEventListener: () => {} };
    const fakeWin = {
      addEventListener: (tName, fn) => winListeners.set(tName, fn),
      removeEventListener: (tName) => winListeners.delete(tName),
    };
    const innerChild = { id: 'inner-opt' };
    const anchorTrigger = { id: 'status-trigger-btn' };
    const siblingScroller = {
      id: 'main-stage-scroller',
      contains: (el) => el === siblingScroller, // does NOT contain anchorTrigger
    };
    const ancestorScroller = {
      id: 'ancestor-scroller',
      contains: (el) => el === ancestorScroller || el === anchorTrigger,
    };
    const menuContainer = {
      contains: (el) => {
        if (el === fakeWin) {
          throw new TypeError("Failed to execute 'contains' on 'Node': parameter 1 is not of type 'Node'.");
        }
        return el === menuContainer || el === innerChild;
      },
    };
    const stack = new OverlayStackController(fakeDoc, fakeWin);
    let closedCount = 0;
    stack.push({
      id: 'menu-status',
      containerEl: menuContainer,
      triggerEl: anchorTrigger,
      dismissOnViewportChange: true,
      onClose: () => { closedCount += 1; },
    });
    winListeners.get('scroll')({ type: 'scroll', target: menuContainer });
    winListeners.get('scroll')({ type: 'scroll', target: innerChild });
    winListeners.get('scroll')({ type: 'scroll', target: siblingScroller });
    assert.equal(closedCount, 0, 'Scrolling inside listbox or unrelated sibling scroller must NOT dismiss overlay');
    // Finding 1 regression: window.resize with target=window must NOT call Node.contains(window) and MUST dismiss overlay cleanly
    winListeners.get('resize')({ type: 'resize', target: fakeWin });
    assert.equal(closedCount, 1, 'window.resize must dismiss overlay without throwing TypeError');

    stack.push({
      id: 'menu-status',
      containerEl: menuContainer,
      triggerEl: anchorTrigger,
      dismissOnViewportChange: true,
      onClose: () => { closedCount += 1; },
    });
    winListeners.get('scroll')({ type: 'scroll', target: ancestorScroller });
    assert.equal(closedCount, 2, 'Scrolling an ancestor of triggerEl must dismiss overlay');
    stack.dispose();

    // 2. Detail drawer: includeSubtree=false, immediate loading state, abort previous, error/retry preserving original trigger
    const detailCalls = [];
    const listCalls = [];
    let detailResolvers = [];
    let listAutoResolve = true;
    const stubIssuesActive = [
      { id: 101, subject: 'Alpha', tracker: { id: 6, name: 'Task' }, status: { id: 2, name: 'In progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false }, assignees: [], customFields: { cf_56: '' }, mySprintSpentHours: 1, issueTotalSpentHours: 1 },
      { id: 102, subject: 'Beta', tracker: { id: 6, name: 'Task' }, status: { id: 13, name: 'Mergable', displayLabelZh: '待合入', columnKey: 'review', isClosed: false, isOnHold: false }, assignees: [], customFields: { cf_56: '' }, mySprintSpentHours: 1, issueTotalSpentHours: 1 },
    ];
    const stubIssuesAll = [
      ...stubIssuesActive,
      { id: 103, subject: 'Gamma', tracker: { id: 6, name: 'Task' }, status: { id: 5, name: 'Closed', displayLabelZh: '已关闭', columnKey: 'done', isClosed: true, isOnHold: false }, assignees: [], customFields: { cf_56: '' }, mySprintSpentHours: 1, issueTotalSpentHours: 1 },
    ];
    const mockApi = {
      getBootstrap: async () => ({
        configured: true,
        openVersions: [{ id: 101, name: 'Sprint 1', status: 'open' }],
        archivedVersionsCount: 0,
        trackers: [{ id: 6, name: 'Task' }],
        statuses: [
          { id: 2, name: 'In progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false },
          { id: 13, name: 'Mergable', displayLabelZh: '待合入', columnKey: 'review', isClosed: false, isOnHold: false },
          { id: 5, name: 'Closed', displayLabelZh: '已关闭', columnKey: 'done', isClosed: true, isOnHold: false },
        ],
        activities: [],
        containerIssues: [],
        activeDaySummary: { spentOn: '2026-12-22', loggedHours: 0, quotaHours: 8, gapHours: 8, entries: [] },
      }),
      listIssues: async (opts) => {
        listCalls.push(opts);
        let items = opts.includeClosed ? stubIssuesAll : stubIssuesActive;
        if (opts.statusColumn) items = items.filter((x) => x.status.columnKey === opts.statusColumn);
        if (opts.statusIds?.length) items = items.filter((x) => opts.statusIds.includes(x.status.id));
        return {
          issues: items,
          trackerCounts: { 0: items.length, 6: items.length },
          sprintProgress: { doneCount: items.filter((x) => x.status.isClosed).length, totalCount: items.length },
          hierarchyRoots: [],
        };
      },
      getIssueDetail: (id, opts) => {
        detailCalls.push({ id, opts });
        if (!listAutoResolve) {
          return new Promise((resolve, reject) => {
            detailResolvers.push({ id, resolve, reject });
          });
        }
        return Promise.resolve({ issue: { ...stubIssuesActive[0], id, allowedStatuses: [], journals: [], attachments: [], relations: [], triageNote: { storageMode: 'memory_fallback', contentMd: '' } } });
      },
    };

    const docListeners = new Map();
    const fakeMount = {
      ownerDocument: {
        activeElement: null,
        addEventListener: (tName, fn) => {
          if (!docListeners.has(tName)) docListeners.set(tName, new Set());
          docListeners.get(tName).add(fn);
        },
        removeEventListener: (tName, fn) => docListeners.get(tName)?.delete(fn),
      },
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const wb = new RedmineWorkbenchView({ mountEl: fakeMount, apiClient: mockApi });
    await wb.init();
    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0].includeClosed, false);

    // Detail loading, abort, error, and retry preserving original trigger
    listAutoResolve = false;
    const origTrigger = { name: 'card-101-btn', focus: () => {} };
    const d1 = wb.openIssueDetail(101, origTrigger);
    assert.equal(wb.state.detailLoading, true);
    assert.equal(wb.state.detailIssueId, 101);
    assert.equal(detailCalls[0].opts.includeSubtree, false, 'Workbench detail open must not request unused subtree');
    assert.ok(wb._renderDetailPanel().includes('data-role="detail-panel"'), 'Loading state must render detail-panel aside');

    // Click #102 while #101 in flight -> aborts #101
    const origTrigger2 = { name: 'card-102-btn', focus: () => {} };
    const d2 = wb.openIssueDetail(102, origTrigger2);
    assert.equal(detailCalls[0].opts.signal.aborted, true, 'Rapid second detail click must abort previous detail fetch');
    detailResolvers[0].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    await d1;
    // Fail #102 -> drawer renders retry panel without throwing
    detailResolvers[1].reject(new Error('上游超时'));
    await d2;
    assert.equal(wb.state.detailLoading, false);
    assert.equal(wb.state.detailError, '上游超时');
    assert.ok(wb._renderDetailPanel().includes('data-action="retry-detail"'));
    // Retry preserves origTrigger2!
    const dRetry = wb.openIssueDetail(102, null, { preserveTrigger: true });
    assert.equal(wb._detailTriggerEl, origTrigger2, 'retry-detail must preserve original card trigger');
    detailResolvers[2].resolve({ issue: { ...stubIssuesActive[1], allowedStatuses: [], journals: [], attachments: [], relations: [], triageNote: { storageMode: 'memory_fallback', contentMd: '' } } });
    await dRetry;
    assert.equal(wb.state.activeDetail.id, 102);
    wb.closeIssueDetail();

    // 3. Multi-select status filter: active -> custom isolate (0 network) -> toggle closed (1 network) -> active -> hierarchy (includeClosed=false, no closed leak!)
    const callsBeforeFilter = listCalls.length;
    wb.state.statusFilterMode = 'custom';
    wb.state.selectedStatusIds = new Set([13]);
    await wb._applyStatusFilterChange();
    assert.equal(listCalls.length, callsBeforeFilter, 'Filtering active Mergable status must make 0 network calls');
    assert.deepEqual(wb.getFilteredIssues().map((x) => x.id), [102]);

    // Local English status search matches Mergable
    wb.state.statusFilterMode = 'active';
    wb.state.selectedStatusIds.clear();
    wb.state.searchQuery = 'mergable';
    assert.deepEqual(wb.getFilteredIssues().map((x) => x.id), [102]);
    wb.state.searchQuery = '';

    // Switch to 'all' (needs closed) while !loadedIncludeClosed -> 1 network call with includeClosed=true
    wb.state.statusFilterMode = 'all';
    await wb._applyStatusFilterChange();
    assert.equal(listCalls.length, callsBeforeFilter + 1);
    assert.equal(listCalls[listCalls.length - 1].includeClosed, true);
    assert.equal(wb.state.loadedIncludeClosed, true);

    // Switch back to 'active' in kanban (0 network) then enter hierarchy -> MUST send includeClosed=false (no drift!)
    wb.state.statusFilterMode = 'active';
    await wb._applyStatusFilterChange();
    assert.equal(listCalls.length, callsBeforeFilter + 1, 'Returning to active from loaded all pool makes 0 network calls');

    wb.state.viewMode = 'hierarchy';
    wb.state.statusFilterMode = 'review';
    await wb.reloadIssues();
    const hierCall = listCalls[listCalls.length - 1];
    assert.equal(hierCall.includeClosed, false, 'Hierarchy under review/active must NOT leak includeClosed=true');
    assert.equal(hierCall.statusColumn, 'review');
    assert.equal(wb.state.serverStatusFilterKey, 'col:review');
    assert.equal(wb.state.issues.length, 1);

    // Leaving narrowed hierarchy back to kanban: even if restore fails leaving serverStatusFilterKey='col:review',
    // switching status filter in kanban MUST reload full pool instead of locally filtering the truncated pool (Finding 4a)
    wb.state.viewMode = 'kanban';
    wb.state.statusFilterMode = 'active';
    const callsBeforeStaleRecover = listCalls.length;
    await wb._applyStatusFilterChange();
    assert.equal(listCalls.length, callsBeforeStaleRecover + 1, 'Non-empty serverStatusFilterKey in kanban must force server reload');
    assert.equal(wb.state.serverStatusFilterKey, '');
    assert.equal(wb.state.issues.length, 2);
    assert.equal(wb._getAvailableStatuses().length, 3, 'Persistent discovered status map must retain all 3 statuses');

    // Finding 6a regression: opening detail with triggerEl=null (CompanionBar) must NOT retain previous card trigger
    const companionBtn = { name: 'companion-open-btn', focus: () => {}, closest: () => null };
    fakeMount.ownerDocument.activeElement = companionBtn;
    listAutoResolve = true;
    await wb.openIssueDetail(101, null);
    assert.equal(wb._detailTriggerEl, companionBtn, 'CompanionBar open with null triggerEl captures activeElement outside drawer');
    wb.closeIssueDetail();

    // Finding 6b regression: ArrowDown / ArrowUp navigates custom role="listbox" options
    let focusedOption = null;
    const opt1 = { focus: () => { focusedOption = 'opt1'; } };
    const opt2 = { focus: () => { focusedOption = 'opt2'; } };
    const fakeMenuBox = { querySelectorAll: () => [opt1, opt2] };
    opt1.getAttribute = () => null;
    opt1.closest = (sel) => (sel === '[data-menu-box]' ? fakeMenuBox : null);
    opt2.getAttribute = () => null;
    opt2.closest = (sel) => (sel === '[data-menu-box]' ? fakeMenuBox : null);
    let prevented = false;
    wb._handleDelegatedKeyDown({ key: 'ArrowDown', target: opt1, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(focusedOption, 'opt2');
    wb._handleDelegatedKeyDown({ key: 'ArrowUp', target: opt2, preventDefault: () => {} });
    assert.equal(focusedOption, 'opt1');

    // Finding 4b regression: rapid async status toggles must NOT allow aborted older reload to steal focus back
    let lastFocusedStatusId = null;
    const origQuerySelector = fakeMount.querySelector;
    fakeMount.querySelector = (sel) => {
      const m = /data-status-id="(\d+)"/.exec(String(sel || ''));
      if (m) return { focus: () => { lastFocusedStatusId = Number(m[1]); } };
      return origQuerySelector ? origQuerySelector(sel) : null;
    };
    const origListIssues = mockApi.listIssues;
    const asyncPending = [];
    mockApi.listIssues = (opts) =>
      new Promise((resolve, reject) => {
        asyncPending.push({ opts, resolve, reject });
      });
    wb.state.openMenuId = 'status';
    wb.state.viewMode = 'hierarchy';
    const pFirst = wb._applyStatusFilterChange({ refocusStatusId: 13 });
    assert.equal(lastFocusedStatusId, 13, 'Synchronous pre-fetch render must restore focus immediately');
    const pSecond = wb._applyStatusFilterChange({ refocusStatusId: 5 });
    assert.equal(lastFocusedStatusId, 5, 'Newer toggle must focus status 5 immediately');
    // Abort first request -> must NOT overwrite focus back to 13!
    asyncPending[0].reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    await pFirst;
    assert.equal(lastFocusedStatusId, 5, 'Aborted older reload must NOT steal focus back to status 13');
    asyncPending[1].resolve({ issues: stubIssuesActive, trackerCounts: { 0: 2, 6: 2 }, sprintProgress: { doneCount: 0, totalCount: 2 }, hierarchyRoots: [] });
    await pSecond;
    assert.equal(lastFocusedStatusId, 5, 'Active newer reload restores focus to status 5');
    mockApi.listIssues = origListIssues;
    fakeMount.querySelector = origQuerySelector;

    wb.dispose();
    assert.equal(docListeners.get('click')?.size, 0, 'dispose() must remove document outside-click listener');
  });

  await t.test('T-30: Cordis v4 effect() cleanup prevents webServer/tools/projection leaks on hot-reload and guards ctx.agents/sessions proxy throws', async () => {
    const plugin = await import('../src/index.js');
    assert.deepEqual(plugin.inject, [], 'Top-level inject must not misuse Cordis v4 object map with { required: false }');

    const registeredRoutes = [];
    const registeredTools = [];
    let projectionDisposed = 0;
    let disposed = false;

    const services = {
      agents: { get: (id) => (id === 'active-s1' ? { id, cwd: '/tmp/ws-s1' } : undefined) },
      workingDirectory: { get: (a) => a.cwd },
      settings: { configure: () => () => {} },
      sessionProjections: {
        register: async () => ({
          dispose: () => {
            projectionDisposed += 1;
          },
        }),
      },
      tools: {
        register: (spec) => {
          registeredTools.push(spec);
          return () => {
            const idx = registeredTools.indexOf(spec);
            if (idx >= 0) registeredTools.splice(idx, 1);
          };
        },
      },
      webServer: {
        register: (spec) => {
          registeredRoutes.push(spec);
          return () => {
            const idx = registeredRoutes.indexOf(spec);
            if (idx >= 0) registeredRoutes.splice(idx, 1);
          };
        },
      },
    };

    const effectCleanups = [];
    const makeStrictCordisCtx = (injectedNames = []) => {
      const injectedSet = new Set(injectedNames);
      const base = {
        fiber: { id: 1 },
        get: (name) => (disposed ? undefined : services[name]),
        effect: (fn) => {
          const res = fn();
          if (res && typeof res.then === 'function') {
            res.then((cleanupFn) => {
              if (typeof cleanupFn === 'function') effectCleanups.push(cleanupFn);
            });
          } else if (typeof res === 'function') {
            effectCleanups.push(res);
          }
          return () => {};
        },
        inject: (deps, cb) => {
          const scope = makeStrictCordisCtx(deps);
          cb(scope);
          return () => {};
        },
        // Cordis v4 has NO 'dispose' event listener; purposefully no-op to prove effect() drives cleanup!
        on: () => () => {},
      };
      return new Proxy(base, {
        get(target, prop, receiver) {
          if (prop in target) return Reflect.get(target, prop, receiver);
          if (typeof prop === 'string') {
            if (injectedSet.has(prop)) {
              if (disposed) throw new Error(`cannot get required service "${prop}" in inactive context`);
              return services[prop];
            }
            if (prop === 'agents' || prop === 'sessions' || prop === 'workingDirectory') {
              throw new Error(`cannot get property "${prop}" without inject`);
            }
          }
          return undefined;
        },
      });
    };

    const rootCtx = makeStrictCordisCtx([]);
    await plugin.apply(rootCtx, { baseUrl: 'http://127.0.0.1:19998/redmine/', apiKey: 'secret_t30' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(registeredRoutes.length, 2, 'webServer prefix routes must register');
    assert.equal(registeredTools.length, 5, '5 agent tools must register');

    const invokeBinding = async (sid) => {
      let statusCode = 0;
      const chunks = [];
      await registeredRoutes[0].handler(
        {
          method: 'GET',
          url: `/api/redmine/sessions/${sid}/binding`,
          headers: { host: '127.0.0.1:3000' },
          socket: { remoteAddress: '127.0.0.1' },
          dshAuthenticated: true,
        },
        {
          writableEnded: false,
          setHeader() {},
          writeHead(code) { statusCode = code; },
          end(buf) {
            if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
            this.writableEnded = true;
          },
        },
        { id: 'peer' }
      );
      return { statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    };

    // Active session resolves workspaceRoot cleanly via ctx.get(...) without throwing proxy inject error
    const activeRes = await invokeBinding('active-s1');
    assert.equal(activeRes.statusCode, 200);
    assert.equal(activeRes.body.projection.hasWorkspace, true);

    // Idle session must NOT throw `cannot get property "sessions" without inject`
    const idleRes = await invokeBinding('idle-s2');
    assert.equal(idleRes.statusCode, 200);
    assert.equal(idleRes.body.projection.hasWorkspace, false);

    // Simulate Cordis v4 unload: mark inactive and run effect() disposers ONLY (never ctx.on('dispose'))
    disposed = true;
    for (const fn of effectCleanups.reverse()) {
      await fn();
    }
    assert.equal(registeredRoutes.length, 0, 'All webServer routes must unregister via scope.effect() on unload');
    assert.equal(registeredTools.length, 0, 'All agent tools must unregister via scope.effect() on unload');
    assert.equal(projectionDisposed, 1, 'sessionProjections handle must dispose via scope.effect() on unload');
  });

  await t.test('T-31: Redmine Textile two-phase rendering (CJK lists, inline raster attachments, nested lists, pipe-safe tables, collapse, opaque-sentinel safety)', async () => {
    const { DomainGuardrailService } = await import('../src/domain/guardrail-service.js');
    const { RedmineClient } = await import('../src/adapters/redmine-client.js');
    const { normalizePluginConfig } = await import('../src/config.js');
    const codec = new TextileMacroCodec({});

    const sampleAttachments = [
      { id: 101, filename: 'clipboard-202608041745-vxlth.png', contentType: 'image/png', createdOnUtc: '2026-08-04T09:00:00Z' },
      { id: 102, filename: 'clipboard-202608041745-vxlth.png', contentType: 'image/png', createdOnUtc: '2026-08-05T09:00:00Z' }, // newer duplicate -> must win!
      { id: 103, filename: 'clipboard-202608041745-m4t3z.png', contentType: 'image/png; charset=binary', createdOnUtc: '2026-08-04T09:01:00Z' },
      { id: 104, filename: 'A&B.png', contentType: 'application/octet-stream', createdOnUtc: '2026-08-04T09:02:00Z' },
      { id: 105, filename: 'shot 1.png', contentType: 'image/png', createdOnUtc: '2026-08-04T09:03:00Z' },
      { id: 106, filename: 'malicious-payload.svg', contentType: 'image/svg+xml', createdOnUtc: '2026-08-04T09:04:00Z' },
      { id: 107, filename: 'compressed.svgz', contentType: 'image/png', createdOnUtc: '2026-08-04T09:05:00Z' }, // disguised MIME -> still blocked by .svgz!
      { id: 108, filename: 'crash.log', contentType: 'text/plain', createdOnUtc: '2026-08-04T09:06:00Z' },
    ];

    // 1. Exact reproduction of real Redmine bug ticket screenshot + no-blank-line screenshot continuation
    const bugTicket = [
      '* *Bug 现象概述* ：重删池即时恢复后副本管理页卸载异常',
      '* *预期结果* ：显示为卸载状态',
      '* *实际结果* ：副本管理页仍显示“挂载”状态',
      'h2. 二、Bug 重现步骤',
      '# 步骤：创建 CNware 重删池即时恢复作业',
      '# 步骤：在副本管理页面卸载',
      'h2. 三、日志&截图',
      '复现截图如下：',
      '!{width: 1550px}.clipboard-202608041745-vxlth.png!',
      '点击确定后报错。',
      '!{width: 1491px}.clipboard-202608041745-m4t3z.png(卸载后状态)!',
    ].join('\n');

    const bugRes = await codec.renderTextileToSafeHtml(bugTicket, { attachments: sampleAttachments });
    assert.ok(
      bugRes.renderedHtml.includes(
        '<ul class="redmine-ul"><li><strong>Bug 现象概述</strong> ：重删池即时恢复后副本管理页卸载异常</li><li><strong>预期结果</strong> ：显示为卸载状态</li><li><strong>实际结果</strong> ：副本管理页仍显示“挂载”状态</li></ul>'
      ),
      `Expected unified <ul> with 3 bold Chinese list items, got:\n${bugRes.renderedHtml}`
    );
    assert.equal(bugRes.renderedHtml.includes('预期结果*'), false, 'Must not leave stray trailing *');
    assert.equal(bugRes.renderedHtml.includes('!{width:'), false, 'Must not expose raw Textile image syntax');
    assert.equal(bugRes.renderedHtml.includes('style='), false, 'Must never inject raw style attributes');
    assert.ok(
      bugRes.renderedHtml.includes(
        '<p class="redmine-p">复现截图如下：</p>\n<figure class="redmine-inline-figure"><a class="redmine-inline-img-link" href="/api/redmine/attachments/102" download="clipboard-202608041745-vxlth.png"'
      ),
      'Standalone raster image after paragraph without blank line must flush <p> and resolve newer duplicate #102'
    );
    assert.ok(bugRes.renderedHtml.includes('<p class="redmine-p">点击确定后报错。</p>'));
    assert.ok(
      bugRes.renderedHtml.includes('src="/api/redmine/attachments/103" alt="卸载后状态"'),
      'Image alt text and MIME with charset parameter must resolve cleanly'
    );
    assert.equal(bugRes.renderedHtml.includes('target="_blank"'), false, 'Inline attachment download links must omit target="_blank"');

    // 2. Attachment edge cases: A&B.png, URL-encoded shot%201.png, SVG/SVGZ/log downgrade, external URL, missing img, CJK `!` before image, JS pseudo-protocol
    const imgCases = [
      '含符号：!A&B.png! 与 !shot%201.png!',
      '注意!请看!clipboard-202608041745-m4t3z.png!',
      '危险附件：!malicious-payload.svg! 和 !compressed.svgz! 和 !crash.log!',
      '外链图：!https://evil.example.test/pixel.png(外链)!',
      '缺失图：!deleted-shot.png!',
      '英文感叹句：Failed! Please retry! 伪协议：!javascript:alert(1)!',
    ].join('\n\n');

    const imgRes = await codec.renderTextileToSafeHtml(imgCases, { attachments: sampleAttachments });
    assert.ok(imgRes.renderedHtml.includes('src="/api/redmine/attachments/104"'), 'A&B.png must match after entity unescape');
    assert.ok(imgRes.renderedHtml.includes('src="/api/redmine/attachments/105"'), 'shot%201.png must match after decodeURIComponent');
    assert.ok(imgRes.renderedHtml.includes('注意!请看<span class="redmine-inline-img-wrap">'), 'Preceding CJK ! must not swallow opening ! of image');
    assert.equal(imgRes.renderedHtml.includes('src="/api/redmine/attachments/106"'), false, 'SVG must NEVER inline as <img>');
    assert.equal(imgRes.renderedHtml.includes('src="/api/redmine/attachments/107"'), false, 'SVGZ must NEVER inline as <img>');
    assert.ok(imgRes.renderedHtml.includes('<a class="redmine-attachment-ref" href="/api/redmine/attachments/106" download="malicious-payload.svg">'));
    assert.ok(imgRes.renderedHtml.includes('<a class="redmine-attachment-ref" href="/api/redmine/attachments/107" download="compressed.svgz">'));
    assert.ok(imgRes.renderedHtml.includes('<a class="redmine-attachment-ref" href="/api/redmine/attachments/108" download="crash.log">'));
    assert.equal(imgRes.renderedHtml.includes('<img src="https://evil.example.test'), false, 'External image URL must NOT render <img>');
    assert.ok(imgRes.renderedHtml.includes('<a href="https://evil.example.test/pixel.png" class="redmine-ext-link"'));
    assert.ok(imgRes.renderedHtml.includes('<span class="redmine-missing-img">图片附件未找到：deleted-shot.png</span>'));
    assert.ok(imgRes.renderedHtml.includes('Failed! Please retry!'), 'English exclamation punctuation must stay literal');
    assert.ok(imgRes.renderedHtml.includes('!javascript:alert(1)!'), 'javascript: scheme must stay literal text');

    // 3. Opaque `\u0000` sentinel exclusion across URLs, image alts, and Wiki links (R2-01)
    const opaqueAttack = [
      'https://example.com/<code>foo</code>',
      '"Click":https://example.com<code>x</code>',
      '!https://example.com<code>x</code>!',
      '!clipboard-202608041745-vxlth.png(@term@)!',
      '[[Page@x@]]',
    ].join('\n\n');
    const opaqueRes = await codec.renderTextileToSafeHtml(opaqueAttack, { attachments: sampleAttachments });
    assert.equal(opaqueRes.renderedHtml.includes('\u0000'), false, 'Zero raw null-byte opaque sentinels may leak');
    assert.equal(opaqueRes.renderedHtml.includes('OPAQUE'), false, 'Zero raw OPAQUE tokens may leak');
    assert.equal(/href="[^"]*<code/.test(opaqueRes.renderedHtml), false, '<code> must never break into href attribute');
    assert.equal(/alt="[^"]*<code/.test(opaqueRes.renderedHtml), false, '<code> must never break into alt attribute');
    assert.equal(/data-wiki-page="[^"]*<code/.test(opaqueRes.renderedHtml), false, '<code> must never break into data-wiki-page');

    // 4. Multi-level nested lists with markerLen sibling preservation & 7-level clamp (R2-02)
    const docStartDouble = await codec.renderTextileToSafeHtml('** Item A\n** Item B');
    assert.equal(docStartDouble.renderedHtml, '<ul class="redmine-ul"><li>Item A</li><li>Item B</li></ul>');

    const jumpSiblings = await codec.renderTextileToSafeHtml('* L1\n*** Sub A\n*** Sub B\n* L2');
    assert.equal(
      jumpSiblings.renderedHtml,
      '<ul class="redmine-ul"><li>L1<ul class="redmine-ul"><li>Sub A</li><li>Sub B</li></ul></li><li>L2</li></ul>'
    );

    const switchType = await codec.renderTextileToSafeHtml('* L1\n## Num A\n## Num B');
    assert.equal(
      switchType.renderedHtml,
      '<ul class="redmine-ul"><li>L1</li></ul><ol class="redmine-ol"><li>Num A</li><li>Num B</li></ol>'
    );

    const mixedSubList = await codec.renderTextileToSafeHtml('* L1\n** Sub UL\n*# Sub OL');
    assert.equal(
      mixedSubList.renderedHtml,
      '<ul class="redmine-ul"><li>L1<ul class="redmine-ul"><li>Sub UL</li></ul><ol class="redmine-ol"><li>Sub OL</li></ol></li></ul>'
    );

    const sevenDeep = await codec.renderTextileToSafeHtml('******* Deep7');
    assert.equal(sevenDeep.renderedHtml, '<ul class="redmine-ul"><li>Deep7</li></ul>');

    // 5. Pipe-aware table splitting: wiki pipes, inline code pipes, dual emails/SSH, and @mention rows (F-01, R2-03, R3-02)
    const tableSrc = [
      '|_. 模块 |_. 文档 |_. 命令或地址 |',
      '| CDP | [[CDP_Design_Spec|设计文档]] | @ps aux | grep demo-app@ |',
      '| git@gitlab.example.com:a/b.git | dev@example.com | >. 100 |',
      '| @alice | user@a.com | @bob@ |',
    ].join('\n');
    const tableRes = await codec.renderTextileToSafeHtml(tableSrc);
    assert.ok(tableRes.renderedHtml.includes('<thead><tr><th>模块</th><th>文档</th><th>命令或地址</th></tr></thead>'));
    assert.ok(
      tableRes.renderedHtml.includes(
        '<td>CDP</td><td><a href="#wiki:CDP_Design_Spec" class="redmine-wiki-link" data-wiki-page="CDP_Design_Spec">设计文档</a></td><td><code class="redmine-term">ps aux | grep demo-app</code></td>'
      )
    );
    assert.ok(
      tableRes.renderedHtml.includes(
        '<td>git@gitlab.example.com:a/b.git</td><td>dev@example.com</td><td class="redmine-align-right">100</td>'
      )
    );
    assert.ok(
      tableRes.renderedHtml.includes(
        '<td>@alice</td><td>user@a.com</td><td><code class="redmine-term">bob</code></td>'
      )
    );

    // 6. Single-line `<code>` round-trip via previewMarkdown & inline token stays inside `<p>` (F-02)
    const rtPreview = await codec.previewMarkdown('`{{a}}`\n下一行', { appendAiNote: true });
    assert.ok(
      rtPreview.renderedHtml.includes('<p class="redmine-p"><code class="redmine-term">{{a}}</code><br />下一行</p>'),
      `Inline <code> round-trip failed: ${rtPreview.renderedHtml}`
    );
    assert.ok(rtPreview.renderedHtml.includes('<em>由 DSH Redmine 助手根据会话上下文辅助整理</em>'));

    // 7. `{{collapse}}`: entity preservation, nested parameterless collapse, inner single-line macro, unclosed fallback (R2-05)
    const collapseSrc = [
      '{{collapse(日志 & 堆栈)',
      '{{toc}}',
      '{{collapse',
      '内层详情',
      '}}',
      '}}',
      '',
      '{{collapse(未闭合',
      '保留正文',
    ].join('\n');
    const colRes = await codec.renderTextileToSafeHtml(collapseSrc);
    assert.ok(colRes.renderedHtml.includes('<summary class="redmine-collapse-summary">日志 &amp; 堆栈</summary>'));
    assert.equal(colRes.renderedHtml.includes('&amp;amp;'), false, 'Must not double-escape collapse summary');
    assert.ok(colRes.renderedHtml.includes('<summary class="redmine-collapse-summary">展开详情</summary>'));
    assert.ok(colRes.renderedHtml.includes('<p class="redmine-p">内层详情</p>'));
    assert.ok(colRes.renderedHtml.includes('{{collapse(未闭合'), 'Unclosed collapse must remain literal without looping');

    // 8. URLs (&amp;, trailing &, multi-char punctuation, empty-host guard, CJK punctuation) & CJK emphasis with opaque-token italic & self-delimiter guards
    const urlAndEmSrc = [
      '见 https://example.com/view?a=1&b=2，请核对',
      '尾符号：https://example.com?a=1& 以及 (https://example.com/a). 和 ("文档":https://example.com/doc) 与空主机 https://... 省略',
      '代码保护：__init__ --flag-- ++x++ snake_case 2026-08-04 CNware-副本管理-卸载 C++ 2 * 3 * 4',
      '正常修饰："_斜体_"、-已废弃-、+新增内容+、_hello @x@ world_、_[[WikiPage]]_',
      'bq. 引用首行\n引用续行',
      '> 邮件引用一\n> 邮件引用二',
    ].join('\n\n');
    const ueRes = await codec.renderTextileToSafeHtml(urlAndEmSrc);
    assert.ok(ueRes.renderedHtml.includes('href="https://example.com/view?a=1&amp;b=2"'), 'Query & must survive as &amp;');
    assert.ok(ueRes.renderedHtml.includes('</a>，请核对'), 'CJK punctuation + prose must not be swallowed into href');
    assert.ok(ueRes.renderedHtml.includes('href="https://example.com?a=1&amp;"'), 'Trailing &amp; must not be torn by ; trim');
    assert.ok(ueRes.renderedHtml.includes('(<a href="https://example.com/a" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">https://example.com/a</a>).'), 'Multi-char suffix ). must preserve order');
    assert.ok(ueRes.renderedHtml.includes('(<a href="https://example.com/doc" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">文档</a>)'), '"label":url must trim unbalanced )');
    assert.equal(ueRes.renderedHtml.includes('href="https://"'), false, 'Empty-host https://... must not become an empty-host link');
    assert.ok(ueRes.renderedHtml.includes('__init__ --flag-- ++x++ snake_case 2026-08-04 CNware-副本管理-卸载 C++ 2 * 3 * 4'));
    assert.ok(ueRes.renderedHtml.includes('&quot;<em>斜体</em>&quot;、<del>已废弃</del>、<ins>新增内容</ins>'));
    assert.ok(ueRes.renderedHtml.includes('<em>hello <code class="redmine-term">x</code> world</em>'), 'Italic wrapping @term@ opaque token must render <em>');
    assert.ok(ueRes.renderedHtml.includes('<em><a href="#wiki:WikiPage" class="redmine-wiki-link" data-wiki-page="WikiPage">WikiPage</a></em>'), 'Italic wrapping [[Wiki]] opaque token must render <em>');
    assert.ok(ueRes.renderedHtml.includes('<blockquote class="redmine-bq">引用首行<br />引用续行</blockquote>'));
    assert.ok(ueRes.renderedHtml.includes('<blockquote class="redmine-bq">邮件引用一<br />邮件引用二</blockquote>'));

    // 8b. Kroki diagram containing inline `<code>foo</code>` HTML label must NOT be corrupted by single-line `<code>` freezing
    const krokiWithCode = [
      '{{kroki(mermaid/svg)',
      'graph TD',
      '  A["<code>foo</code>"] --> B',
      '}}',
    ].join('\n');
    const krokiCodeRes = await codec.renderTextileToSafeHtml(krokiWithCode);
    assert.equal(krokiCodeRes.krokiFallbackBlocks.length, 1);
    assert.equal(krokiCodeRes.krokiFallbackBlocks[0].source.includes('<code>foo</code>'), true, 'Kroki fallback source must preserve literal <code>foo</code>');
    assert.equal(krokiCodeRes.krokiFallbackBlocks[0].source.includes('\u0000'), false, 'Kroki source must not leak opaque sentinels');
    assert.equal(krokiCodeRes.krokiFallbackBlocks[0].source.includes('OPAQUE'), false);
    assert.ok(krokiCodeRes.renderedHtml.includes('&lt;code&gt;foo&lt;/code&gt;'), 'Kroki fallback HTML must escape inner <code> label');
    assert.equal(krokiCodeRes.renderedHtml.includes('<code class="redmine-term">foo</code>'), false, 'Fallback <pre><code> must not inject live nested <code>');

    // 9. End-to-end DomainGuardrailService.getIssueDetail propagates attachments to description, journal comments, and linkedWiki
    const seenWikiUrls = [];
    const wireCfg = normalizePluginConfig({ baseUrl: 'http://127.0.0.1:19997/redmine/', apiKey: 'secret_t31', defaultProjectId: 13, defaultProjectKey: 'demo-proj' });
    const wireClient = new RedmineClient(wireCfg, {
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (u.pathname.endsWith('/users/current.json')) return json({ user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } });
        if (u.pathname.endsWith('/time_entries.json')) return json({ time_entries: [], total_count: 0 });
        if (u.pathname.endsWith('/issue_statuses.json')) return json({ issue_statuses: [{ id: 2, name: 'In Progress', is_closed: false }] });
        if (u.pathname.endsWith('/issues/777.json')) {
          return json({
            issue: {
              id: 777,
              project: { id: 13 },
              tracker: { id: 1, name: 'Bug' },
              status: { id: 2, name: 'In Progress' },
              subject: 'Inline Image E2E',
              description: '参见 [[WikiWithImg]]\n!{width: 1200px}.shot.png!',
              attachments: [{ id: 501, filename: 'shot.png', filesize: 128, content_type: 'image/png', created_on: '2026-12-22T01:00:00Z' }],
              journals: [{ id: 901, user: { id: 7, name: '张工' }, notes: '评论截图：!shot.png!', created_on: '2026-12-22T02:00:00Z', details: [] }],
              relations: [],
              allowed_statuses: [{ id: 2, name: 'In Progress' }],
            },
          });
        }
        if (u.pathname.endsWith('/wiki/WikiWithImg.json')) {
          seenWikiUrls.push(u.pathname + u.search);
          return json({
            wiki_page: {
              title: 'WikiWithImg',
              version: 2,
              updated_on: '2026-12-22T01:00:00Z',
              author: { id: 7, name: '张工' },
              text: 'h2. 架构图\n!arch.png!',
              attachments: [{ id: 601, filename: 'arch.png', filesize: 256, content_type: 'image/png', created_on: '2026-12-22T01:00:00Z' }],
            },
          });
        }
        return json({});
      },
    });
    const svc = new DomainGuardrailService({ client: wireClient, codec });
    const { issue } = await svc.getIssueDetail(777, { includeWiki: true });
    assert.ok(issue.renderedDescriptionHtml.includes('src="/api/redmine/attachments/501"'), 'Issue description must resolve issue attachment #501');
    assert.ok(issue.journals[0].renderedNotesHtml.includes('src="/api/redmine/attachments/501"'), 'Journal comment must resolve issue attachment #501');
    assert.ok(seenWikiUrls.some((u) => u.includes('include=attachments')), 'getWikiPage must pass ?include=attachments');
    assert.ok(issue.linkedWiki?.renderedHtml.includes('src="/api/redmine/attachments/601"'), 'Linked wiki must resolve wiki attachment #601');
  });

  await t.test('T-32: Workbench UX overhaul & reverse-proxy attachment HTTPS upgrade, lightbox, transition dropdown, resizable/expandable drawer, volatile theme, and unified filter bar', async () => {
    const { normalizePluginConfig, tryReadLiveConfig } = await import('../src/config.js');
    const { RedmineClient } = await import('../src/adapters/redmine-client.js');
    const { DomainGuardrailService } = await import('../src/domain/guardrail-service.js');
    const { TransitionValidator } = await import('../src/domain/transition-validator.js');
    const { RedmineWorkbenchView } = await import('../web/views/workbench.js');

    // 1. Reverse-proxy HTTP -> HTTPS safe attachment upgrade & strict SSRF / traversal guards
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const fetchedUrls = [];
    const httpsCfg = normalizePluginConfig({
      baseUrl: 'https://redmine.example.com/redmine/',
      apiKey: 'secret_t32',
    });

    const makeAttachmentClient = (contentUrlToReturn) =>
      new RedmineClient(httpsCfg, {
        fetchImpl: async (url) => {
          const s = String(url);
          fetchedUrls.push(s);
          if (s.endsWith('/attachments/444098.json')) {
            return new Response(
              JSON.stringify({
                attachment: {
                  id: 444098,
                  filename: 'shot.png',
                  filesize: pngBytes.length,
                  content_type: 'image/png',
                  content_url: contentUrlToReturn,
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          return new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
        },
      });

    // 1a. Same-host default-port http:// -> upgraded to https://
    fetchedUrls.length = 0;
    const upgraded = await makeAttachmentClient(
      'http://redmine.example.com/redmine/attachments/download/444098/shot.png'
    ).downloadAttachment(444098);
    assert.equal(upgraded.statusCode, 200);
    assert.equal(upgraded.headers['Content-Type'], 'image/png');
    assert.equal(upgraded.headers['X-Content-Type-Options'], 'nosniff');
    assert.equal(upgraded.headers['Content-Security-Policy'], 'sandbox');
    assert.ok(upgraded.headers['Content-Disposition'].startsWith('attachment;'));
    assert.equal(
      fetchedUrls[1],
      'https://redmine.example.com/redmine/attachments/download/444098/shot.png',
      'Same-host http:// content_url must upgrade to https://'
    );

    // 1b. Security rejections -> 502 ATTACHMENT_ORIGIN_MISMATCH
    const badContentUrls = [
      'http://evil.example/redmine/attachments/download/444098/shot.png', // cross-host
      'http://redmine.example.com:8080/redmine/attachments/download/444098/shot.png', // non-default port
      'http://user:pass@redmine.example.com/redmine/attachments/download/444098/shot.png', // embedded credentials
      'https://redmine.example.com/other-app/secret.png', // wrong path prefix
      'https://redmine.example.com/redmine/attachments/%2e%2e/secret.png', // encoded traversal
      'https://redmine.example.com/redmine/attachments/%2e./secret.png', // mixed-encoded traversal
      'https://redmine.example.com/redmine/attachments/download%2f444098', // encoded slash
      'https://redmine.example.com/redmine/attachments/download%00444098', // null byte
    ];
    for (const badUrl of badContentUrls) {
      await assert.rejects(
        () => makeAttachmentClient(badUrl).downloadAttachment(444098),
        (err) => err?.statusCode === 502 && err?.code === 'ATTACHMENT_ORIGIN_MISMATCH',
        `Must reject unsafe content_url with 502 ATTACHMENT_ORIGIN_MISMATCH: ${badUrl}`
      );
    }

    // 1c. Never downgrade https content_url when baseUrl is http://
    const httpBaseClient = new RedmineClient(
      normalizePluginConfig({ baseUrl: 'http://redmine.example.com/redmine/', apiKey: 'secret_t32' }),
      {
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              attachment: {
                id: 1,
                filename: 'a.png',
                filesize: 10,
                content_type: 'image/png',
                content_url: 'https://redmine.example.com/redmine/attachments/download/1/a.png',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          ),
      }
    );
    await assert.rejects(
      () => httpBaseClient.downloadAttachment(1),
      (err) => err?.statusCode === 502 && err?.code === 'ATTACHMENT_ORIGIN_MISMATCH',
      'Must never downgrade https content_url to http baseUrl'
    );

    // 2. Textile codec emits lightbox preview metadata on safe raster attachments
    const codec = new TextileMacroCodec();
    const rendered = await codec.renderTextileToSafeHtml('!shot.png!', {
      attachments: [{ id: 444098, filename: 'shot.png', contentType: 'image/png' }],
    });
    assert.ok(rendered.renderedHtml.includes('data-action="preview-image"'));
    assert.ok(rendered.renderedHtml.includes('data-image-src="/api/redmine/attachments/444098"'));
    assert.ok(rendered.renderedHtml.includes('data-image-name="shot.png"'));

    // 3. TransitionValidator.extractAllowedStatuses emits columnKey / isClosed / isOnHold
    const tv = new TransitionValidator(makeAttachmentClient(''), codec);
    const { allowedStatuses } = tv.extractAllowedStatuses({
      allowed_statuses: [
        { id: 2, name: 'In Progress' },
        { id: 17, name: 'On hold' },
        { id: 5, name: 'Closed' },
      ],
    });
    assert.equal(allowedStatuses[0].columnKey, 'doing');
    assert.equal(allowedStatuses[1].isOnHold, true);
    assert.equal(allowedStatuses[2].isClosed, true);

    // 4. Volatile `theme` config does NOT change runtime fingerprint (no client rebuild / cache loss), yet bootstrap reads live theme
    const liveAuto = tryReadLiveConfig({ apiKey: 'k1', baseUrl: 'https://redmine.example.com/redmine/', theme: 'auto' });
    const liveLight = tryReadLiveConfig({ apiKey: 'k1', baseUrl: 'https://redmine.example.com/redmine/', theme: 'light' });
    const liveDark = tryReadLiveConfig({ apiKey: 'k1', baseUrl: 'https://redmine.example.com/redmine/', theme: 'dark' });
    assert.equal(liveAuto.config.theme, 'auto');
    assert.equal(liveLight.config.theme, 'light');
    assert.equal(liveDark.config.theme, 'dark');
    assert.equal(liveAuto.fingerprint, liveLight.fingerprint, 'Theme change must NOT alter runtime fingerprint');
    assert.equal(liveLight.fingerprint, liveDark.fingerprint, 'Theme change must NOT alter runtime fingerprint');

    let currentTheme = 'auto';
    const themeClient = new RedmineClient(
      normalizePluginConfig({ baseUrl: 'http://127.0.0.1:19996/redmine/', apiKey: 'k1', defaultProjectId: 13, defaultProjectKey: 'demo-proj', theme: 'auto' }),
      {
        fetchImpl: async (url) => {
          const p = new URL(String(url)).pathname;
          const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
          if (p.endsWith('/users/current.json')) return j({ user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } });
          if (p.endsWith('/versions.json')) return j({ versions: [], total_count: 0 });
          if (p.endsWith('/demo-proj.json')) return j({ project: { id: 13, trackers: [{ id: 6, name: 'Task' }] } });
          if (p.endsWith('/issue_statuses.json')) return j({ issue_statuses: [{ id: 1, name: 'New', is_closed: false }] });
          if (p.endsWith('/time_entries.json')) return j({ time_entries: [], total_count: 0 });
          return j({});
        },
      }
    );
    const themeSvc = new DomainGuardrailService({ client: themeClient, codec, getTheme: () => currentTheme });
    assert.equal((await themeSvc.getBootstrap()).theme, 'auto');
    currentTheme = 'light';
    assert.equal((await themeSvc.getBootstrap()).theme, 'light', 'getBootstrap must read live theme without recreating runtime');

    // 5. Workbench unit assertions: transition dropdown (no multi-button), lightbox strict src check,
    //    detail expand/width clamping, reset-filters zero-network vs hierarchy reload, and theme override
    const listCalls = [];
    const mockApi = {
      getBootstrap: async () => ({
        configured: true,
        theme: 'light',
        currentUser: { id: 7, name: '张工' },
        openVersions: [{ id: 101, name: 'Sprint1', status: 'open' }],
        archivedVersionsCount: 0,
        trackers: [
          { id: 1, name: 'Bug' },
          { id: 6, name: 'Task' },
        ],
        statuses: [
          { id: 1, name: 'New', displayLabelZh: '新建', columnKey: 'todo', isClosed: false, isOnHold: false },
          { id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false },
          { id: 5, name: 'Closed', displayLabelZh: '已关闭', columnKey: 'done', isClosed: true, isOnHold: false },
        ],
        activities: [],
        containerIssues: [],
        activeDaySummary: { spentOn: '2026-12-22', quotaHours: 8, loggedHours: 0, gapHours: 8, entries: [] },
      }),
      listIssues: async (opts) => {
        listCalls.push(opts);
        const items = [
          {
            id: 201,
            tracker: { id: 1, name: 'Bug' },
            subject: 'Bug A',
            status: { id: 1, name: 'New', displayLabelZh: '新建', columnKey: 'todo', isClosed: false, isOnHold: false },
            assignees: [{ id: 7, name: '张工' }],
            customFields: { cf_56: '' },
            mySprintSpentHours: 0,
            issueTotalSpentHours: 0,
          },
          {
            id: 202,
            tracker: { id: 6, name: 'Task' },
            subject: 'Task B',
            status: { id: 5, name: 'Closed', displayLabelZh: '已关闭', columnKey: 'done', isClosed: true, isOnHold: false },
            assignees: [{ id: 7, name: '张工' }],
            customFields: { cf_56: '' },
            mySprintSpentHours: 0,
            issueTotalSpentHours: 0,
          },
        ].filter((x) => (opts.includeClosed ? true : !x.status.isClosed));
        return {
          issues: items,
          trackerCounts: { 0: items.length, 1: 1, 6: opts.includeClosed ? 1 : 0 },
          sprintProgress: { doneCount: opts.includeClosed ? 1 : 0, totalCount: items.length },
          hierarchyRoots: [],
        };
      },
      getIssueDetail: async () => ({
        issue: {
          id: 201,
          tracker: { id: 1, name: 'Bug' },
          subject: 'Bug A',
          status: { id: 1, name: 'New', displayLabelZh: '新建', columnKey: 'todo', isClosed: false, isOnHold: false },
          assignees: [{ id: 7, name: '张工' }],
          customFields: { cf_56: '' },
          mySprintSpentHours: 0,
          issueTotalSpentHours: 0,
          allowedStatuses: [
            { id: 1, name: 'New', displayLabelZh: '新建', columnKey: 'todo', isClosed: false, isOnHold: false },
            { id: 2, name: 'In Progress', displayLabelZh: '进行中', columnKey: 'doing', isClosed: false, isOnHold: false },
          ],
          attachments: [],
          relations: [],
          journals: [],
          triageNote: { storageMode: 'memory_fallback', contentMd: '' },
        },
      }),
    };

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
      addEventListener: (tName, fn) => {
        if (!mountListeners.has(tName)) mountListeners.set(tName, new Set());
        mountListeners.get(tName).add(fn);
      },
      removeEventListener: (tName, fn) => mountListeners.get(tName)?.delete(fn),
    };

    const wb = new RedmineWorkbenchView({ mountEl: fakeMount, apiClient: mockApi });
    await wb.init();
    assert.equal(wb.state.theme, 'light', 'Standalone workbench applies bootstrap.theme automatically');
    assert.equal(wb.state.themeOverride, true);
    assert.equal(fakeMount.innerHTML.includes('data-action="toggle-theme"'), false, 'Toolbar must not render toggle-theme');

    // Lightbox rejects external/non-attachment src and accepts strict /api/redmine/attachments/:id
    wb.openImagePreviewModal({ src: 'https://evil.example/a.png', filename: 'a.png' });
    assert.equal(wb.state.activeModal, null, 'Lightbox must reject non-attachment src');
    wb.openImagePreviewModal({ src: '/api/redmine/attachments/444098', filename: 'shot.png' });
    assert.equal(wb.state.activeModal?.type, 'image_preview');
    const lbMarkup = wb._renderActiveModal();
    assert.ok(lbMarkup.includes('role="dialog"') && lbMarkup.includes('aria-modal="true"') && lbMarkup.includes('data-role="active-modal"'));
    wb.overlayStack.popTop();
    assert.equal(wb.state.activeModal, null);

    // Detail drawer transition dropdown + expand + width clamp
    await wb.openIssueDetail(201);
    const detailHtml = wb._renderDetailPanel();
    assert.ok(detailHtml.includes('data-dropdown="transition"'));
    assert.ok(detailHtml.includes('data-action="toggle-detail-expand"'));
    assert.ok(detailHtml.includes('data-role="detail-resizer"'));
    assert.equal(detailHtml.includes('流转至 '), false, 'Legacy multi-button transition bar must be removed');
    wb.state.openMenuId = 'transition';
    const transHtml = wb._renderTransitionListboxMarkup();
    assert.ok(transHtml.includes('data-tone="doing"'), 'Transition listbox must colorize target status badge');
    assert.equal(wb._clampedDetailWidth(100), 360, 'Min detail width clamps to 360px');
    assert.equal(wb._clampedDetailWidth(9999), 1400, 'Fallback max width clamps to 1400px when workspace width is 0');

    // Code Review R1 regressions:
    // (a) toggle-detail-expand mutates live detail panel in place without calling _renderDetailRegion (preserving unsaved triage note & scroll)
    let expandBtnText = '展开';
    let expandBtnPressed = 'false';
    let panelExpandedAttr = 'false';
    let resizerRemoved = false;
    let resizerInserted = false;
    let renderDetailCallsDuringExpand = 0;
    const origRenderDetailRegion = wb._renderDetailRegion.bind(wb);
    wb._renderDetailRegion = () => {
      renderDetailCallsDuringExpand += 1;
      return origRenderDetailRegion();
    };
    const stubExpandBtn = {
      setAttribute: (k, v) => {
        if (k === 'aria-pressed') expandBtnPressed = v;
      },
      set textContent(v) {
        expandBtnText = v;
      },
      focus: () => {},
    };
    const stubResizer = { remove: () => { resizerRemoved = true; } };
    const stubPanel = {
      firstChild: null,
      setAttribute: (k, v) => {
        if (k === 'data-expanded') panelExpandedAttr = v;
      },
      querySelector: (sel) => {
        if (sel === '[data-action="toggle-detail-expand"]') return stubExpandBtn;
        if (sel === '[data-role="detail-resizer"]') return resizerRemoved ? null : stubResizer;
        return null;
      },
      insertBefore: () => {
        resizerInserted = true;
      },
    };
    const origQS = fakeMount.querySelector;
    fakeMount.ownerDocument.createElement = () => ({ className: '', setAttribute: () => {} });
    fakeMount.querySelector = (sel) => {
      if (sel === '[data-role="detail-panel"]') return stubPanel;
      return origQS(sel);
    };
    await wb._handleDelegatedClick({
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'toggle-detail-expand' : null) }) },
    });
    assert.equal(renderDetailCallsDuringExpand, 0, 'toggle-detail-expand must mutate panel in place without full detail re-render');
    assert.equal(panelExpandedAttr, 'true');
    assert.equal(expandBtnPressed, 'true');
    assert.equal(expandBtnText, '还原');
    assert.equal(resizerRemoved, true);
    await wb._handleDelegatedClick({
      target: { closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'toggle-detail-expand' : null) }) },
    });
    assert.equal(renderDetailCallsDuringExpand, 0, 'Restoring expanded detail must also mutate panel in place');
    assert.equal(panelExpandedAttr, 'false');
    assert.equal(expandBtnText, '展开');
    assert.equal(resizerInserted, true);

    // (b) transition-status passes stable [data-region="transition-trigger"] (not detached option) as triggerEl to submitIssueUpdate
    let capturedTriggerEl = null;
    const origSubmitUpdate = wb.submitIssueUpdate.bind(wb);
    wb.submitIssueUpdate = async (_id, _patch, trig) => {
      capturedTriggerEl = trig;
    };
    const stableTransTrigger = { id: 'stable-transition-trigger', setAttribute: () => {} };
    fakeMount.querySelector = (sel) => {
      if (sel === '[data-region="transition-trigger"]') return stableTransTrigger;
      return origQS(sel);
    };
    wb.state.openMenuId = 'transition';
    const detachedOption = {
      getAttribute: (k) =>
        k === 'data-action' ? 'transition-status' : k === 'data-issue-id' ? '201' : k === 'data-status-id' ? '2' : null,
    };
    await wb._handleDelegatedClick({ target: { closest: () => detachedOption } });
    assert.equal(capturedTriggerEl, stableTransTrigger, 'transition-status must pass stable transition-trigger to submitIssueUpdate');
    assert.equal(wb.state.openMenuId, null, 'transition-status must close menu-transition before update');
    wb.submitIssueUpdate = origSubmitUpdate;
    wb._renderDetailRegion = origRenderDetailRegion;

    // (c) keyboard ArrowRight steps from clamped width and closes open menu-transition
    wb.state.openMenuId = 'transition';
    wb.state.detailWidthPx = 2000; // larger than fallback max 1400
    wb._handleDelegatedKeyDown({
      key: 'ArrowRight',
      preventDefault: () => {},
      target: { getAttribute: (k) => (k === 'data-role' ? 'detail-resizer' : null) },
    });
    assert.equal(wb.state.detailWidthPx, 1360, 'ArrowRight must step down from clamped width (1400 -> 1360)');
    assert.equal(wb.state.openMenuId, null, 'Keyboard resize must close open menu-transition');
    fakeMount.querySelector = origQS;

    // reset-filters: 0 network on kanban local filter, 1 network in hierarchy when loadedIncludeClosed=true
    wb.state.trackerFilter = 1;
    wb.state.searchQuery = 'Bug';
    assert.equal(wb._hasActiveFilters(), true);
    const callsBeforeKanbanReset = listCalls.length;
    await wb._handleDelegatedClick({
      target: {
        closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'reset-filters' : null) }),
      },
    });
    assert.equal(listCalls.length, callsBeforeKanbanReset, 'Resetting local kanban filters must make 0 network calls');
    assert.equal(wb._hasActiveFilters(), false);

    // Hierarchy mode with statusFilterMode='all' (loadedIncludeClosed=true) -> reset-filters MUST reload with includeClosed=false!
    wb.state.viewMode = 'hierarchy';
    wb.state.statusFilterMode = 'all';
    await wb.reloadIssues();
    assert.equal(wb.state.loadedIncludeClosed, true);
    const callsBeforeHierReset = listCalls.length;
    await wb._handleDelegatedClick({
      target: {
        closest: () => ({ getAttribute: (k) => (k === 'data-action' ? 'reset-filters' : null) }),
      },
    });
    assert.equal(listCalls.length, callsBeforeHierReset + 1, 'Resetting hierarchy loaded with closed issues must trigger reload');
    assert.equal(listCalls[listCalls.length - 1].includeClosed, false);

    wb.dispose();
    assert.equal(mountListeners.get('pointerdown')?.size, 0, 'dispose() must remove pointerdown listener');
  });

  await t.test('T-33: v0.1.8 plugin updater, ctx.credentials 4-tier priority & auto-migration, watched/reported scopes, and activity-digest self-filter + 45s cache', async () => {
    const { normalizePluginConfig, tryReadLiveConfig } = await import('../src/config.js');
    const {
      applyPluginUpdate,
      checkForUpdate,
      validateUpdateManifest,
    } = await import('../src/adapters/plugin-updater.js');
    const { RedmineClient } = await import('../src/adapters/redmine-client.js');
    const { DomainGuardrailService } = await import('../src/domain/guardrail-service.js');

    // 1. Plugin updater manifest validation & check/apply semantics
    const validManifest = {
      schema: 1,
      name: 'dsh-redmine',
      version: '0.1.9',
      tag: 'v0.1.9',
      commit: 'f'.repeat(40),
      path: '',
      engines: { dsh: '>=0.3.0-rc.1 <0.3.1-0' },
      repository: 'https://github.com/catwithoutear/dsh-redmine',
      publishedAt: '2026-12-22T08:00:00.000Z',
      notes: 'Release v0.1.9',
    };
    const parsedManifest = validateUpdateManifest(validManifest);
    assert.equal(parsedManifest.version, '0.1.9');
    assert.throws(
      () => validateUpdateManifest({ ...validManifest, repository: 'https://evil.example/catwithoutear/dsh-redmine' }),
      /受信任仓库不匹配/
    );
    assert.throws(() => validateUpdateManifest({ ...validManifest, commit: 'not-a-sha' }), /40 位小写 SHA/);

    const mockFetchManifest = async () =>
      new Response(JSON.stringify(validManifest), { status: 200, headers: { 'Content-Type': 'application/json' } });

    // Non-git (file:*.tgz) bundle -> canSelfUpdate: false, autoUpdateReason: 'not-git'
    const nonGitCheck = await checkForUpdate({
      currentVersion: '0.1.8',
      manifestUrl: 'https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/updates/dsh-redmine.json',
      fetchImpl: mockFetchManifest,
      pluginManager: {
        listBundles: async () => [{ name: 'dsh-redmine', update: undefined, source: 'file:/tmp/a.tgz' }],
        updateBundle: async () => ({ result: { application: 'applied' } }),
      },
    });
    assert.equal(nonGitCheck.updateAvailable, true);
    assert.equal(nonGitCheck.canSelfUpdate, false);
    assert.equal(nonGitCheck.autoUpdateReason, 'not-git');

    // Git bundle -> canSelfUpdate: true + expectedVersion TOCTOU guard + updateBundle call
    const appliedSpecs = [];
    const gitPm = {
      listBundles: async () => [
        {
          name: 'dsh-redmine',
          update: 'git',
          source: `git+https://github.com/catwithoutear/dsh-redmine.git#${'a'.repeat(40)}`,
        },
      ],
      updateBundle: async (pkgName, ver, opts) => {
        appliedSpecs.push({ pkgName, ver, spec: opts.spec });
        return { step: 'apply', result: { application: 'applied' } };
      },
    };
    const gitCheck = await checkForUpdate({
      currentVersion: '0.1.8',
      fetchImpl: mockFetchManifest,
      pluginManager: gitPm,
    });
    assert.equal(gitCheck.canSelfUpdate, true);
    await assert.rejects(
      () =>
        applyPluginUpdate({
          currentVersion: '0.1.8',
          expectedVersion: '0.1.8-wrong',
          fetchImpl: mockFetchManifest,
          pluginManager: gitPm,
        }),
      /期望 0\.1\.8-wrong/
    );
    const applyRes = await applyPluginUpdate({
      currentVersion: '0.1.8',
      expectedVersion: '0.1.9',
      fetchImpl: mockFetchManifest,
      pluginManager: gitPm,
    });
    assert.equal(applyRes.updated, true);
    assert.equal(appliedSpecs.length, 1);
    assert.equal(appliedSpecs[0].spec, `git+https://github.com/catwithoutear/dsh-redmine.git#${'f'.repeat(40)}`);

    // 1b. Security hardening regressions (R1 Blocker 3): empty expectedVersion, redirect SSRF downgrade, empty source / subpath mismatch
    await assert.rejects(
      () =>
        applyPluginUpdate({
          currentVersion: '0.1.8',
          expectedVersion: '',
          fetchImpl: mockFetchManifest,
          pluginManager: gitPm,
        }),
      (err) => err?.code === 'UPDATE_VERSION_REQUIRED' && err?.statusCode === 400
    );
    await assert.rejects(
      () =>
        checkForUpdate({
          currentVersion: '0.1.8',
          fetchImpl: async () =>
            new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' } }),
          pluginManager: gitPm,
        }),
      /拒绝不安全的更新清单重定向/
    );
    await assert.rejects(
      () =>
        checkForUpdate({
          currentVersion: '0.1.8',
          fetchImpl: async () =>
            new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1:8080/internal-admin' } }),
          pluginManager: gitPm,
        }),
      /禁止从 HTTPS 降级到 HTTP/
    );
    const missingSourceCheck = await checkForUpdate({
      currentVersion: '0.1.8',
      fetchImpl: mockFetchManifest,
      pluginManager: {
        listBundles: async () => [{ name: 'dsh-redmine', update: 'git', source: '' }],
        updateBundle: async () => ({ result: { application: 'applied' } }),
      },
    });
    assert.equal(missingSourceCheck.canSelfUpdate, false);
    assert.equal(missingSourceCheck.autoUpdateReason, 'origin-mismatch');
    const subpathMismatchCheck = await checkForUpdate({
      currentVersion: '0.1.8',
      fetchImpl: mockFetchManifest,
      pluginManager: {
        listBundles: async () => [
          {
            name: 'dsh-redmine',
            update: 'git',
            source: `git+https://github.com/catwithoutear/dsh-redmine.git#${'a'.repeat(40)}&path:packages/evil`,
          },
        ],
        updateBundle: async () => ({ result: { application: 'applied' } }),
      },
    });
    assert.equal(subpathMismatchCheck.canSelfUpdate, false);
    assert.equal(subpathMismatchCheck.autoUpdateReason, 'origin-mismatch');

    // 2. 4-tier credential priority & fingerprint isolation for UI/notification prefs
    const prevEnv = process.env.REDMINE_API_KEY;
    try {
      process.env.REDMINE_API_KEY = 'env_key_t33';
      const c1 = normalizePluginConfig(
        { apiKey: 'legacy_key', baseUrl: 'https://redmine.example.com/redmine/' },
        { resolvedCredential: { recordKey: 'cred_record_key', refKey: 'cred_ref_key' } }
      );
      assert.equal(c1.apiKey, 'cred_record_key');
      assert.equal(c1.configSource, 'credentials');

      const c2 = normalizePluginConfig(
        { apiKey: '', baseUrl: 'https://redmine.example.com/redmine/' },
        { resolvedCredential: { recordKey: '', refKey: 'cred_ref_key' } }
      );
      assert.equal(c2.apiKey, 'cred_ref_key');
      assert.equal(c2.configSource, 'credentials-ref');

      const fpA = tryReadLiveConfig({
        apiKey: 'k1',
        autoRefreshMinutes: 5,
        desktopNotifications: false,
        theme: 'auto',
      }).fingerprint;
      const fpB = tryReadLiveConfig({
        apiKey: 'k1',
        autoRefreshMinutes: 15,
        desktopNotifications: true,
        theme: 'dark',
      }).fingerprint;
      assert.equal(fpA, fpB, 'Changing theme/autoRefreshMinutes/desktopNotifications must NOT change runtime fingerprint');
    } finally {
      if (prevEnv !== undefined) process.env.REDMINE_API_KEY = prevEnv;
      else delete process.env.REDMINE_API_KEY;
    }

    // 3. watched & reported scopes query upstream watcher_id=me / author_id=me and preserve author DTO + activity-digest self-filter & 45s cache
    const seenUrls = [];
    let digestIssueCalls = 0;
    let fakeNow = Date.parse('2026-12-22T08:00:00Z');
    const client = new RedmineClient(
      normalizePluginConfig({ baseUrl: 'http://127.0.0.1:19995/redmine/', apiKey: 'secret_t33', defaultProjectId: 13, defaultProjectKey: 'demo-proj' }),
      {
        nowFn: () => fakeNow,
        fetchImpl: async (url) => {
          const s = String(url);
          seenUrls.push(s);
          const u = new URL(s);
          const j = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
          if (u.pathname.endsWith('/users/current.json')) return j({ user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } });
          if (u.pathname.endsWith('/time_entries.json')) return j({ time_entries: [], total_count: 0 });
          if (u.pathname.endsWith('/issue_statuses.json')) return j({ issue_statuses: [{ id: 2, name: 'In Progress', is_closed: false }] });
          if (u.pathname.endsWith('/issues.json')) {
            if (u.searchParams.has('updated_on')) digestIssueCalls += 1;
            const issues = [
              {
                id: 881,
                project: { id: 13 },
                tracker: { id: 1, name: 'Bug' },
                status: { id: 2, name: 'In Progress' },
                author: { id: 7, name: '张工' },
                assigned_to: { id: 9, name: '李测' },
                subject: '我报告的单据',
                updated_on: '2026-12-22T07:55:00Z',
                custom_fields: [],
              },
              {
                id: 882,
                project: { id: 13 },
                tracker: { id: 6, name: 'Task' },
                status: { id: 2, name: 'In Progress' },
                author: { id: 9, name: '李测' },
                assigned_to: { id: 7, name: '张工' },
                subject: '同事评论过的单据',
                updated_on: '2026-12-22T07:58:00Z',
                custom_fields: [],
              },
            ];
            return j({ issues, total_count: issues.length, offset: 0, limit: 100 });
          }
          if (u.pathname.endsWith('/issues/881.json')) {
            return j({
              issue: {
                id: 881,
                journals: [{ id: 1, user: { id: 7, name: '张工' }, notes: '我自己刚改的', details: [] }],
              },
            });
          }
          if (u.pathname.endsWith('/issues/882.json')) {
            return j({
              issue: {
                id: 882,
                journals: [{ id: 2, user: { id: 9, name: '李测' }, notes: '请复核', details: [] }],
              },
            });
          }
          return j({});
        },
      }
    );

    const svc = new DomainGuardrailService({ client, codec: new TextileMacroCodec(), nowFn: () => fakeNow });
    const watchedRes = await svc.listIssues({ scope: 'watched', includeClosed: true });
    assert.ok(seenUrls.some((u) => u.includes('watcher_id=me')), 'watched scope must send watcher_id=me');
    assert.equal(watchedRes.issues[0].author?.isMe, true);
    await svc.listIssues({ scope: 'reported', includeClosed: true });
    assert.ok(seenUrls.some((u) => u.includes('author_id=me')), 'reported scope must send author_id=me');

    const d1 = await svc.getActivityDigest({ since: '2026-12-22T07:00:00Z' });
    assert.deepEqual(d1.items.map((x) => x.id), [882], 'Digest must drop self-authored #881 and keep colleague #882');
    assert.equal(d1.items[0].actorName, '李测');
    assert.equal(d1.items[0].summaryKind, 'comment');
    const callsAfterFirst = digestIssueCalls;
    const d2 = await svc.getActivityDigest({ since: '2026-12-22T07:00:00Z' });
    assert.equal(digestIssueCalls, callsAfterFirst, '45s server cache must coalesce repeated digest calls');
    assert.equal(d2.items.length, 1);

    // 4. Cordis apply() auto-migrates legacy apiKey into ctx.credentials and hot-reloads on credentials/record-updated
    const plugin = await import('../src/index.js');
    const credRecords = new Map();
    const eventListeners = new Map();
    const mockCreds = {
      readRecord: async (k) => credRecords.get(k) || null,
      modifyRecord: async (k, fn) => {
        const next = await fn(credRecords.get(k) || null);
        credRecords.set(k, next);
        return next;
      },
      deleteRecord: async (k) => {
        credRecords.delete(k);
      },
      resolve: async () => undefined,
    };
    const mockCtx = {
      get: (svcName) => (svcName === 'credentials' ? mockCreds : undefined),
      on: (ev, fn) => {
        eventListeners.set(ev, fn);
        return () => eventListeners.delete(ev);
      },
      effect: () => () => {},
      inject: () => () => {},
    };
    await plugin.apply(mockCtx, { apiKey: { get: () => 'legacy_migrate_key_123' }, baseUrl: { get: () => 'https://redmine.example.com/redmine/' } });
    assert.deepEqual(
      credRecords.get('dsh-redmine/default'),
      { kind: 'api-key', key: 'legacy_migrate_key_123' },
      'apply() must auto-migrate legacy volatile apiKey into ctx.credentials record dsh-redmine/default'
    );

    // 5. Major 4 regression: getActivityDigest throws when all 3 role queries fail (no false-empty 45s cache)
    const failingClient = new RedmineClient(
      normalizePluginConfig({ baseUrl: 'http://127.0.0.1:19994/redmine/', apiKey: 'secret_t33_fail', defaultProjectId: 13, defaultProjectKey: 'demo-proj' }),
      {
        nowFn: () => fakeNow,
        fetchImpl: async (url) => {
          const u = new URL(String(url));
          if (u.pathname.endsWith('/users/current.json')) {
            return new Response(JSON.stringify({ user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response('Upstream outage', { status: 502 });
        },
      }
    );
    const failSvc = new DomainGuardrailService({ client: failingClient, codec: new TextileMacroCodec(), nowFn: () => fakeNow });
    await assert.rejects(() => failSvc.getActivityDigest({ since: '2026-12-22T07:00:00Z' }), /502|上游/);
    assert.equal(failSvc._activityDigestCache.size, 0, 'All-failed activity digest must NOT populate 45s cache');

    // 6. Blocker 1 & 2 regression: GET /api/redmine/credentials + PUT validation returns 400 + pre-buffered req.body + secret scrubbing
    const routeList = [];
    const scrubCreds = {
      readRecord: async () => null,
      modifyRecord: async () => {
        throw new Error('Write failure leaked SUPER_SECRET_KEY_XYZ987');
      },
      deleteRecord: async () => {},
      resolve: async () => undefined,
    };
    const httpCtx = {
      get: (svcName) => (svcName === 'credentials' ? scrubCreds : undefined),
      on: () => () => {},
      effect: () => () => {},
      inject: (deps, cb) => {
        if (deps.includes('webServer')) {
          cb({
            webServer: {
              register: (spec) => {
                routeList.push(spec);
                return () => {};
              },
            },
            effect: (fn) => fn(),
          });
        }
        return () => {};
      },
    };
    await plugin.apply(httpCtx, { apiKey: { get: () => '' }, baseUrl: { get: () => 'https://redmine.example.com/redmine/' } });
    const callRoute = async (method, urlPath, bodyObj = undefined) => {
      let code = 0;
      const chunks = [];
      const req = {
        method,
        url: urlPath,
        headers: {
          host: '127.0.0.1:3000',
          ...(method !== 'GET' ? { 'x-dsh-redmine-client': '1', origin: 'http://127.0.0.1:3000' } : {}),
        },
        socket: { remoteAddress: '127.0.0.1' },
        dshAuthenticated: true,
        ...(bodyObj !== undefined ? { body: bodyObj } : {}),
      };
      const res = {
        writableEnded: false,
        setHeader() {},
        writeHead(c) { code = c; },
        end(buf) {
          if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
          this.writableEnded = true;
        },
      };
      await routeList[0].handler(req, res, { id: 'peer' });
      const text = Buffer.concat(chunks).toString('utf8');
      return { statusCode: code, text, json: JSON.parse(text) };
    };
    const statusRes = await callRoute('GET', '/api/redmine/credentials');
    assert.equal(statusRes.statusCode, 200, 'GET /api/redmine/credentials must return 200 even when unconfigured');
    assert.equal(statusRes.json.credentialStorage.writable, true);

    const invalidRes = await callRoute('PUT', '/api/redmine/credentials', { apiKey: 'bad key with spaces' });
    assert.equal(invalidRes.statusCode, 400, 'Invalid apiKey must return 400 DomainValidationError (not 500)');
    assert.equal(invalidRes.json.code, 'INVALID_API_KEY');

    const leakRes = await callRoute('PUT', '/api/redmine/credentials', { apiKey: 'SUPER_SECRET_KEY_XYZ987' });
    assert.equal(leakRes.statusCode, 500);
    assert.equal(leakRes.text.includes('SUPER_SECRET_KEY_XYZ987'), false, 'Submitted API key must be scrubbed from error response');
  });

  await t.test('T-34: v0.2.0 RedmineForgeBridge multi-source GitLab MR resolution, 60s findByHead cache, 4-state degradation, and track-mr route', async () => {
    const {
      RedmineForgeBridge,
      extractGitlabMrUrls,
      extractRedmineIssueIdsFromText,
      normalizeGitlabMrUrl,
    } = await import('../src/adapters/forge-bridge.js');

    // 1. URL extraction, canonicalization, and credential rejection
    assert.equal(normalizeGitlabMrUrl('https://user:pass@gitlab.example.com/a/b/-/merge_requests/1'), null);
    assert.equal(
      normalizeGitlabMrUrl('https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420/diffs?view=inline).')?.url,
      'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420'
    );
    const extracted = extractGitlabMrUrls(
      'See https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420/commits and https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420.'
    );
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].iid, 420);
    assert.deepEqual(extractRedmineIssueIdsFromText('fix(#135054): align with #135055'), [135054, 135055]);

    // 2. Multi-source resolution (url + session + branch findByHead) + deduplication + 60s cache
    let findByHeadCalls = 0;
    let fakeNow = Date.parse('2026-12-22T09:00:00Z');
    const repo = { forge: 'gitlab', host: 'gitlab.example.com', owner: 'demo-app', name: 'demo-proj' };
    const trackedCalls = [];
    const mockForge = {
      readiness: async (target, signal) => {
        if (!(signal instanceof AbortSignal)) throw new TypeError('readiness requires AbortSignal');
        if (!target || typeof target.host !== 'string' || !target.host) throw new TypeError('readiness requires host');
        return { state: 'ready' };
      },
      repositoryFromRemote: (remote) => (remote.includes('gitlab.example.com') ? repo : undefined),
      changeRequestFromUrl: (url) => {
        const m = /merge_requests\/(\d+)/.exec(url);
        return m ? { repository: repo, number: Number(m[1]) } : undefined;
      },
      changeRequestUrl: (ref) => `https://${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}/-/merge_requests/${ref.number}`,
      findByHead: async (_r, branch, signal) => {
        if (!(signal instanceof AbortSignal)) throw new TypeError('findByHead requires AbortSignal');
        findByHeadCalls += 1;
        if (branch === 'feat/cnware-fix') {
          return [{ repository: repo, number: 421 }];
        }
        return [];
      },
      latest: (ref) => {
        if (ref.number === 420) {
          return {
            ref,
            url: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420',
            title: 'fix(#135054): unmount dedup pool',
            state: 'open',
            draft: false,
            headBranch: 'feat/cnware-fix',
            baseBranch: 'main',
            mergeability: 'mergeable',
            mergeReady: true,
            checksRollup: 'success',
            reviewDecision: 'approved',
            unresolvedThreads: 0,
            updatedAt: '2026-12-22T08:50:00Z',
          };
        }
        if (ref.number === 421) {
          return {
            snapshot: {
              ref,
              url: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/421',
              title: 'Draft: follow-up test for #135054',
              state: 'open',
              draft: true,
              headBranch: 'feat/cnware-fix',
              baseBranch: 'main',
              checksRollup: 'pending',
              reviewDecision: 'review-required',
              unresolvedThreads: 2,
            },
          };
        }
        return undefined;
      },
    };
    const mockForgeSession = {
      changeRequests: () => [
        {
          url: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420',
          ref: { repository: repo, number: 420 },
          // Exact DSH 0.3.0-rc.4 SessionChangeRequest shape (`update.snapshot`)
          update: { key: 'gitlab:420', fetchedAt: '2026-12-22T08:50:00Z', snapshot: { title: 'fix(#135054): unmount dedup pool', state: 'open', headBranch: 'feat/cnware-fix' } },
        },
      ],
      track: (_session, url) => {
        trackedCalls.push(url);
      },
    };

    const bridge = new RedmineForgeBridge({
      getForge: () => mockForge,
      getForgeSession: () => mockForgeSession,
      nowFn: () => fakeNow,
      readOriginRemoteFn: async () => 'git@gitlab.example.com:demo-app/demo-proj.git',
    });

    const sampleDetail = {
      id: 135054,
      customFields: { branch: 'feat/cnware-fix' },
      rawDescriptionTextile: 'MR: https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420/diffs',
      journals: [],
    };
    const r1 = await bridge.resolveLinkedMergeRequests({
      issueDetail: sampleDetail,
      session: { id: 's-1' },
      workspaceRoot: '/tmp/ws',
    });
    assert.equal(r1.forgeState, 'ready');
    assert.equal(r1.items.length, 2);
    assert.equal(r1.items[0].iid, 420, 'Session-tracked MR must sort first');
    assert.deepEqual(r1.items[0].sources.sort(), ['session', 'url']);
    assert.equal(r1.items[0].trackedInSession, true);
    assert.equal(r1.items[0].checksRollup, 'success');
    assert.equal(r1.items[1].iid, 421, 'Branch-matched MR must be discovered via findByHead');
    assert.equal(r1.items[1].draft, true);
    assert.equal(r1.items[1].unresolvedThreads, 2);
    assert.equal(findByHeadCalls, 1);

    // Repeat within 60s -> hits cache!
    fakeNow += 30_000;
    await bridge.resolveLinkedMergeRequests({ issueDetail: sampleDetail, session: { id: 's-1' }, workspaceRoot: '/tmp/ws' });
    assert.equal(findByHeadCalls, 1, 'findByHead must be cached for 60s');

    // Protected branch (main) must skip findByHead
    await bridge.resolveLinkedMergeRequests({
      issueDetail: { id: 135054, customFields: { branch: 'main' }, rawDescriptionTextile: '', journals: [] },
      session: { id: 's-1' },
      workspaceRoot: '/tmp/ws',
    });
    assert.equal(findByHeadCalls, 1, 'Protected branch main must NOT call findByHead');

    // 3. Degradation states: disabled, unauthenticated (glab < 1.122.0 hint), and throwing forge
    const disabledBridge = new RedmineForgeBridge({ getForge: () => undefined, getForgeSession: () => undefined });
    const disabledRes = await disabledBridge.resolveLinkedMergeRequests({ issueDetail: sampleDetail });
    assert.equal(disabledRes.forgeState, 'disabled');
    assert.equal(disabledRes.items.length, 1, 'URL-extracted MR must still appear when forge is disabled');
    assert.equal(disabledRes.items[0].canOpenInForge, false);

    const unauthBridge = new RedmineForgeBridge({
      getForge: () => ({
        readiness: async () => ({ state: 'unauthenticated', signIn: { command: 'glab auth login' } }),
        repositoryFromRemote: () => repo,
      }),
      readOriginRemoteFn: async () => 'https://gitlab.example.com/demo-app/demo-proj.git',
    });
    const unauthRes = await unauthBridge.resolveLinkedMergeRequests({ issueDetail: sampleDetail });
    assert.equal(unauthRes.forgeState, 'unauthenticated');
    assert.ok(unauthRes.forgeHint.includes('1.122.0'), 'Unauthenticated hint must remind glab < 1.122.0 hosts config');
    assert.ok(unauthRes.forgeHint.includes('glab auth login'));

    // 3b. DSH 0.3.0-rc.4 regressions (Stage 3 R1): `unavailable` -> degraded (not tool-missing), empty host skips readiness,
    //     sync watch disposal + `{ brief }` + `{ failure }` fast short-circuit, and malformed defaultGitlabRepoUrl non-fatal
    const unavailBridge = new RedmineForgeBridge({
      getForge: () => ({
        readiness: async (target, signal) => {
          assert.ok(signal instanceof AbortSignal);
          assert.equal(target.host, 'gitlab.example.com');
          return { state: 'unavailable', message: 'forge-gitlab does not serve gitlab.example.com' };
        },
        repositoryFromRemote: () => repo,
      }),
      readOriginRemoteFn: async () => 'https://gitlab.example.com/demo-app/demo-proj.git',
    });
    const unavailRes = await unavailBridge.resolveLinkedMergeRequests({ issueDetail: sampleDetail });
    assert.equal(unavailRes.forgeState, 'degraded', 'unavailable must map to degraded, not tool-missing');
    assert.ok(unavailRes.forgeHint.includes('does not serve gitlab.example.com'));

    let emptyHostReadinessCalls = 0;
    const noHostBridge = new RedmineForgeBridge({
      getForge: () => ({
        readiness: async () => {
          emptyHostReadinessCalls += 1;
          return { state: 'ready' };
        },
      }),
      readOriginRemoteFn: async () => '',
    });
    const noHostRes = await noHostBridge.resolveLinkedMergeRequests({
      issueDetail: { id: 999, customFields: {}, rawDescriptionTextile: '', journals: [] },
    });
    assert.equal(emptyHostReadinessCalls, 0, 'Empty hostHint must skip forge.readiness');
    assert.equal(noHostRes.forgeState, 'none');

    let syncDisposed = 0;
    const watchBridge = new RedmineForgeBridge({
      getForge: () => ({
        readiness: async () => ({ state: 'ready' }),
        changeRequestFromUrl: () => ({ repository: repo, number: 500 }),
        changeRequestUrl: () => 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/500',
        latest: () => undefined,
        watch: (_ref, cb) => {
          cb({ key: 'k', fetchedAt: '2026-12-22T09:00:00Z', brief: { state: 'merged', title: 'Sync brief MR', checksRollup: 'success' } });
          return () => { syncDisposed += 1; };
        },
      }),
    });
    const watchRes = await watchBridge.resolveLinkedMergeRequests({
      issueDetail: { id: 500, customFields: {}, rawDescriptionTextile: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/500', journals: [] },
    });
    assert.equal(syncDisposed, 1, 'Synchronous watch settlement must still invoke returned disposer');
    assert.equal(watchRes.items[0].state, 'merged');
    assert.equal(watchRes.items[0].title, 'Sync brief MR');

    const t0Fail = Date.now();
    const failWatchBridge = new RedmineForgeBridge({
      getForge: () => ({
        readiness: async () => ({ state: 'ready' }),
        changeRequestFromUrl: () => ({ repository: repo, number: 501 }),
        changeRequestUrl: () => 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/501',
        latest: () => undefined,
        watch: (_ref, cb) => {
          queueMicrotask(() => cb({ key: 'k', fetchedAt: '2026-12-22T09:00:00Z', failure: { message: 'boom' } }));
          return () => {};
        },
      }),
    });
    const failWatchRes = await failWatchBridge.resolveLinkedMergeRequests({
      issueDetail: { id: 501, customFields: {}, rawDescriptionTextile: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/501', journals: [] },
    });
    assert.ok(Date.now() - t0Fail < 500, 'Failure update must short-circuit hydration immediately');
    assert.equal(failWatchRes.items[0].state, null);

    const { normalizePluginConfig } = await import('../src/config.js');
    const badRepoCfg = normalizePluginConfig({ baseUrl: 'https://redmine.example.com/', apiKey: 'k_valid', defaultGitlabRepoUrl: 'not a valid url' });
    assert.equal(badRepoCfg.defaultGitlabRepoUrl, '', 'Malformed optional defaultGitlabRepoUrl must be ignored, not crash runtime');
    const sshRepoCfg = normalizePluginConfig({ baseUrl: 'https://redmine.example.com/', apiKey: 'k_valid', defaultGitlabRepoUrl: 'git@gitlab.example.com:demo-app/demo-proj.git' });
    assert.equal(sshRepoCfg.defaultGitlabRepoUrl, 'git@gitlab.example.com:demo-app/demo-proj.git');

    // 4. trackMergeRequestInSession validation & execution
    await assert.rejects(
      () => bridge.trackMergeRequestInSession({ session: { id: 's-1' }, url: 'javascript:alert(1)' }),
      (err) => err?.code === 'INVALID_MR_URL' && err?.statusCode === 400
    );
    const tracked = await bridge.trackMergeRequestInSession({
      session: { id: 's-1' },
      url: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/421/diffs',
    });
    assert.equal(tracked.tracked, true);
    assert.equal(tracked.iid, 421);
    assert.deepEqual(trackedCalls, ['https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/421']);
  });

  await t.test('T-35: write CSRF matrix allows client-header proof for LAN/proxy/app carriers while keeping Host, Origin, Sec-Fetch-Site, and duplicate-header fences strict', async () => {
    const guard = new RouteSecurityGuard();
    const baseReq = (headers, method = 'POST', extra = {}) => ({
      method,
      socket: { remoteAddress: '127.0.0.1', encrypted: false },
      headers: { host: 'localhost:3000', ...headers },
      ...extra,
    });

    // 1. Loopback Host + missing Origin + missing Sec-Fetch-Site + X-DSH-Redmine-Client: 1 => allow
    for (const writeMethod of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      await guard.assertAuthorized(baseReq({ 'x-dsh-redmine-client': '1' }, writeMethod));
    }
    await guard.assertAuthorized(baseReq({ 'X-DSH-Redmine-Client': '1' }));
    // Sec-Fetch-Site: none with no Origin still requires the client header
    await guard.assertAuthorized(baseReq({ 'sec-fetch-site': 'none', 'x-dsh-redmine-client': '1' }));
    // Same-origin Origin or Sec-Fetch-Site alone is already a valid same-origin proof
    await guard.assertAuthorized(baseReq({ origin: 'http://localhost:3000' }));
    await guard.assertAuthorized(baseReq({ 'sec-fetch-site': 'same-origin' }));
    await guard.assertAuthorized(baseReq({ host: '[::1]:3000', 'x-dsh-redmine-client': '1' }));
    await guard.assertAuthorized(baseReq({ host: '[::1]:3000', origin: 'http://[::1]:3000' }));
    await guard.assertAuthorized(baseReq({ host: 'localhost:80', origin: 'http://localhost' }));

    // 2. Missing Origin + missing Sec-Fetch-Site + missing X-DSH-Redmine-Client => 403
    await assert.rejects(
      () => guard.assertAuthorized(baseReq({})),
      (err) =>
        err.statusCode === 403 &&
        err.code === 'CSRF_REJECTED' &&
        err.message.includes('Origin') &&
        err.message.includes('Sec-Fetch-Site') &&
        err.message.includes('X-DSH-Redmine-Client')
    );
    await assert.rejects(
      () => guard.assertAuthorized(baseReq({ 'sec-fetch-site': 'none' })),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );

    // 3. Sec-Fetch-Site other than same-origin/none => unconditional 403 even with marker + matching Origin
    for (const sfs of ['cross-site', 'same-site', 'cross-site, same-origin']) {
      await assert.rejects(
        () =>
          guard.assertAuthorized(
            baseReq({
              origin: 'http://localhost:3000',
              'sec-fetch-site': sfs,
              'x-dsh-redmine-client': '1',
            })
          ),
        (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
      );
    }

    // 4. Mismatched / invalid / credential-bearing / non-HTTP / path-bearing Origin => 403 even with marker
    for (const badOrigin of [
      'http://evil.example',
      'http://localhost:3001',
      'https://localhost:3000',
      'null',
      '',
      'not-a-url',
      'http:localhost:3000',
      'http:///localhost:3000',
      'http://localhost:3000/',
      'http://localhost:3000/.',
      'http://localhost:3000#',
      'http://localhost:3000?x=1',
      'ftp://localhost:3000',
      'http://user:pass@localhost:3000',
      'http://localhost:3000/path',
    ]) {
      await assert.rejects(
        () => guard.assertAuthorized(baseReq({ origin: badOrigin, 'x-dsh-redmine-client': '1' })),
        (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
      );
    }

    // HTTPS reverse proxy terminating TLS -> local HTTP: matching Host + X-Forwarded-Proto: https is accepted
    const proxyGuard = new RouteSecurityGuard({ allowedHostnames: ['redmine.example.com'] });
    const proxyReq = (extraHeaders = {}) => ({
      method: 'POST',
      socket: { remoteAddress: '127.0.0.1', encrypted: false },
      headers: {
        host: 'redmine.example.com',
        origin: 'https://redmine.example.com',
        'x-forwarded-proto': 'https',
        'x-dsh-redmine-client': '1',
        ...extraHeaders,
      },
    });
    await proxyGuard.assertAuthorized(proxyReq());
    await assert.rejects(
      () =>
        new RouteSecurityGuard({ allowedHostnames: ['redmine.example.com'] }).assertAuthorized(
          proxyReq({ 'x-forwarded-proto': '' })
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED',
      'Cross-scheme Origin without X-Forwarded-Proto must remain rejected'
    );
    await assert.rejects(
      () =>
        new RouteSecurityGuard({
          allowedHostnames: ['redmine.example.com'],
          trustForwardedProto: false,
        }).assertAuthorized(proxyReq()),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );
    await assert.rejects(
      () => proxyGuard.assertAuthorized(proxyReq({ origin: 'https://evil.example' })),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );
    await assert.rejects(
      () => proxyGuard.assertAuthorized(proxyReq({ origin: 'http://redmine.example.com' })),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED',
      'Protocol downgrade/mismatch against X-Forwarded-Proto: https must be rejected'
    );

    // 5. Illegal / non-loopback Host (DNS rebinding) => 403 even with client marker
    for (const badHost of [
      'evil.example',
      '192.168.1.20:3000',
      'localhost:',
      '[::1]:',
      'localhost:99999',
      'localhost:3000:4000',
    ]) {
      await assert.rejects(
        () => guard.assertAuthorized(baseReq({ host: badHost, 'x-dsh-redmine-client': '1' })),
        (err) => err.statusCode === 403 && err.code === 'FORBIDDEN_HOST'
      );
    }
    await assert.rejects(
      () => guard.assertAuthorized(baseReq({ host: ['localhost:3000', 'localhost:3000'], 'x-dsh-redmine-client': '1' })),
      (err) => err.statusCode === 400 && err.code === 'INVALID_HOST'
    );

    // 6. Array duplicate or non-'1' client marker without same-origin proof => 403
    for (const badMarker of [['1', '1'], ['1'], '0', 'true', 'yes']) {
      await assert.rejects(
        () => guard.assertAuthorized(baseReq({ 'x-dsh-redmine-client': badMarker })),
        (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
      );
    }
    await assert.rejects(
      () =>
        guard.assertAuthorized(
          baseReq({
            origin: ['http://localhost:3000', 'http://localhost:3000'],
            'x-dsh-redmine-client': '1',
          })
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );
    await assert.rejects(
      () =>
        guard.assertAuthorized(
          baseReq({
            origin: 'http://localhost:3000',
            Origin: 'http://localhost:3000',
          })
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );
    await assert.rejects(
      () =>
        guard.assertAuthorized(
          baseReq({
            'sec-fetch-site': ['same-origin', 'same-origin'],
            'x-dsh-redmine-client': '1',
          })
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );

    // Real Node HTTP requests expose duplicates through req.rawHeaders (headers keeps only the first/joined value)
    const withRawHeaders = (rawHeaders, headers = {}) => baseReq(headers, 'POST', { rawHeaders });
    await assert.rejects(
      () => guard.assertAuthorized(withRawHeaders(['Host', 'localhost:3000', 'Host', 'evil.example'], { 'x-dsh-redmine-client': '1' })),
      (err) => err.statusCode === 400 && err.code === 'INVALID_HOST'
    );
    await assert.rejects(
      () =>
        guard.assertAuthorized(
          withRawHeaders(
            ['Origin', 'http://localhost:3000', 'Origin', 'http://evil.example'],
            { origin: 'http://localhost:3000' }
          )
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );
    await assert.rejects(
      () =>
        guard.assertAuthorized(
          withRawHeaders(
            ['Sec-Fetch-Site', 'same-origin', 'Sec-Fetch-Site', 'cross-site'],
            { 'sec-fetch-site': 'same-origin' }
          )
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );
    await assert.rejects(
      () =>
        guard.assertAuthorized(
          withRawHeaders(
            ['X-DSH-Redmine-Client', '1', 'X-DSH-Redmine-Client', '1'],
            { origin: 'http://localhost:3000' }
          )
        ),
      (err) => err.statusCode === 403 && err.code === 'CSRF_REJECTED'
    );

    // Frontend write-header audit: every browser write call sends X-DSH-Redmine-Client: 1,
    // JSON bodies send Content-Type: application/json, and binary uploads use octet-stream.
    const { RedmineWorkbenchApiClient } = await import('../web/core/api-client.js');
    const calls = [];
    const client = new RedmineWorkbenchApiClient({
      basePrefix: '/api/redmine',
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    const writeCases = [
      ['updateIssue', () => client.updateIssue(159724, { statusId: 2 }), 'PUT', 'application/json'],
      ['createTestSubissue', () => client.createTestSubissue(159724, { subject: 'T' }), 'POST', 'application/json'],
      ['saveTriageNote', () => client.saveTriageNote(159724, { contentMd: 'x' }), 'PUT', 'application/json'],
      ['uploadBinary', () => client.uploadBinary('a.txt', new Uint8Array([1])), 'POST', 'application/octet-stream'],
      ['previewMarkdown', () => client.previewMarkdown('x'), 'POST', 'application/json'],
      ['commitTimesheet', () => client.commitTimesheet({ entries: [] }), 'POST', 'application/json'],
      ['updateSessionBinding', () => client.updateSessionBinding('s1', { expectedRev: 1 }), 'PUT', 'application/json'],
      ['saveCredentials', () => client.saveCredentials('k'), 'PUT', 'application/json'],
      ['clearCredentials', () => client.clearCredentials(), 'DELETE', undefined],
      ['applyPluginUpdate', () => client.applyPluginUpdate({ expectedVersion: '0' }), 'POST', 'application/json'],
      [
        'trackSessionMr',
        () => client.trackSessionMr('s1', 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/1'),
        'POST',
        'application/json',
      ],
    ];
    for (const [name, invoke, expectedMethod, expectedType] of writeCases) {
      await invoke();
      const { init } = calls[calls.length - 1];
      assert.equal(init.method, expectedMethod, name);
      assert.equal(init.headers['X-DSH-Redmine-Client'], '1', `${name} must carry X-DSH-Redmine-Client: 1`);
      if (expectedType) {
        assert.equal(init.headers['Content-Type'], expectedType, name);
      }
    }
    await client.getBootstrap();
    assert.equal(calls[calls.length - 1].init.headers['X-DSH-Redmine-Client'], undefined);
    // Caller headers must never shadow or duplicate the mandatory write marker / JSON content type.
    await client._request('/shadow', {
      method: 'POST',
      jsonBody: { a: 1 },
      headers: { 'x-dsh-redmine-client': '0', 'Content-Type': 'text/plain', 'X-Extra': 'keep' },
    });
    const shadowHeaders = calls[calls.length - 1].init.headers;
    assert.equal(shadowHeaders['X-DSH-Redmine-Client'], '1');
    assert.equal(shadowHeaders['Content-Type'], 'application/json');
    assert.equal(shadowHeaders['X-Extra'], 'keep');
    assert.equal(
      Object.keys(shadowHeaders).some(
        (k) => k !== 'X-DSH-Redmine-Client' && k.toLowerCase() === 'x-dsh-redmine-client'
      ),
      false
    );

    // Static audit: no direct network write primitives outside web/core/api-client.js
    const { fileURLToPath } = await import('node:url');
    const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const webFiles = (await fs.readdir(path.join(rootDir, 'web'), { recursive: true })).filter((f) =>
      /\.(?:js|html)$/.test(f)
    );
    for (const rel of webFiles) {
      const src = await fs.readFile(path.join(rootDir, 'web', rel), 'utf8');
      if (rel.endsWith('core/api-client.js')) {
        assert.ok(src.includes("'X-DSH-Redmine-Client': '1'"), 'api-client must inject the write CSRF marker');
        continue;
      }
      assert.equal(
        /\bfetch\s*\(|XMLHttpRequest|sendBeacon/.test(src),
        false,
        `Unexpected direct network call in web/${rel}`
      );
    }
    const clientEntry = await fs.readFile(path.join(rootDir, 'src/client-entry.js'), 'utf8');
    assert.equal(
      /\bfetch\s*\(|XMLHttpRequest|sendBeacon/.test(clientEntry),
      false,
      'client-entry must use RedmineWorkbenchApiClient for all writes'
    );
  });
});
