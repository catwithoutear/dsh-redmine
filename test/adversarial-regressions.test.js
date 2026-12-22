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
});
