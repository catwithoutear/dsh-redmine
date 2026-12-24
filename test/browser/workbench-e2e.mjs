#!/usr/bin/env node
/**
 * test/browser/workbench-e2e.mjs
 *
 * Full-stack real-Chromium E2E suite for `dsh-redmine` (zero npm dependencies, driven by `agent-browser` CLI):
 *   1. Starts a real loopback mock Redmine HTTP server (`GET/PUT/POST` issues, statuses, versions, time_entries).
 *   2. Mounts `dsh-redmine` strictly via `plugin.apply(strictCordisCtx, volatileConfig)` — NOT bypassing Cordis —
 *      enforcing Cordis v4 proxy throw semantics (`without inject`, `in inactive context`, `effect()`-only disposal).
 *   3. Verifies a full hot-reload lifecycle (`apply` #1 -> live API check -> `effect()` dispose -> 0 leaked routes/tools/projections -> `apply` #2).
 *   4. Exercises ALL 36 `data-action` controls across `web/views/workbench.js` and `web/views/companion-bar.js`
 *      in real headless Chromium across both standalone `/redmine-workbench/` and DSH `.rm-dsh-host-frame` embedded shell.
 *   5. Enforces a static action-coverage gate: scans `web/views/*.js` for every `data-action="..."` and FAILS if any action was not exercised.
 *
 * Usage:
 *   npm run test:e2e
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as redminePlugin from '../../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

const STATUSES = [
  { id: 1, name: 'New', is_closed: false },
  { id: 2, name: 'In progress', is_closed: false },
  { id: 3, name: 'Resolved', is_closed: false },
  { id: 11, name: 'Testable', is_closed: false },
  { id: 12, name: 'Verified', is_closed: false },
  { id: 13, name: 'Mergable', is_closed: false },
  { id: 17, name: 'On hold', is_closed: false },
  { id: 5, name: 'Closed', is_closed: true },
];

function shanghaiToday() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function collectJsFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

function collectDeclaredDataActions() {
  const files = [
    ...collectJsFilesRecursive(path.join(ROOT, 'web/views')),
    path.join(ROOT, 'src/adapters/textile-macro-codec.js'),
    path.join(ROOT, 'src/adapters/markdown-renderer.js'),
  ];
  const actions = new Set();
  const re = /data-action="([^"]+)"/g;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = re.exec(src)) !== null) {
      actions.add(m[1]);
    }
  }
  return actions;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function startMockRedmineServer() {
  const today = shanghaiToday();
  const state = {
    failNextDetailOnce: false,
    simulateDriftedBranchField: false,
    nextTimeEntryId: 9001,
    timeEntries: [
      {
        id: 8001,
        project: { id: 13, name: 'DemoApp' },
        issue: { id: 160000 },
        user: { id: 7, name: '张工' },
        activity: { id: 27, name: '后端编码' },
        hours: 1.0,
        comments: '已有分段工时基线',
        spent_on: today,
      },
    ],
  };

  // 220 issues across all 8 statuses:
  // 65 New (triggers >50 load-more-column), 15 On hold, 20 In progress, 15 Resolved,
  // 15 Testable, 15 Verified, 15 Mergable (total 160 active -> triggers >100 load-more-list), 60 Closed
  const issues = Array.from({ length: 220 }, (_, i) => {
    const id = 160000 + i;
    const st =
      i < 65
        ? STATUSES[0]
        : i < 80
          ? STATUSES[6]
          : i < 100
            ? STATUSES[1]
            : i < 115
              ? STATUSES[2]
              : i < 130
                ? STATUSES[3]
                : i < 145
                  ? STATUSES[4]
                  : i < 160
                    ? STATUSES[5]
                    : STATUSES[7];
    const isChild = id === 160001 || id === 160002;
    return {
      id,
      project: { id: 13, name: 'DemoApp' },
      tracker: i % 4 === 0 ? { id: 1, name: 'Bug' } : { id: 6, name: 'Task' },
      status: { id: st.id, name: st.name },
      priority: { id: 2, name: 'Normal' },
      author: { id: 7, name: '张工' },
      assigned_to: { id: 7, name: '张工' },
      fixed_version: { id: 101 + (i % 4), name: `DemoApp 8.0-Sprint${1 + (i % 4)}` },
      parent: isChild ? { id: 160000 } : null,
      children:
        id === 160000
          ? [
              { id: 160001, tracker: { id: 6, name: 'Task' }, subject: 'E2E 子任务 #160001' },
              { id: 160002, tracker: { id: 6, name: 'Task' }, subject: 'E2E 子任务 #160002' },
            ]
          : [],
      subject: isChild ? `E2E 子任务 #${id}` : `E2E 全动作单据 #${id} (${st.name})`,
      description:
        id === 160000
          ? [
              '* *Bug 现象概述* ：重删池即时恢复后副本管理页卸载异常',
              '* *预期结果* ：显示为卸载状态',
              '* *实际结果* ：副本管理页仍显示“挂载”状态',
              '',
              'h2. 二、日志&截图',
              '复现截图如下：',
              '!{width: 1550px}.clipboard-e2e.png!',
              '',
              '|_. 模块 |_. 状态 |',
              '| CNware | %{color:red}error% |',
              '',
              '{{collapse(排查日志)',
              '@state: "error"@',
              '}}',
            ].join('\n')
          : id === 160003
            ? [
                '## Markdown E2E Heading',
                '',
                '- [x] Verified **Markdown** task with [Safe Link](https://redmine.example.com/)',
                '- [ ] Pending check <script>alert(1)</script> [Blocked](javascript:alert(2))',
              ].join('\n')
            : `单据 #${id} 的正文描述内容。`,
      spent_hours: 1.0,
      total_spent_hours: 2.0,
      updated_on: '2026-12-22T02:00:00Z',
      custom_fields: [
        { id: 56, name: '分支名称', multiple: false, value: `feat/e2e-${id}` },
        { id: 90, name: '实际完成时间', multiple: false, value: '' },
        { id: 106, name: '指派给(多人)', multiple: true, value: [] },
        { id: 137, name: '解决方法/原因', multiple: false, value: '' },
      ],
      relations: [],
      journals: [
        {
          id: 5000 + i,
          user: { id: 7, name: '张工' },
          notes:
            id === 160000
              ? '初始排查记录，关联 MR: https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420'
              : '初始排查记录',
          created_on: '2026-12-22T01:00:00Z',
          details: [],
        },
      ],
      attachments:
        id === 160000
          ? [
              {
                id: 7701,
                filename: 'clipboard-e2e.png',
                filesize: 68,
                content_type: 'image/png',
                created_on: '2026-12-22T01:30:00Z',
                author: { id: 7, name: '张工' },
              },
            ]
          : [],
      allowed_statuses: STATUSES.map((s) => ({ id: s.id, name: s.name })),
    };
  });

  const versions = Array.from({ length: 8 }, (_, i) => ({
    id: 101 + i,
    name: `DemoApp 8.0-Sprint${i + 1}`,
    status: i < 4 ? 'open' : 'closed',
    due_date: '2026-12-31',
  }));

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(obj === null ? undefined : JSON.stringify(obj));
    };

    try {
      if (req.method === 'GET' && u.pathname === '/redmine/users/current.json') {
        return send(200, { user: { id: 7, login: 'dev', firstname: '工', lastname: '张' } });
      }
      if (req.method === 'GET' && u.pathname === '/redmine/projects.json') {
        return send(200, {
          projects: [
            { id: 13, identifier: 'demo-proj', name: 'DemoApp' },
            { id: 99, identifier: 'other-proj', name: 'OtherApp' },
          ],
          total_count: 2,
        });
      }
      if (req.method === 'GET' && u.pathname === '/redmine/projects/13/versions.json') {
        return send(200, { versions, total_count: versions.length });
      }
      if (req.method === 'GET' && (u.pathname === '/redmine/projects/99/versions.json' || u.pathname === '/redmine/projects/other-proj/versions.json')) {
        return send(200, { versions: [{ id: 299, name: 'OtherApp v1.0', status: 'open' }], total_count: 1 });
      }
      if (req.method === 'GET' && (u.pathname === '/redmine/projects/99.json' || u.pathname === '/redmine/projects/other-proj.json')) {
        return send(200, {
          project: {
            id: 99,
            identifier: 'other-proj',
            name: 'OtherApp',
            trackers: [{ id: 7, name: 'Support' }],
            time_entry_activities: [],
            enabled_modules: [{ name: 'issue_tracking' }], // NO time_tracking!
            issue_custom_fields: [],
          },
        });
      }
      if (req.method === 'GET' && (u.pathname === '/redmine/projects/demo-proj.json' || u.pathname === '/redmine/projects/13.json')) {
        return send(200, {
          project: {
            id: 13,
            identifier: 'demo-proj',
            name: 'DemoApp',
            trackers: [
              { id: 6, name: 'Task' },
              { id: 1, name: 'Bug' },
            ],
            time_entry_activities: [
              { id: 27, name: '后端编码' },
              { id: 34, name: '技术预研' },
              { id: 17, name: '测试执行' },
            ],
            enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }, { name: 'wiki' }],
            issue_custom_fields: [
              { id: 56, name: state.simulateDriftedBranchField ? 'Drifted Branch Column' : '分支名称' },
              { id: 90, name: '实际完成日期' },
              { id: 106, name: '指派给(多人)' },
              { id: 137, name: '进度说明' },
              { id: 146, name: 'Reopened 原因 ' },
            ],
          },
        });
      }
      if (req.method === 'GET' && u.pathname === '/redmine/issue_statuses.json') {
        return send(200, { issue_statuses: STATUSES });
      }
      if (req.method === 'GET' && u.pathname === '/redmine/time_entries.json') {
        return send(200, {
          time_entries: state.timeEntries,
          total_count: state.timeEntries.length,
          offset: 0,
          limit: 100,
        });
      }
      if (req.method === 'POST' && u.pathname === '/redmine/time_entries.json') {
        const body = await readJsonBody(req);
        const te = body.time_entry || {};
        const created = {
          id: state.nextTimeEntryId++,
          project: { id: 13, name: 'DemoApp' },
          issue: { id: Number(te.issue_id) },
          user: { id: 7, name: '张工' },
          activity: { id: Number(te.activity_id || 27), name: '后端编码' },
          hours: Number(te.hours || 1),
          comments: String(te.comments || ''),
          spent_on: String(te.spent_on || today),
        };
        state.timeEntries.push(created);
        return send(201, { time_entry: created });
      }
      if (req.method === 'GET' && u.pathname === '/redmine/issues.json') {
        const projectFilter = u.searchParams.get('project_id');
        if (projectFilter === '99' || projectFilter === 'other-proj') {
          const otherIssues = [
            {
              id: 299001,
              project: { id: 99, name: 'OtherApp' },
              tracker: { id: 7, name: 'Support' },
              status: { id: 1, name: 'New' },
              priority: { id: 2, name: 'Normal' },
              author: { id: 7, name: '张工' },
              assigned_to: { id: 7, name: '张工' },
              fixed_version: { id: 299, name: 'OtherApp v1.0' },
              parent: null,
              children: [],
              subject: 'E2E 跨项目单据 #299001 (OtherApp)',
              description: 'OtherApp 项目独立单据正文。',
              spent_hours: 0,
              total_spent_hours: 0,
              updated_on: '2026-12-24T01:00:00Z',
              custom_fields: [],
              relations: [],
              journals: [],
              attachments: [],
            },
          ];
          return send(200, { issues: otherIssues, total_count: 1, offset: 0, limit: 100 });
        }
        let list = issues;
        const issueIdFilter = u.searchParams.get('issue_id');
        if (issueIdFilter) {
          const wanted = new Set(issueIdFilter.split(',').map(Number));
          list = list.filter((x) => wanted.has(x.id));
        } else {
          if (u.searchParams.get('status_id') === 'open') {
            list = list.filter((x) => x.status.id !== 5);
          }
          const fv = u.searchParams.get('fixed_version_id');
          if (fv) list = list.filter((x) => x.fixed_version?.id === Number(fv));
        }
        const limit = Number(u.searchParams.get('limit') || 100);
        const offset = Number(u.searchParams.get('offset') || 0);
        return send(200, {
          issues: list.slice(offset, offset + limit),
          total_count: list.length,
          offset,
          limit,
        });
      }
      const detailMatch = /^\/redmine\/issues\/(\d+)\.json$/.exec(u.pathname);
      if (detailMatch && req.method === 'GET') {
        if (state.failNextDetailOnce) {
          state.failNextDetailOnce = false;
          return send(500, { errors: ['Simulated transient 500 for retry-detail test'] });
        }
        const target = issues.find((x) => x.id === Number(detailMatch[1])) || issues[0];
        return send(200, { issue: target });
      }
      if (detailMatch && req.method === 'PUT') {
        const target = issues.find((x) => x.id === Number(detailMatch[1]));
        if (!target) return send(404, { errors: ['Not found'] });
        const body = await readJsonBody(req);
        const patch = body.issue || {};
        const cfMap = new Map((target.custom_fields || []).map((c) => [Number(c.id), c.value]));
        if (Array.isArray(patch.custom_fields)) {
          for (const cf of patch.custom_fields) {
            cfMap.set(Number(cf.id), cf.value);
          }
        }
        // Real demo-proj 422 simulation when resolving (#3) without cf_90 or cf_137
        if (Number(patch.status_id) === 3) {
          const errs = [];
          if (!String(cfMap.get(90) || '').trim()) errs.push('实际完成时间 cannot be blank');
          if (!String(cfMap.get(137) || '').trim()) errs.push('解决方法/原因 cannot be blank');
          if (errs.length > 0) {
            return send(422, { errors: errs });
          }
        }
        if (patch.status_id) {
          const foundSt = STATUSES.find((s) => s.id === Number(patch.status_id));
          if (foundSt) target.status = { id: foundSt.id, name: foundSt.name };
        }
        if (Array.isArray(patch.custom_fields)) {
          for (const cf of patch.custom_fields) {
            const existing = target.custom_fields.find((x) => Number(x.id) === Number(cf.id));
            if (existing) existing.value = cf.value;
          }
        }
        if (patch.notes) {
          target.journals.push({
            id: 90000 + target.journals.length,
            user: { id: 7, name: '张工' },
            notes: String(patch.notes),
            created_on: new Date().toISOString(),
            details: [],
          });
        }
        target.updated_on = new Date(Date.now() + 1000).toISOString();
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === 'GET' && u.pathname === '/redmine/attachments/7701.json') {
        const port = server.address().port;
        return send(200, {
          attachment: {
            id: 7701,
            filename: 'clipboard-e2e.png',
            filesize: 68,
            content_type: 'image/png',
            content_url: `http://127.0.0.1:${port}/redmine/attachments/download/7701/clipboard-e2e.png`,
          },
        });
      }
      if (req.method === 'GET' && u.pathname === '/redmine/attachments/download/7701/clipboard-e2e.png') {
        const png1x1 = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64'
        );
        res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': String(png1x1.length) });
        res.end(png1x1);
        return;
      }
      return send(200, {});
    } catch (err) {
      return send(500, { errors: [err?.message || String(err)] });
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        state,
        baseUrl: `http://127.0.0.1:${addr.port}/redmine/`,
      });
    });
  });
}

/**
 * Strict Cordis v4 host simulator:
 * - Enforces `effect()`-driven disposal (`on('dispose')` is intentionally a no-op).
 * - Throws Cordis v4 errors on direct property access to uninjected or inactive services.
 * - Tracks registered `webServer` routes, `tools`, and `sessionProjections` disposals.
 */
function createStrictCordisHost({ activeSessions }) {
  const registeredRoutes = [];
  const registeredTools = [];
  let projectionDisposedCount = 0;

  const trackedMrUrls = [];
  const mockRepo = { forge: 'gitlab', host: 'gitlab.example.com', owner: 'demo-app', name: 'demo-proj' };

  const services = {
    agents: {
      get: (sid) => activeSessions.get(sid),
    },
    workingDirectory: {
      get: (agent) => agent?.workspaceRoot || null,
    },
    forge: {
      readiness: async () => ({ state: 'ready' }),
      repositoryFromRemote: () => mockRepo,
      changeRequestFromUrl: (url) => {
        const m = /merge_requests\/(\d+)/.exec(String(url || ''));
        return m ? { repository: mockRepo, number: Number(m[1]) } : undefined;
      },
      changeRequestUrl: (ref) =>
        `https://${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}/-/merge_requests/${ref.number}`,
      findByHead: async () => [],
      latest: (ref) =>
        ref?.number === 420
          ? {
              ref,
              url: 'https://gitlab.example.com/demo-app/demo-proj/-/merge_requests/420',
              title: 'fix(#160000): E2E linked GitLab MR',
              state: 'open',
              draft: false,
              headBranch: 'feat/e2e-160000',
              baseBranch: 'main',
              checksRollup: 'success',
              reviewDecision: 'approved',
              unresolvedThreads: 0,
            }
          : undefined,
    },
    forgeSession: {
      changeRequests: () => [],
      track: (_session, url) => {
        trackedMrUrls.push(url);
      },
    },
    settings: {
      configure: () => () => {},
    },
    sessionProjections: {
      register: async () => ({
        dispose: () => {
          projectionDisposedCount += 1;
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

  async function mountPlugin(volatileConfig) {
    let disposed = false;
    const effectCleanups = [];

    const makeCtx = (injectedNames = []) => {
      const injectedSet = new Set(injectedNames);
      const base = {
        fiber: { id: Math.random() },
        get: (name) => (disposed ? undefined : services[name]),
        effect: (fn) => {
          const out = fn();
          if (out && typeof out.then === 'function') {
            out.then((cleanup) => {
              if (typeof cleanup === 'function') effectCleanups.push(cleanup);
            });
          } else if (typeof out === 'function') {
            effectCleanups.push(out);
          }
          return () => {};
        },
        inject: (deps, cb) => {
          const scope = makeCtx(deps);
          cb(scope);
          return () => {};
        },
        on: () => () => {}, // Cordis v4 has no 'dispose' event; intentionally no-op!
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

    const rootCtx = makeCtx(Array.isArray(redminePlugin.inject) ? redminePlugin.inject : Object.keys(redminePlugin.inject || {}));
    await redminePlugin.apply(rootCtx, volatileConfig);
    await new Promise((r) => setTimeout(r, 20));

    return {
      async dispose() {
        disposed = true;
        for (const fn of effectCleanups.reverse()) {
          await fn();
        }
      },
    };
  }

  return {
    registeredRoutes,
    registeredTools,
    getProjectionDisposedCount: () => projectionDisposedCount,
    mountPlugin,
  };
}

function buildEmbeddedShellHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DSH Embedded Frame E2E</title>
  <link rel="stylesheet" href="/redmine-workbench/styles/tokens.css" />
  <style>
    body { margin: 0; height: 100vh; overflow: hidden; }
    .rm-dsh-host-frame {
      height: 100vh;
      max-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .rm-dsh-host-frame .rm-root { height: 100%; min-height: 0; overflow: hidden; }
  </style>
</head>
<body>
  <div class="rm-dsh-host-frame">
    <div id="e2e-companion" style="flex-shrink:0"></div>
    <div id="e2e-workbench" style="flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden"></div>
  </div>
  <script type="module">
    import { RedmineWorkbenchApiClient } from '/redmine-workbench/core/api-client.js';
    import { RedmineWorkbenchView } from '/redmine-workbench/views/workbench.js';
    import { RedmineCompanionBar } from '/redmine-workbench/views/companion-bar.js';

    window.__e2eSettingsClicks = 0;
    window.__e2eOpenedMrs = [];
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('sessionId') || null;
    const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
    const workbench = new RedmineWorkbenchView({
      mountEl: document.getElementById('e2e-workbench'),
      apiClient,
      sessionId,
      onOpenSettings: () => { window.__e2eSettingsClicks += 1; },
      onSelectProject: async ({ id, identifier }) => {
        const res = await fetch('/__e2e/select-project', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, identifier }),
        });
        if (!res.ok) throw new Error('select-project failed');
      },
      onOpenForgeMr: (url, opts) => { window.__e2eOpenedMrs.push({ url, ...(opts || {}) }); },
    });
    window.__e2eWorkbench = workbench;
    if (sessionId) {
      const companion = new RedmineCompanionBar({
        mountEl: document.getElementById('e2e-companion'),
        apiClient,
        sessionId,
        onStageTimesheetEntry: (entry) => workbench.stageTimesheetEntry(entry),
        onOpenIssueInWorkbench: (issueId) => workbench.openIssueDetail(issueId),
        onNotify: (msg) => {
          workbench.state.bannerMessage = msg;
          workbench.render();
        },
      });
      window.__e2eCompanion = companion;
      companion.init().catch(console.error);
    }
    workbench.init().catch(console.error);
  </script>
</body>
</html>`;
}

function runAgentBrowser(args, { allowNonZero = false, timeoutMs = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('agent-browser', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new Error(`agent-browser ${args.join(' ')} timed out after ${timeoutMs}ms\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0 && !allowNonZero) {
        reject(new Error(`agent-browser ${args.join(' ')} failed (exit ${code}):\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

async function evalJson(expr) {
  const out = await runAgentBrowser(['eval', expr]);
  return JSON.parse(out);
}

async function main() {
  // Check agent-browser availability early
  try {
    await runAgentBrowser(['--version']);
  } catch {
    throw new Error('`agent-browser` CLI is required for `npm run test:e2e`. Install or add it to PATH.');
  }

  const declaredActions = collectDeclaredDataActions();
  const exercisedActions = new Set();
  const markAction = (name) => {
    assert.ok(declaredActions.has(name), `Attempted to mark undeclared data-action "${name}"`);
    exercisedActions.add(name);
  };

  const prevEnvKey = process.env.REDMINE_API_KEY;
  const prevEnvBase = process.env.REDMINE_BASE_URL;
  delete process.env.REDMINE_API_KEY;
  delete process.env.REDMINE_BASE_URL;

  const mockRedmine = await startMockRedmineServer();
  const activeSessions = new Map([
    ['e2e-active-session', { id: 'e2e-active-session', workspaceRoot: null }],
  ]);
  const cordisHost = createStrictCordisHost({ activeSessions });

  let liveApiKey = 'e2e_secret_api_key_9999';
  let liveProjectId = 13;
  let liveProjectKey = 'demo-proj';
  let liveTextFormatting = 'textile';
  const e2eProfile = {
    schemaVersion: 2,
    name: 'e2e-demo-profile',
    textFormatting: 'textile',
    timezone: 'Asia/Shanghai',
    fieldMapping: {
      branchFieldId: 56,
      multiAssigneeFieldId: 106,
      completionDateFieldId: 90,
      progressNoteFieldId: 137,
      reopenReasonFieldId: 146,
    },
    fieldMeta: [
      { id: 56, expectedName: '分支名称', format: 'string', multiple: false },
      { id: 90, expectedName: '实际完成日期', expectedAliases: ['实际完成时间'], format: 'date', multiple: false },
      { id: 106, expectedName: '指派给(多人)', format: 'user', multiple: true },
      { id: 137, expectedName: '进度说明', expectedAliases: ['解决方法/原因'], format: 'string', multiple: false },
      { id: 146, expectedName: 'Reopened 原因', format: 'string', multiple: false },
    ],
    transitionRequiredFields: [
      { fromStatusIds: [1, 2, 4, 17], toStatusIds: [3, 5], requiredFieldIds: [90, 137] },
      { fromStatusIds: [3, 5], toStatusIds: [1, 2, 4], requiredFieldIds: [146] },
    ],
    subissueTemplates: [],
    containerIssues: [
      { issueId: 157040, title: '技术预研日常池', activityId: 34, activityName: '技术预研', defaultHours: 1.0 },
    ],
  };
  let liveProfile = e2eProfile;
  const volatileConfig = {
    schemaVersion: { get: () => 2 },
    apiKey: { get: () => liveApiKey },
    baseUrl: { get: () => mockRedmine.baseUrl },
    defaultProjectId: { get: () => liveProjectId },
    defaultProjectKey: { get: () => liveProjectKey },
    defaultQaAssigneeId: { get: () => 0 },
    allowInsecureTls: { get: () => false },
    krokiBaseUrl: { get: () => '' },
    textFormatting: { get: () => liveTextFormatting },
    timezone: { get: () => 'Asia/Shanghai' },
    profile: { get: () => liveProfile },
    cacheTtlMs: { get: () => 60000 },
    dailyQuota: { get: () => ({ monToThuHours: 8, fridayHours: 6, weekendHours: 0, quotaOverrides: {} }) },
  };

  const unexpected5xx = [];
  let expected500Budget = 0;

  // Phase 0: Mount #1 -> verify -> Dispose via Cordis v4 effect() ONLY -> verify 0 leaks -> Mount #2 (Hot-Reload!)
  const mount1 = await cordisHost.mountPlugin(volatileConfig);
  assert.equal(cordisHost.registeredRoutes.length, 2, 'Mount #1 must register 2 webServer prefix routes');
  assert.equal(cordisHost.registeredTools.length, 9, 'Mount #1 must register 9 agent tools');

  await mount1.dispose();
  assert.equal(cordisHost.registeredRoutes.length, 0, 'Hot-reload dispose must leak ZERO webServer routes');
  assert.equal(cordisHost.registeredTools.length, 0, 'Hot-reload dispose must leak ZERO agent tools');
  assert.equal(cordisHost.getProjectionDisposedCount(), 1, 'Hot-reload dispose must dispose sessionProjection');

  const mount2 = await cordisHost.mountPlugin(volatileConfig);
  assert.equal(cordisHost.registeredRoutes.length, 2, 'Mount #2 must re-register 2 webServer prefix routes');
  assert.equal(cordisHost.registeredTools.length, 9, 'Mount #2 must re-register 9 agent tools');

  // Start real HTTP host dispatching through cordisHost.registeredRoutes (exact DSH webServer order!)
  const hostServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');

    if (u.pathname === '/__e2e/embedded') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buildEmbeddedShellHtml());
      return;
    }
    if (u.pathname === '/__e2e/select-project' && req.method === 'POST') {
      const body = await readJsonBody(req);
      liveProjectId = Number(body.id || 0);
      liveProjectKey = String(body.identifier || '');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, id: liveProjectId, identifier: liveProjectKey }));
      return;
    }

    // Track unexpected 5xx responses across the entire E2E run
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (statusCode, ...rest) => {
      if (statusCode >= 500) {
        if (expected500Budget > 0) {
          expected500Budget -= 1;
        } else {
          unexpected5xx.push(`${req.method} ${req.url} -> ${statusCode}`);
        }
      }
      return origWriteHead(statusCode, ...rest);
    };

    for (const route of cordisHost.registeredRoutes) {
      if (u.pathname === route.path || u.pathname.startsWith(`${route.path}/`)) {
        await route.handler(req, res, { id: 'e2e-peer' });
        return;
      }
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => hostServer.listen(0, '127.0.0.1', resolve));
  const hostPort = hostServer.address().port;
  const hostOrigin = `http://127.0.0.1:${hostPort}`;

  // Pre-bind #160000 to e2e-active-session so CompanionBar renders bound controls
  const initBindRes = await fetch(`${hostOrigin}/api/redmine/sessions/e2e-active-session/binding`);
  assert.equal(initBindRes.status, 200);
  const initBindJson = await initBindRes.json();
  const bindRes = await fetch(`${hostOrigin}/api/redmine/sessions/e2e-active-session/binding`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-DSH-Redmine-Client': '1',
      Origin: hostOrigin,
    },
    body: JSON.stringify({
      boundIssueId: 160000,
      expectedRev: initBindJson.projection.rev,
    }),
  });
  assert.equal(bindRes.status, 200, 'Pre-binding #160000 for CompanionBar must return 200');
  const bindJson = await bindRes.json();
  assert.equal(bindJson.projection?.boundIssue?.id, 160000, 'Session projection must bind #160000');

  try {
    // Clean any stale browser session
    await runAgentBrowser(['close'], { allowNonZero: true });
    await runAgentBrowser(['set', 'viewport', '1280', '760']);

    // =========================================================================
    // FLOW 0: Zero-Config Standard Redmine Mode (First-Run Project Picker + Onboarding + Markdown)
    // =========================================================================
    liveProjectId = 0;
    liveProjectKey = '';
    liveProfile = null;
    liveTextFormatting = 'auto';
    await runAgentBrowser(['open', `${hostOrigin}/__e2e/embedded?sessionId=idle-unregistered-uuid`]);
    await runAgentBrowser(['wait', '--load', 'networkidle']);
    await runAgentBrowser(['wait', '[data-action="pick-initial-project"][data-project-id="13"]']);
    await runAgentBrowser(['wait', '[data-action="dismiss-onboarding-banner"]']);

    await runAgentBrowser(['click', '[data-action="dismiss-onboarding-banner"]']);
    markAction('dismiss-onboarding-banner');
    await runAgentBrowser(['wait', '80']);
    const onboardingDismissed = await evalJson(`!document.querySelector('[data-role="profile-onboarding-banner"]')`);
    assert.equal(onboardingDismissed, true, 'dismiss-onboarding-banner must hide onboarding banner');

    await runAgentBrowser(['click', '[data-action="pick-initial-project"][data-project-id="13"]']);
    markAction('pick-initial-project');
    await runAgentBrowser(['wait', '[data-issue-card="160003"]']);

    // Open Markdown-formatted issue #160003 under zero-config auto mode and verify CommonMark + XSS safety
    await runAgentBrowser(['click', '[data-issue-card="160003"]']);
    await runAgentBrowser(['wait', '[data-role="detail-panel"] .rm-prose h2.redmine-h2']);
    const mdCheck = await evalJson(`(() => {
      const prose = document.querySelector('[data-role="detail-panel"] .rm-prose');
      return {
        h2Text: prose?.querySelector('h2.redmine-h2')?.textContent?.trim() || '',
        checkedBox: Boolean(prose?.querySelector('input[type="checkbox"][checked]')),
        hasScriptEl: Boolean(prose?.querySelector('script')),
        hasJsHref: Boolean(prose?.querySelector('a[href^="javascript:"]')),
        hasSafeLink: Boolean(prose?.querySelector('a[href="https://redmine.example.com/"]')),
      };
    })()`);
    assert.equal(mdCheck.h2Text, 'Markdown E2E Heading');
    assert.equal(mdCheck.checkedBox, true);
    assert.equal(mdCheck.hasScriptEl, false, 'Markdown renderer must never inject <script>');
    assert.equal(mdCheck.hasJsHref, false, 'Markdown renderer must never allow javascript: href');
    assert.equal(mdCheck.hasSafeLink, true);

    // Switch back to Loaded Custom Profile Mode for FLOW 1-4
    liveProjectId = 13;
    liveProjectKey = 'demo-proj';
    liveProfile = e2eProfile;
    liveTextFormatting = 'textile';

    // =========================================================================
    // FLOW 1: Standalone Workbench — Toolbar Filters, Menus, Keyboard, Resize, Views
    // =========================================================================
    await runAgentBrowser(['open', `${hostOrigin}/redmine-workbench/?sessionId=e2e-active-session`]);
    await runAgentBrowser(['wait', '--load', 'networkidle']);
    await runAgentBrowser(['wait', '[data-issue-card]']);

    // 1.1 Version dropdown: toggle-menu (version), toggle-archived-versions, pick-version (specific -> all)
    await runAgentBrowser(['click', '[data-region="version-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="version"]']);
    markAction('toggle-menu');
    await runAgentBrowser(['click', '[data-action="toggle-archived-versions"]']);
    markAction('toggle-archived-versions');
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="pick-version"][data-version-id="101"]']);
    markAction('pick-version');
    await runAgentBrowser(['wait', '250']);
    // Switch back to all open versions
    await runAgentBrowser(['click', '[data-region="version-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="version"]']);
    await runAgentBrowser(['click', '[data-action="pick-version"][data-version-id="all"]']);
    await runAgentBrowser(['wait', '250']);

    // 1.2 Scope dropdown: toggle-menu (scope) -> set-scope (watched -> reported -> collab -> sole)
    await runAgentBrowser(['click', '[data-region="scope-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="scope"]']);
    await runAgentBrowser(['click', '[data-action="set-scope"][data-scope="watched"]']);
    markAction('set-scope');
    await runAgentBrowser(['wait', '200']);
    const scopeClosedAfterPick = await evalJson(`!document.querySelector('[data-menu-box="scope"]')`);
    assert.equal(scopeClosedAfterPick, true, 'Scope dropdown must close after picking scope');
    await runAgentBrowser(['click', '[data-region="scope-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="scope"]']);
    await runAgentBrowser(['click', '[data-action="set-scope"][data-scope="reported"]']);
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-region="scope-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="scope"]']);
    await runAgentBrowser(['click', '[data-action="set-scope"][data-scope="sole"]']);
    await runAgentBrowser(['wait', '200']);

    // 1.2b Activity digest API & upstream-independent credentials status endpoint
    const digestRes = await fetch(`${hostOrigin}/api/redmine/activity-digest`);
    assert.equal(digestRes.status, 200, 'GET /api/redmine/activity-digest must return 200');
    const credStatusRes = await fetch(`${hostOrigin}/api/redmine/credentials`);
    assert.equal(credStatusRes.status, 200, 'GET /api/redmine/credentials must return 200');
    const credStatusBody = await credStatusRes.json();
    assert.ok(typeof credStatusBody.pluginVersion === 'string' && credStatusBody.pluginVersion.length > 0);
    assert.equal(typeof credStatusBody.credentialStorage?.available, 'boolean');

    // 1.3 Status multi-select dropdown: ArrowDown/Up, set-status-preset, toggle-status-option, window.resize close
    await runAgentBrowser(['click', '[data-region="status-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="status"]']);
    const arrowCheck = await evalJson(`(() => {
      const opts = [...document.querySelectorAll('[data-menu-box="status"] [role="option"]')];
      opts[0].focus();
      opts[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      const downOk = document.activeElement === opts[1];
      opts[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const upOk = document.activeElement === opts[0];
      return { count: opts.length, downOk, upOk };
    })()`);
    assert.equal(arrowCheck.downOk, true, 'ArrowDown must advance focus in status listbox');
    assert.equal(arrowCheck.upOk, true, 'ArrowUp must move focus back in status listbox');

    // Toggle Mergable (#13) after scrolling it into view inside the 300px listbox -> menu MUST stay open!
    await evalJson(`(() => {
      const opt = document.querySelector('[data-action="toggle-status-option"][data-status-id="13"]');
      opt.scrollIntoView({ block: 'nearest' });
      return true;
    })()`);
    await runAgentBrowser(['wait', '60']);
    await runAgentBrowser(['click', '[data-action="toggle-status-option"][data-status-id="13"]']);
    markAction('toggle-status-option');
    await runAgentBrowser(['wait', '120']);
    const afterMergable = await evalJson(`({
      menuStillOpen: Boolean(document.querySelector('[data-menu-box="status"]')),
      cardCount: document.querySelectorAll('[data-issue-card]').length,
    })`);
    assert.equal(afterMergable.menuStillOpen, true, 'Multi-select status toggle must keep dropdown open: ' + JSON.stringify(afterMergable));
    assert.equal(afterMergable.cardCount, 15, 'Filtering Mergable must show 15 cards');

    // Preset 'all' (loads closed) then back to 'active'
    await runAgentBrowser(['click', '[data-action="set-status-preset"][data-preset="all"]']);
    markAction('set-status-preset');
    await runAgentBrowser(['wait', '300']);
    await runAgentBrowser(['click', '[data-region="status-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="status"]']);
    await runAgentBrowser(['click', '[data-action="set-status-preset"][data-preset="active"]']);
    await runAgentBrowser(['wait', '150']);

    // Re-open status menu and test real viewport resize (Finding #1 regression!)
    await runAgentBrowser(['click', '[data-region="status-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="status"]']);
    await runAgentBrowser(['set', 'viewport', '1180', '760']);
    await runAgentBrowser(['wait', '150']);
    const resizedState = await evalJson(`({ open: Boolean(document.querySelector('[data-menu-box="status"]')) })`);
    assert.equal(resizedState.open, false, 'window.resize must dismiss open dropdown cleanly');
    await runAgentBrowser(['set', 'viewport', '1280', '760']);
    await runAgentBrowser(['wait', '150']);

    // 1.4 Tracker dropdown & Reset Filters (verify toolbar no longer contains toggle-theme)
    const hasToolbarThemeBtn = await evalJson(`Boolean(document.querySelector('[data-action="toggle-theme"]'))`);
    assert.equal(hasToolbarThemeBtn, false, 'Workbench toolbar must NOT contain toggle-theme button (moved to Settings)');

    await runAgentBrowser(['click', '[data-region="tracker-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="tracker"]']);
    await runAgentBrowser(['click', '[data-action="set-tracker"][data-tracker="1"]']);
    markAction('set-tracker');
    await runAgentBrowser(['wait', '100']);
    // Reset filters button should now be visible -> click reset-filters to restore defaults!
    await runAgentBrowser(['wait', '[data-action="reset-filters"]']);
    await runAgentBrowser(['click', '[data-action="reset-filters"]']);
    markAction('reset-filters');
    await runAgentBrowser(['wait', '120']);
    const resetBtnHidden = await evalJson(`!document.querySelector('[data-action="reset-filters"]')`);
    assert.equal(resetBtnHidden, true, 'reset-filters button must disappear once filters return to defaults');

    // 1.5 Progressive load-more in Kanban (>50 New cards)
    await runAgentBrowser(['click', '[data-action="load-more-column"][data-column-key="todo"]']);
    markAction('load-more-column');
    await runAgentBrowser(['wait', '100']);

    // 1.6 Search "Mergable" + Enter server query -> verify results preserved -> clear
    await runAgentBrowser(['fill', '[data-role="search-input"]', 'Mergable']);
    await runAgentBrowser(['press', 'Enter']);
    await runAgentBrowser(['wait', '250']);
    const mergableSearchCount = await evalJson(`document.querySelectorAll('[data-issue-card]').length`);
    assert.equal(mergableSearchCount, 15, 'Enter server search for Mergable must return 15 cards');
    await runAgentBrowser(['fill', '[data-role="search-input"]', '']);
    await runAgentBrowser(['press', 'Enter']);
    await runAgentBrowser(['wait', '250']);

    // 1.7 View tabs: list (with load-more-list >100 rows) -> hierarchy (with toggle-tree-node) -> kanban
    await runAgentBrowser(['click', '[data-action="set-view"][data-view="list"]']);
    markAction('set-view');
    await runAgentBrowser(['wait', '150']);
    await runAgentBrowser(['click', '[data-action="load-more-list"]']);
    markAction('load-more-list');
    await runAgentBrowser(['wait', '120']);

    await runAgentBrowser(['click', '[data-action="set-view"][data-view="hierarchy"]']);
    await runAgentBrowser(['wait', '350']);
    await runAgentBrowser(['click', '[data-action="toggle-tree-node"][data-issue-id="160000"]']);
    markAction('toggle-tree-node');
    await runAgentBrowser(['wait', '100']);
    await runAgentBrowser(['click', '[data-action="toggle-tree-node"][data-issue-id="160000"]']);
    await runAgentBrowser(['wait', '100']);

    await runAgentBrowser(['click', '[data-action="set-view"][data-view="kanban"]']);
    await runAgentBrowser(['wait', '200']);

    // 1.8 Multi-project switcher (pick-project -> #99 OtherApp disables time_tracking -> switch back to #13 DemoApp)
    await runAgentBrowser(['wait', '[data-region="project-trigger"]']);
    await runAgentBrowser(['click', '[data-region="project-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="project"]']);
    await runAgentBrowser(['click', '[data-action="pick-project"][data-project-id="99"]']);
    markAction('pick-project');
    await runAgentBrowser(['wait', '[data-issue-card="299001"]']);
    const otherProjCheck = await evalJson(`({
      hasOtherCard: Boolean(document.querySelector('[data-issue-card="299001"]')),
      hasDemoCard: Boolean(document.querySelector('[data-issue-card="160000"]')),
      hasTimesheetBtn: Boolean(document.querySelector('[data-action="open-timesheet-modal"]')),
    })`);
    assert.equal(otherProjCheck.hasOtherCard, true, 'Switching to project #99 must render #299001');
    assert.equal(otherProjCheck.hasDemoCard, false, 'Switching to project #99 must clear project #13 cards');
    assert.equal(otherProjCheck.hasTimesheetBtn, false, 'Project #99 disables time_tracking so toolbar timesheet button must hide');

    // Switch back to project #13 DemoApp and verify timesheet button & #160000 return cleanly
    await runAgentBrowser(['click', '[data-region="project-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="project"]']);
    await runAgentBrowser(['click', '[data-action="pick-project"][data-project-id="13"]']);
    await runAgentBrowser(['wait', '[data-issue-card="160000"]']);
    const backToDemoTs = await evalJson(`Boolean(document.querySelector('[data-action="open-timesheet-modal"]'))`);
    assert.equal(backToDemoTs, true, 'Switching back to project #13 must restore toolbar timesheet button');

    // =========================================================================
    // FLOW 2: Detail Drawer — Error/Retry, Tabs, Triage Note, Comment, 422 Transition Modal
    // =========================================================================
    mockRedmine.state.failNextDetailOnce = true;
    expected500Budget += 1;
    await runAgentBrowser(['click', '[data-issue-card="160000"]']);
    markAction('open-detail');
    await runAgentBrowser(['wait', '[data-action="retry-detail"]']);
    await runAgentBrowser(['click', '[data-action="retry-detail"]']);
    markAction('retry-detail');
    await runAgentBrowser(['wait', '[data-action="switch-detail-tab"]']);

    // Verify full-height right drawer geometry at 1280x760 + real Redmine Textile prose & inline PNG rendering
    const detailRect = await evalJson(`(() => {
      const r = document.querySelector('[data-role="detail-panel"]').getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height), bottom: Math.round(r.bottom) };
    })()`);
    assert.ok(detailRect.width >= 400 && detailRect.height >= 400, `Unexpected detail rect: ${JSON.stringify(detailRect)}`);

    // Poll cleanly until lazy-loaded inline PNG decodes (avoiding fixed-delay flakiness)
    await runAgentBrowser([
      'wait',
      '--fn',
      '(() => { const img = document.querySelector(\'[data-role="detail-panel"] .rm-prose img.redmine-inline-img\'); return Boolean(img && img.complete && img.naturalWidth === 1); })()',
    ]);
    const proseCheck = await evalJson(`(() => {
      const panel = document.querySelector('[data-role="detail-panel"]');
      const prose = panel.querySelector('.rm-prose');
      const strongs = [...prose.querySelectorAll('ul.redmine-ul > li > strong')].map((el) => el.textContent.trim());
      const img = prose.querySelector('img.redmine-inline-img');
      const h2 = prose.querySelector('h2.redmine-h2');
      const collapse = prose.querySelector('details.redmine-collapse');
      const table = prose.querySelector('table.redmine-table');
      const h2Size = h2 ? parseFloat(getComputedStyle(h2).fontSize) : 0;
      return {
        strongs,
        hasRawSyntax: prose.textContent.includes('!{width:') || prose.textContent.includes('预期结果*'),
        imgLoaded: Boolean(img && img.complete && img.naturalWidth === 1),
        imgOverflow: img ? img.getBoundingClientRect().width > panel.getBoundingClientRect().width : true,
        proseOverflow: prose.scrollWidth > prose.clientWidth + 2,
        h2Size,
        hasCollapse: Boolean(collapse),
        hasTable: Boolean(table),
      };
    })()`);
    assert.deepEqual(proseCheck.strongs, ['Bug 现象概述', '预期结果', '实际结果']);
    assert.equal(proseCheck.hasRawSyntax, false, 'Detail prose must not leak raw Textile image syntax or stray *');
    assert.equal(proseCheck.imgLoaded, true, `Inline PNG must decode via /api/redmine/attachments/7701: ${JSON.stringify(proseCheck)}`);
    assert.equal(proseCheck.imgOverflow, false, 'Inline PNG must not overflow detail drawer');
    assert.equal(proseCheck.proseOverflow, false, 'Detail prose must not overflow horizontally');
    assert.ok(proseCheck.h2Size >= 14 && proseCheck.h2Size <= 16.5, `Styled h2 must be ~15px, got ${proseCheck.h2Size}`);
    assert.equal(proseCheck.hasCollapse, true, 'Collapse macro must render <details>');
    assert.equal(proseCheck.hasTable, true, 'Textile table must render <table>');

    // Verify inline image lightbox preview (preview-image -> click image doesn't close -> Esc closes)
    await runAgentBrowser(['click', '[data-role="detail-panel"] [data-action="preview-image"]']);
    markAction('preview-image');
    await runAgentBrowser(['wait', '.rm-modal-lightbox .rm-lightbox-img']);
    const lightboxCheck = await evalJson(`(() => {
      const dialog = document.querySelector('.rm-modal-lightbox[role="dialog"][aria-modal="true"]');
      const img = dialog?.querySelector('img.rm-lightbox-img');
      const dl = dialog?.querySelector('a[download]');
      return {
        hasDialog: Boolean(dialog),
        imgSrc: img?.getAttribute('src') || '',
        hasDownload: Boolean(dl && dl.getAttribute('href') === '/api/redmine/attachments/7701'),
      };
    })()`);
    assert.equal(lightboxCheck.hasDialog, true, 'Image lightbox must render accessible dialog');
    assert.equal(lightboxCheck.imgSrc, '/api/redmine/attachments/7701');
    assert.equal(lightboxCheck.hasDownload, true, 'Image lightbox must include original download link');
    // Clicking the image itself must NOT dismiss the lightbox (backdrop target guard)
    await runAgentBrowser(['click', '.rm-modal-lightbox .rm-lightbox-img']);
    await runAgentBrowser(['wait', '60']);
    const stillOpenAfterImgClick = await evalJson(`Boolean(document.querySelector('.rm-modal-lightbox'))`);
    assert.equal(stillOpenAfterImgClick, true, 'Clicking lightbox image must not close modal');
    await runAgentBrowser(['press', 'Escape']);
    await runAgentBrowser(['wait', '100']);
    const closedAfterEsc = await evalJson(`!document.querySelector('.rm-modal-lightbox')`);
    assert.equal(closedAfterEsc, true, 'Esc must close image lightbox while keeping detail drawer open');

    // Verify detail drawer keyboard resize & pointer drag resize + expand/restore toggle
    const widthBeforeResize = await evalJson(`Math.round(document.querySelector('[data-role="detail-panel"]').getBoundingClientRect().width)`);
    await evalJson(`(() => {
      const r = document.querySelector('[data-role="detail-resizer"]');
      r.focus();
      r.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await runAgentBrowser(['wait', '60']);
    const widthAfterKeyResize = await evalJson(`Math.round(document.querySelector('[data-role="detail-panel"]').getBoundingClientRect().width)`);
    assert.ok(widthAfterKeyResize >= widthBeforeResize + 30, `ArrowLeft on resizer must widen drawer (${widthBeforeResize} -> ${widthAfterKeyResize})`);

    // Expand detail drawer to full workspace width -> verify -> restore
    await runAgentBrowser(['click', '[data-action="toggle-detail-expand"]']);
    markAction('toggle-detail-expand');
    await runAgentBrowser(['wait', '80']);
    const expandedGeom = await evalJson(`(() => {
      const ws = document.querySelector('.rm-workspace').getBoundingClientRect();
      const panel = document.querySelector('[data-role="detail-panel"]');
      const pr = panel.getBoundingClientRect();
      return {
        expandedAttr: panel.getAttribute('data-expanded'),
        widthMatch: Math.abs(pr.width - ws.width) <= 4,
        hasResizer: Boolean(panel.querySelector('[data-role="detail-resizer"]')),
      };
    })()`);
    assert.equal(expandedGeom.expandedAttr, 'true');
    assert.equal(expandedGeom.widthMatch, true, `Expanded detail drawer must span workspace width: ${JSON.stringify(expandedGeom)}`);
    assert.equal(expandedGeom.hasResizer, false, 'Resizer must be hidden while expanded');
    await runAgentBrowser(['click', '[data-action="toggle-detail-expand"]']);
    await runAgentBrowser(['wait', '80']);
    const restoredAttr = await evalJson(`document.querySelector('[data-role="detail-panel"]').getAttribute('data-expanded')`);
    assert.equal(restoredAttr, 'false');

    // Verify prose rendering in explicit light & dark override via setTheme (Settings-driven path)
    await evalJson(`(() => {
      const root = document.querySelector('.rm-root');
      root.setAttribute('data-theme', 'light');
      root.setAttribute('data-theme-override', 'true');
      return true;
    })()`);
    await runAgentBrowser(['wait', '60']);
    const otherThemeOverflow = await evalJson(`(() => {
      const prose = document.querySelector('[data-role="detail-panel"] .rm-prose');
      return prose ? prose.scrollWidth > prose.clientWidth + 2 : true;
    })()`);
    assert.equal(otherThemeOverflow, false, 'Detail prose must not overflow under explicit light theme override');
    await evalJson(`(() => {
      const root = document.querySelector('.rm-root');
      root.setAttribute('data-theme', 'dark');
      root.removeAttribute('data-theme-override');
      return true;
    })()`);
    await runAgentBrowser(['wait', '60']);

    // Switch tabs: comments -> preview-comment -> submit-comment
    await runAgentBrowser(['click', '[data-action="switch-detail-tab"][data-tab="comments"]']);
    markAction('switch-detail-tab');
    await runAgentBrowser(['wait', '[data-role="comment-draft-input"]']);
    await runAgentBrowser(['fill', '[data-role="comment-draft-input"]', 'E2E **格式化** 评论验证']);
    await runAgentBrowser(['click', '[data-action="preview-comment"]']);
    markAction('preview-comment');
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="submit-comment"]']);
    markAction('submit-comment');
    await runAgentBrowser(['wait', '300']);

    // Switch tab: triage -> save-triage-note
    await runAgentBrowser(['click', '[data-action="switch-detail-tab"][data-tab="triage"]']);
    await runAgentBrowser(['wait', '[data-role="triage-note-input"]']);
    await runAgentBrowser(['fill', '[data-role="triage-note-input"]', '## E2E 排查结论\n- 已定位根因']);
    await runAgentBrowser(['click', '[data-action="save-triage-note"]']);
    markAction('save-triage-note');
    await runAgentBrowser(['wait', '250']);

    // Stage issue hour from detail panel
    await runAgentBrowser(['click', '[data-action="stage-issue-hour"]']);
    markAction('stage-issue-hour');
    await runAgentBrowser(['wait', '[data-role="active-modal"]']);
    // Close timesheet modal via close-modal first so we can test 422 transition modal next
    await runAgentBrowser(['click', '[data-action="close-modal"]']);
    markAction('close-modal');
    await runAgentBrowser(['wait', '120']);

    // Transition status to Resolved (#3) via compact `状态流转` dropdown -> verify non-clipped geometry -> triggers 422 missing fields modal
    await runAgentBrowser(['click', '[data-region="transition-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="transition"]']);
    const transBoxGeom = await evalJson(`(() => {
      const panel = document.querySelector('[data-role="detail-panel"]').getBoundingClientRect();
      const menu = document.querySelector('[data-menu-box="transition"]').getBoundingClientRect();
      return {
        panelLeft: Math.round(panel.left),
        panelRight: Math.round(panel.right),
        menuLeft: Math.round(menu.left),
        menuRight: Math.round(menu.right),
        menuWidth: Math.round(menu.width),
        menuHeight: Math.round(menu.height),
      };
    })()`);
    assert.ok(
      transBoxGeom.menuLeft >= transBoxGeom.panelLeft - 2 && transBoxGeom.menuRight <= transBoxGeom.panelRight + 2,
      `Transition dropdown must not clip outside detail panel: ${JSON.stringify(transBoxGeom)}`
    );
    await runAgentBrowser(['click', '[data-action="transition-status"][data-status-id="3"]']);
    markAction('transition-status');
    await runAgentBrowser(['wait', '[data-action="apply-field-suggestion"]']);
    // Apply all suggestion buttons (cf_90 and cf_137) using standard CSS attribute selectors
    const missingKeys = await evalJson(
      `[...document.querySelectorAll('[data-action="apply-field-suggestion"]')].map((el) => el.getAttribute('data-missing-key'))`
    );
    assert.ok(missingKeys.length >= 2, `Expected >=2 field suggestions for Resolved 422, got ${JSON.stringify(missingKeys)}`);
    for (const key of missingKeys) {
      await runAgentBrowser(['click', `[data-action="apply-field-suggestion"][data-missing-key="${key}"]`]);
      await runAgentBrowser(['wait', '60']);
    }
    markAction('apply-field-suggestion');
    await runAgentBrowser(['click', '[data-action="confirm-missing-fields"]']);
    markAction('confirm-missing-fields');
    await runAgentBrowser(['wait', '350']);

    // Close detail drawer via button
    await runAgentBrowser(['click', '[data-role="detail-panel"] [data-action="close-detail"]']);
    markAction('close-detail');
    await runAgentBrowser(['wait', '120']);

    // =========================================================================
    // FLOW 3: CompanionBar (toggle-timer, open-bound, stage-hours) & Timesheet Modal
    // =========================================================================
    await runAgentBrowser(['wait', '[data-action="open-bound"]']);
    await runAgentBrowser(['click', '[data-action="toggle-timer"]']);
    markAction('toggle-timer');
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="toggle-timer"]']);
    await runAgentBrowser(['wait', '200']);

    await runAgentBrowser(['click', '[data-action="open-bound"]']);
    markAction('open-bound');
    await runAgentBrowser(['wait', '[data-role="detail-panel"]']);
    await runAgentBrowser(['press', 'Escape']);
    await runAgentBrowser(['wait', '120']);

    await runAgentBrowser(['click', '[data-action="stage-hours"]']);
    markAction('stage-hours');
    await runAgentBrowser(['wait', '[data-role="active-modal"]']);
    await runAgentBrowser(['click', '[data-action="close-modal"]']);
    await runAgentBrowser(['wait', '100']);

    // Open timesheet modal from toolbar, add preset, edit hours & comment, remove preset, commit (hits duplicate hint -> toggle-force-create -> re-commit!)
    await runAgentBrowser(['click', '[data-action="open-timesheet-modal"]']);
    markAction('open-timesheet-modal');
    await runAgentBrowser(['wait', '[data-action="add-preset-entry"]']);
    const firstPresetId = await evalJson(
      `document.querySelector('[data-action="add-preset-entry"]').getAttribute('data-issue-id')`
    );
    await runAgentBrowser(['click', `[data-action="add-preset-entry"][data-issue-id="${firstPresetId}"]`]);
    markAction('add-preset-entry');
    await runAgentBrowser(['wait', '100']);

    // Edit hours to 1.0 (matching existing today entry #8001 on #160000 to trigger duplicateHint -> toggle-force-create) & comment
    await runAgentBrowser(['fill', '[data-action="edit-staged-hours"][data-index="0"]', '1']);
    await evalJson(`(() => {
      const el = document.querySelector('[data-action="edit-staged-hours"][data-index="0"]');
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
    })()`);
    markAction('edit-staged-hours');

    await runAgentBrowser(['fill', '[data-action="edit-staged-comment"][data-index="0"]', 'E2E 工时说明']);
    markAction('edit-staged-comment');

    // Remove the last staged entry so only #160000 remains (which collides with today's 8001 entry -> reveals toggle-force-create!)
    const removeCount = await evalJson(`document.querySelectorAll('[data-action="remove-staged-entry"]').length`);
    for (let i = removeCount - 1; i >= 1; i -= 1) {
      await runAgentBrowser(['click', `[data-action="remove-staged-entry"][data-index="${i}"]`]);
      await runAgentBrowser(['wait', '80']);
    }
    markAction('remove-staged-entry');

    // First commit -> triggers DUPLICATE_DAY_ENTRY -> renders toggle-force-create checkbox!
    await runAgentBrowser(['click', '[data-action="commit-staged-timesheet"]']);
    markAction('commit-staged-timesheet');
    await runAgentBrowser(['wait', '[data-action="toggle-force-create"]']);
    await runAgentBrowser(['click', '[data-action="toggle-force-create"]']);
    markAction('toggle-force-create');
    await runAgentBrowser(['wait', '80']);
    // Second commit with forceCreate=true -> succeeds!
    await runAgentBrowser(['click', '[data-action="commit-staged-timesheet"]']);
    await runAgentBrowser(['wait', '300']);
    // Close timesheet modal before opening reconcile modal
    await runAgentBrowser(['press', 'Escape']);
    await runAgentBrowser(['wait', '120']);

    // =========================================================================
    // FLOW 3b: v0.2.7 Read-Only Period Timesheet Reconciliation & Weekly Report Export Modal
    // =========================================================================
    await runAgentBrowser(['click', '[data-action="open-reconcile-modal"]']);
    markAction('open-reconcile-modal');
    await runAgentBrowser(['wait', '[data-role="reconcile-summary"]']);
    await runAgentBrowser(['click', '[data-action="reconcile-preset"][data-preset="last_week"]']);
    markAction('reconcile-preset');
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="reconcile-preset"][data-preset="this_week"]']);
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="reconcile-week-start"][data-week-start="0"]']);
    markAction('reconcile-week-start');
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="reconcile-week-start"][data-week-start="1"]']);
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="reconcile-apply-query"]']);
    markAction('reconcile-apply-query');
    await runAgentBrowser(['wait', '200']);

    // Verify custom preset opens date pickers pre-synced to active week (not pinned to a single day) + baseline edit + refresh
    await runAgentBrowser(['click', '[data-action="reconcile-preset"][data-preset="custom"]']);
    await runAgentBrowser(['wait', '[data-role="reconcile-from-input"]']);
    const customSyncCheck = await evalJson(`(() => {
      const fromEl = document.querySelector('[data-role="reconcile-from-input"]');
      const toEl = document.querySelector('[data-role="reconcile-to-input"]');
      return { from: fromEl?.value || '', to: toEl?.value || '' };
    })()`);
    assert.ok(
      customSyncCheck.from && customSyncCheck.to && customSyncCheck.from < customSyncCheck.to,
      `Custom preset date inputs must sync active week range, got: ${JSON.stringify(customSyncCheck)}`
    );
    await runAgentBrowser(['fill', '[data-role="reconcile-baseline-input"]', '6']);
    await runAgentBrowser(['click', '[data-action="reconcile-apply-query"]']);
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['fill', '[data-role="reconcile-baseline-input"]', '']);
    await runAgentBrowser(['click', '[data-action="reconcile-preset"][data-preset="this_week"]']);
    await runAgentBrowser(['wait', '200']);

    await runAgentBrowser(['click', '[data-action="reconcile-tab"][data-tab="projects"]']);
    markAction('reconcile-tab');
    await runAgentBrowser(['wait', '100']);
    await runAgentBrowser(['click', '[data-action="reconcile-tab"][data-tab="issues"]']);
    await runAgentBrowser(['wait', '100']);
    await runAgentBrowser(['click', '[data-action="reconcile-tab"][data-tab="draft"]']);
    await runAgentBrowser(['wait', '[data-role="reconcile-draft-output"]']);
    await runAgentBrowser(['wait', '200']);

    await runAgentBrowser(['click', '[data-action="reconcile-format"][data-format="csv"]']);
    markAction('reconcile-format');
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="reconcile-format"][data-format="json"]']);
    await runAgentBrowser(['wait', '200']);
    await runAgentBrowser(['click', '[data-action="reconcile-format"][data-format="markdown"]']);
    await runAgentBrowser(['wait', '200']);
    const draftContentCheck = await evalJson(`(() => {
      const ta = document.querySelector('[data-role="reconcile-draft-output"]');
      return { hasTitle: Boolean(ta && ta.value.includes('Redmine 周期工时对账与周报草稿')) };
    })()`);
    assert.equal(draftContentCheck.hasTitle, true, 'Reconcile draft textarea must contain Markdown weekly report title');

    await runAgentBrowser(['click', '[data-action="copy-report-draft"]']);
    markAction('copy-report-draft');
    await runAgentBrowser(['wait', '100']);
    await runAgentBrowser(['click', '[data-action="download-report-draft"]']);
    markAction('download-report-draft');
    await runAgentBrowser(['wait', '100']);
    await runAgentBrowser(['press', 'Escape']);
    await runAgentBrowser(['wait', '120']);

    // =========================================================================
    // FLOW 4: DSH Embedded Shell (.rm-dsh-host-frame) + Idle Session + Unconfigured Guide
    // =========================================================================
    // 4.1 Unregistered/idle sessionId on embedded host frame must open detail with 0 errors
    await runAgentBrowser(['open', `${hostOrigin}/__e2e/embedded?sessionId=idle-unregistered-uuid`]);
    await runAgentBrowser(['wait', '--load', 'networkidle']);
    await runAgentBrowser(['wait', '[data-issue-card]']);
    await runAgentBrowser(['click', '[data-issue-card="160000"]']);
    await runAgentBrowser(['wait', '[data-role="detail-panel"]']);
    const embeddedCheck = await evalJson(`(() => {
      const p = document.querySelector('[data-role="detail-panel"]');
      const r = p.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollHeight > window.innerHeight + 2,
        detailWidth: Math.round(r.width),
        detailHeight: Math.round(r.height),
      };
    })()`);
    assert.equal(embeddedCheck.overflow, false, 'DSH embedded host frame must not cause outer viewport scroll');
    assert.ok(embeddedCheck.detailWidth >= 400 && embeddedCheck.detailHeight >= 400);

    // 4.1a Stage 3 Linked GitLab MR card actions on active session (open-forge-mr, open-forge-mr-split, track-forge-mr)
    await runAgentBrowser(['open', `${hostOrigin}/__e2e/embedded?sessionId=e2e-active-session`]);
    await runAgentBrowser(['wait', '--load', 'networkidle']);
    await runAgentBrowser(['wait', '[data-issue-card]']);
    await runAgentBrowser(['click', '[data-issue-card="160000"]']);
    await runAgentBrowser(['wait', '[data-role="linked-mrs-section"]']);
    await runAgentBrowser(['click', '[data-action="open-forge-mr"]']);
    markAction('open-forge-mr');
    await runAgentBrowser(['click', '[data-action="open-forge-mr-split"]']);
    markAction('open-forge-mr-split');
    await runAgentBrowser(['click', '[data-action="track-forge-mr"]']);
    markAction('track-forge-mr');
    await runAgentBrowser(['wait', '150']);
    const mrCheck = await evalJson(`({
      opened: window.__e2eOpenedMrs,
      trackedBadge: document.body.innerText.includes('已关联当前会话'),
    })`);
    assert.equal(mrCheck.opened.length, 2, 'Expected open-forge-mr and open-forge-mr-split callbacks');
    assert.equal(mrCheck.opened[0].preferNewPane, false, 'Default MR open must target same right-sidebar pane');
    assert.equal(mrCheck.opened[1].preferNewPane, true, 'Split MR open must pass preferNewPane: true');
    assert.equal(mrCheck.trackedBadge, true, 'track-forge-mr must update card to show 已关联当前会话');

    await runAgentBrowser(['press', 'Escape']);
    await runAgentBrowser(['wait', '100']);

    // 4.1b v0.2.6 CompanionBar branch auto-recommend pill on embedded shell (dismiss-recommend & bind-recommended)
    const curBindRes = await fetch(`${hostOrigin}/api/redmine/sessions/e2e-active-session/binding`);
    assert.equal(curBindRes.status, 200);
    const curBindJson = await curBindRes.json();
    const unbindRes = await fetch(`${hostOrigin}/api/redmine/sessions/e2e-active-session/binding`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-DSH-Redmine-Client': '1',
        Origin: hostOrigin,
      },
      body: JSON.stringify({
        boundIssueId: null,
        expectedRev: curBindJson.projection.rev,
      }),
    });
    assert.equal(unbindRes.status, 200, 'Unbinding e2e-active-session for branch-recommend E2E must return 200');
    const unbindJson = await unbindRes.json();
    await evalJson(`(() => {
      const comp = window.__e2eCompanion;
      if (!comp) return false;
      comp.api.getSessionBranchRecommend = async () => ({
        branch: 'feat/160000-e2e-branch',
        recommendations: [{ id: 160000, subject: 'Mock Issue #160000' }],
      });
      comp._applyProjection(${JSON.stringify(unbindJson.projection)});
      return true;
    })()`);
    await runAgentBrowser(['wait', '[data-action="dismiss-recommend"]']);
    await runAgentBrowser(['click', '[data-action="dismiss-recommend"]']);
    markAction('dismiss-recommend');
    await runAgentBrowser(['wait', '100']);
    await evalJson(`(() => {
      window.__e2eCompanion._dismissedBranch = '';
      window.__e2eCompanion.render();
      return true;
    })()`);
    await runAgentBrowser(['wait', '[data-action="bind-recommended"]']);
    await runAgentBrowser(['click', '[data-action="bind-recommended"]']);
    markAction('bind-recommended');
    await runAgentBrowser(['wait', '[data-action="open-bound"]']);

    // 4.1b Exercise unread activity dropdown (open-activity-issue & mark-activity-read) on embedded workbench
    await evalJson(`(() => {
      window.__e2eWorkbench.setActivityItems([
        { id: 160000, subject: 'E2E 动态 #160000', status: { id: 1, name: 'New', displayLabelZh: '新建', columnKey: 'todo' }, updatedOnUtc: '2026-12-22T02:00:00Z', actorName: '李测', summaryKind: 'comment', roleHint: 'assigned' },
        { id: 160001, subject: 'E2E 动态 #160001', status: { id: 2, name: 'In progress', displayLabelZh: '进行中', columnKey: 'doing' }, updatedOnUtc: '2026-12-22T02:01:00Z', actorName: '李测', summaryKind: 'status', roleHint: 'watched' },
      ]);
      return true;
    })()`);
    await runAgentBrowser(['wait', '[data-region="activity-trigger"]']);
    await runAgentBrowser(['click', '[data-region="activity-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="activity"]']);
    await runAgentBrowser(['click', '[data-action="open-activity-issue"][data-issue-id="160000"]']);
    markAction('open-activity-issue');
    await runAgentBrowser(['wait', '[data-role="detail-panel"]']);
    await runAgentBrowser(['press', 'Escape']);
    await runAgentBrowser(['wait', '100']);
    await runAgentBrowser(['click', '[data-region="activity-trigger"]']);
    await runAgentBrowser(['wait', '[data-menu-box="activity"]']);
    const survivesStatsRefresh = await evalJson(`(() => {
      window.__e2eWorkbench._renderToolbarStats();
      return Boolean(document.querySelector('[data-menu-box="activity"]'));
    })()`);
    assert.equal(survivesStatsRefresh, true, 'Activity dropdown must stay open across toolbar-stats updates');
    await runAgentBrowser(['click', '[data-action="mark-activity-read"]']);
    markAction('mark-activity-read');
    await runAgentBrowser(['wait', '80']);
    const activityCleared = await evalJson(`(() => {
      const wrap = document.querySelector('[data-dropdown="activity"]');
      return Boolean(wrap && wrap.hidden && getComputedStyle(wrap).display === 'none');
    })()`);
    assert.equal(activityCleared, true, 'mark-activity-read must visually hide persistent activity dropdown (display: none)');

    // 4.1c Profile Tier 2 drift banner -> ack-profile-drift recovery in current session
    mockRedmine.state.simulateDriftedBranchField = true;
    liveProfile = { ...e2eProfile, name: 'e2e-demo-profile-drift' };
    await runAgentBrowser(['open', `${hostOrigin}/__e2e/embedded?sessionId=idle-unregistered-uuid`]);
    await runAgentBrowser(['wait', '--load', 'networkidle']);
    await runAgentBrowser(['wait', '[data-action="ack-profile-drift"]']);
    await runAgentBrowser(['click', '[data-action="ack-profile-drift"]']);
    markAction('ack-profile-drift');
    await runAgentBrowser(['wait', '200']);
    const driftCleared = await evalJson(`!document.querySelector('[data-action="ack-profile-drift"]')`);
    assert.equal(driftCleared, true, 'ack-profile-drift must clear drift warning banner for current session');
    mockRedmine.state.simulateDriftedBranchField = false;
    liveProfile = e2eProfile;

    // 4.2 Unconfigured state -> open-redmine-settings + retry-bootstrap recovery
    liveApiKey = '';
    await runAgentBrowser(['open', `${hostOrigin}/__e2e/embedded?sessionId=idle-unregistered-uuid&unconfigured=1`]);
    await runAgentBrowser(['wait', '--load', 'networkidle']);
    await runAgentBrowser(['wait', '[data-action="open-redmine-settings"]']);
    await runAgentBrowser(['click', '[data-action="open-redmine-settings"]']);
    markAction('open-redmine-settings');
    const settingsClicks = await evalJson(`window.__e2eSettingsClicks`);
    assert.equal(settingsClicks, 1, 'open-redmine-settings must invoke onOpenSettings callback');

    // Restore volatile apiKey and click retry-bootstrap -> recovers to full board without reload
    liveApiKey = 'e2e_secret_api_key_9999';
    await runAgentBrowser(['click', '[data-action="retry-bootstrap"]']);
    markAction('retry-bootstrap');
    await runAgentBrowser(['wait', '[data-issue-card]']);

    // Assert zero browser page/console errors and zero unexpected 5xx
    const browserErrors = await runAgentBrowser(['errors']);
    assert.equal(browserErrors, '', `Browser reported page errors:\n${browserErrors}`);
    assert.deepEqual(unexpected5xx, [], `Unexpected HTTP 5xx responses:\n${unexpected5xx.join('\n')}`);

    // =========================================================================
    // FLOW 5: Mandatory Static Coverage Gate (declaredActions - exercisedActions === ∅)
    // =========================================================================
    const missingActions = [...declaredActions].filter((a) => !exercisedActions.has(a)).sort();
    assert.deepEqual(
      missingActions,
      [],
      `Uncovered data-action controls in web/views/*.js (${missingActions.length} missing): ${missingActions.join(', ')}`
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          cordisHotReloadVerified: true,
          declaredActionsCount: declaredActions.size,
          exercisedActionsCount: exercisedActions.size,
          missingActions: [],
          unexpected5xx: 0,
          browserErrors: 0,
        },
        null,
        2
      )
    );
  } finally {
    await runAgentBrowser(['close'], { allowNonZero: true });
    await mount2.dispose();
    hostServer.close();
    mockRedmine.server.close();
    if (prevEnvKey !== undefined) process.env.REDMINE_API_KEY = prevEnvKey;
    if (prevEnvBase !== undefined) process.env.REDMINE_BASE_URL = prevEnvBase;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
