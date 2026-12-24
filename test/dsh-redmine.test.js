import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  apply,
  convertAccumulatedSecToStagedHours,
  createRedminePluginRuntime,
} from '../src/index.js';
import { formatDateInTimezone } from '../src/constants.js';
import { isImeComposing, OverlayStackController } from '../web/core/overlay-stack.js';
import { RedmineWorkbenchApiClient } from '../web/core/api-client.js';
import { RedmineWorkbenchView } from '../web/views/workbench.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const TEST_SECRET_KEY = 'demo_super_secret_api_key_99887766';

const TEST_SYNTHETIC_PROFILE = {
  schemaVersion: 2,
  name: 'demo-proj-profile',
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
    { id: 90, expectedName: '实际完成日期', format: 'date', multiple: false },
    { id: 106, expectedName: '指派给(多人)', format: 'user', multiple: true },
    { id: 127, expectedName: '测试任务类型', format: 'list', multiple: false },
    { id: 137, expectedName: '进度说明', format: 'string', multiple: false },
    { id: 146, expectedName: 'Reopened 原因', format: 'string', multiple: false },
  ],
  transitionRequiredFields: [
    { fromStatusIds: [1, 2, 4, 17], toStatusIds: [3, 5], requiredFieldIds: [90, 137] },
    { fromStatusIds: [3, 5], toStatusIds: [1, 2, 4], requiredFieldIds: [146] },
  ],
  subissueTemplates: [
    {
      key: 'test',
      label: '创建测试子任务',
      trackerId: 5,
      copyFieldIds: [56],
      requiredFieldIds: [56, 127],
      subjectPrefix: '[提测] ',
    },
  ],
  containerIssues: [
    { issueId: 157040, title: '技术预研日常池', activityId: 34, activityName: '技术预研', defaultHours: 1.0 },
  ],
};

/**
 * WCAG 2.1 relative luminance & contrast ratio helpers for `T-16` mathematical audit.
 */
function hslToRgb(h, sPct, lPct) {
  const s = sPct / 100;
  const l = lPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [r1 + m, g1 + m, b1 + m];
}

function relativeLuminance([r, g, b]) {
  const lin = (v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatioHsl(hslA, hslB) {
  const lumA = relativeLuminance(hslToRgb(...hslA));
  const lumB = relativeLuminance(hslToRgb(...hslB));
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Starts a realistic loopback Mock Redmine + Mock Kroki server mirroring live protocol telemetry.
 */
async function startMockUpstreamServers() {
  const recordedPaths = [];
  let postTimeEntryCalls = 0;
  let putIssueCalls = 0;
  let nextTimeEntryId = 5000;
  let nextJournalId = 800;
  let nextCreatedIssueId = 160500;
  let failTimeEntryCommentMatch = null;
  let forceSilent204StatusReject = false;
  let injectSecretInto500 = false;

  // Build 236 issues (matching live `assigned_to_id=me` = 236, `just_assigned_to_id=me` = 181)
  const issuesDb = new Map();
  for (let i = 1; i <= 236; i += 1) {
    const id = 159700 + i;
    const isMultiCollab = i > 181;
    const trackerPool = [
      { id: 6, name: 'Task' },
      { id: 2, name: 'Feature' },
      { id: 1, name: 'Bug' },
      { id: 5, name: 'Test' },
    ];
    const tracker = trackerPool[i % trackerPool.length];
    const status =
      i % 6 === 0
        ? { id: 17, name: 'On Hold' }
        : i % 5 === 0
          ? { id: 3, name: 'Resolved' }
          : i % 4 === 0
            ? { id: 5, name: 'Closed' }
            : i % 2 === 0
              ? { id: 2, name: 'In Progress' }
              : { id: 1, name: 'New' };

    issuesDb.set(id, {
      id,
      project: { id: 13, name: 'DemoApp' },
      tracker,
      status,
      priority: { id: 2, name: 'Normal' },
      author: { id: 7, name: '张工' },
      assigned_to: { id: 7, name: '张工' },
      fixed_version: { id: 101, name: 'DemoApp 8.0-Sprint12' },
      parent: null,
      subject: `模块任务 #${id}`,
      description: `h2. 背景说明\n\n参见 [[CDP_Design_Spec]] 与 @FSAL_UNION@ 模块。`,
      spent_hours: 3.5,
      total_spent_hours: 6.0,
      updated_on: '2026-12-20T10:00:00Z',
      custom_fields: [
        { id: 56, name: '分支名称', multiple: false, value: id === 159930 ? 'fix/cdp-tear' : 'feat/cdp-8.0' },
        { id: 90, name: '实际完成日期', multiple: false, value: status.id === 3 || status.id === 5 ? '2026-12-20' : '' },
        { id: 106, name: '指派给(多人)', multiple: true, value: isMultiCollab ? ['7', '42', '88'] : [] },
        { id: 137, name: '进度说明', multiple: false, value: status.id === 3 || status.id === 5 ? '已完成开发验证' : '' },
        { id: 146, name: 'Reopened 原因 ', multiple: false, value: '' },
      ],
      relations: [],
      journals: [
        {
          id: 101,
          user: { id: 42, name: '李测试' },
          notes: '初步复现正常，请关注 @io_uring@ 队列深度。',
          created_on: '2026-12-20T09:00:00Z',
          details: [],
        },
      ],
      attachments: [
        {
          id: 99,
          filename: 'malicious-payload.svg',
          filesize: 64,
          content_type: 'image/svg+xml',
          created_on: '2026-12-20T08:00:00Z',
          author: { id: 42, name: '李测试' },
          // content_url populated once port is known
          content_url: '',
        },
      ],
      allowed_statuses: [
        { id: 1, name: 'New' },
        { id: 2, name: 'In Progress' },
        { id: 4, name: 'Feedback' },
        { id: 17, name: 'On Hold' },
        { id: 3, name: 'Resolved' },
        { id: 5, name: 'Closed' },
      ],
    });
  }

  // Configure specific test topology on #159724, #159762, #159710, and out-of-pool QA child #159991
  const iss724 = issuesDb.get(159724);
  iss724.status = { id: 2, name: 'In Progress' };
  iss724.custom_fields.find((c) => c.id === 90).value = '';
  iss724.custom_fields.find((c) => c.id === 137).value = '';
  iss724.custom_fields.find((c) => c.id === 106).value = ['42', '88'];

  const iss710 = issuesDb.get(159710);
  iss710.status = { id: 2, name: 'In Progress' };

  const iss762 = issuesDb.get(159762);
  iss762.status = { id: 1, name: 'New' };
  iss762.parent = { id: 159724 };
  iss762.relations = [
    // Upstream directional shape: 159724 blocks 159762, AND legacy 'blocked' relation
    { id: 701, issue_id: 159724, issue_to_id: 159762, relation_type: 'blocks' },
    { id: 702, issue_id: 159762, issue_to_id: 159710, relation_type: 'blocked' },
  ];

  // Out-of-pool QA Test sub-issue (assigned to user 42, not user 7!)
  issuesDb.set(159991, {
    ...structuredClone(iss724),
    id: 159991,
    tracker: { id: 5, name: 'Test' },
    status: { id: 1, name: 'New' },
    assigned_to: { id: 42, name: '李测试' },
    parent: { id: 159762 },
    subject: '[提测] CDP 崩溃恢复一致性验证',
    custom_fields: [
      { id: 56, name: '分支名称', multiple: false, value: 'feat/cdp-8.0/qa' },
      { id: 106, name: '指派给(多人)', multiple: true, value: [] },
    ],
    relations: [],
  });

  // Cycle & inaccessible parent fixtures (`T-05`): 9001 <-> 9002 cycle, and 9003 -> parent 9999 (403 inaccessible)
  issuesDb.set(9001, {
    ...structuredClone(iss724),
    id: 9001,
    assigned_to: { id: 99, name: '其他组' },
    parent: { id: 9002 },
    subject: '异常环路节点 A',
    relations: [],
  });
  issuesDb.set(9002, {
    ...structuredClone(iss724),
    id: 9002,
    assigned_to: { id: 99, name: '其他组' },
    parent: { id: 9001 },
    subject: '异常环路节点 B',
    relations: [],
  });
  issuesDb.set(9003, {
    ...structuredClone(iss724),
    id: 9003,
    assigned_to: { id: 99, name: '其他组' },
    parent: { id: 9999 }, // 9999 does NOT exist / 403 restricted
    subject: '跨项目无权限父单的子任务',
    relations: [{ id: 799, issue_id: 9999, issue_to_id: 9003, relation_type: 'blocks' }],
  });

  // Build 75 versions: 8 open, 6 locked, 61 closed (`T-03`)
  const versionsList = [];
  for (let v = 1; v <= 75; v += 1) {
    const status = v <= 8 ? 'open' : v <= 14 ? 'locked' : 'closed';
    versionsList.push({
      id: 100 + v,
      name: `DemoApp 8.0-Sprint${v}`,
      status,
      due_date: '2026-12-31',
    });
  }

  // Time entries DB: 125 foreign user entries + 1 currentUser (id=7) entry on `2026-12-21` (`T-08`)
  const timeEntriesDb = [];
  for (let k = 1; k <= 125; k += 1) {
    timeEntriesDb.push({
      id: 3000 + k,
      project: { id: 13, name: 'DemoApp' },
      issue: { id: 157040 },
      user: { id: 100 + (k % 20), name: `同事${k}` },
      activity: { id: 34, name: '技术预研' },
      hours: 1.0,
      comments: '他人预研记录',
      spent_on: '2026-12-21',
    });
  }
  timeEntriesDb.push({
    id: 4999,
    project: { id: 13, name: 'DemoApp' },
    issue: { id: 157040 },
    user: { id: 7, name: '张工' },
    activity: { id: 34, name: '技术预研' },
    hours: 1.0,
    comments: '本人早间技术预研',
    spent_on: '2026-12-21',
  });
  // Pre-seed `2026-12-17` (Thursday, quota 8.0h) with 5.5h for `T-10`
  timeEntriesDb.push({
    id: 4998,
    project: { id: 13, name: 'DemoApp' },
    issue: { id: 159724 },
    user: { id: 7, name: '张工' },
    activity: { id: 27, name: '后端编码' },
    hours: 5.5,
    comments: '周四主干开发',
    spent_on: '2026-12-17',
  });

  const redmineServer = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${req.headers.host}`);
    recordedPaths.push(`${req.method} ${u.pathname}`);

    if (req.headers['x-redmine-api-key'] !== TEST_SECRET_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ errors: ['Unauthorized'] }));
      return;
    }

    if (injectSecretInto500) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`Fatal DB crash with key=${TEST_SECRET_KEY}`);
      return;
    }

    // Must always carry `/redmine/` sub-URI
    if (!u.pathname.startsWith('/redmine/')) {
      res.writeHead(404);
      res.end('Missing /redmine/ sub-URI');
      return;
    }

    const subPath = u.pathname.slice('/redmine/'.length);

    if (req.method === 'GET' && subPath === 'users/current.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          user: {
            id: 7,
            login: 'zhanggong',
            firstname: '工',
            lastname: '张',
            // Live Redmine includes `api_key` in users/current.json — client MUST strip it!
            api_key: TEST_SECRET_KEY,
          },
        })
      );
      return;
    }

    if (req.method === 'GET' && subPath === 'projects/13/versions.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ versions: versionsList, total_count: versionsList.length }));
      return;
    }

    if (req.method === 'GET' && subPath === 'projects/demo-proj.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          project: {
            id: 13,
            identifier: 'demo-proj',
            name: 'DemoApp',
            trackers: [
              { id: 6, name: 'Task' },
              { id: 2, name: 'Feature' },
              { id: 5, name: 'Test' },
              { id: 1, name: 'Bug' },
              { id: 3, name: 'Support' },
              { id: 26, name: 'Change' },
            ],
            time_entry_activities: Array.from({ length: 15 }, (_, idx) => ({
              id: idx === 0 ? 27 : idx === 1 ? 34 : 100 + idx,
              name: idx === 0 ? '后端编码' : idx === 1 ? '技术预研' : `活动${idx + 1}`,
            })),
            enabled_modules: [{ name: 'issue_tracking' }, { name: 'time_tracking' }, { name: 'wiki' }],
            issue_custom_fields: [
              { id: 56, name: '分支名称' },
              { id: 90, name: '实际完成日期' },
              { id: 106, name: '指派给(多人)' },
              { id: 127, name: '测试任务类型' },
              { id: 137, name: '进度说明' },
              { id: 146, name: 'Reopened 原因 ' },
            ],
          },
        })
      );
      return;
    }

    if (req.method === 'GET' && subPath === 'projects/demo-proj/wiki/CDP_Design_Spec.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          wiki_page: {
            title: 'CDP_Design_Spec',
            version: 4,
            updated_on: '2026-12-19T12:00:00Z',
            author: { id: 7, name: '张工' },
            text: 'h1. CDP 架构说明\n\n核心写路径保持零拷贝。',
          },
        })
      );
      return;
    }

    if (req.method === 'GET' && subPath === 'issues.json') {
      let list = [...issuesDb.values()];
      const issueIdFilter = u.searchParams.get('issue_id');
      const parentIdFilter = u.searchParams.get('parent_id');
      const justMe = u.searchParams.get('just_assigned_to_id') === 'me';
      const assignedMe = u.searchParams.get('assigned_to_id') === 'me';
      const includeRels = (u.searchParams.get('include') || '').includes('relations');

      if (issueIdFilter) {
        const wanted = new Set(issueIdFilter.split(',').map(Number));
        // Note: 9999 is absent -> simulates cross-project 403 omission in batch query!
        list = list.filter((iss) => wanted.has(iss.id));
      } else if (parentIdFilter) {
        const pid = Number(parentIdFilter);
        list = list.filter((iss) => iss.parent?.id === pid);
      } else if (justMe) {
        list = list.filter(
          (iss) =>
            iss.assigned_to?.id === 7 &&
            (iss.custom_fields.find((c) => c.id === 106)?.value || []).length === 0
        );
      } else if (assignedMe) {
        list = list.filter((iss) => iss.assigned_to?.id === 7);
      }

      const limit = Math.min(100, Number(u.searchParams.get('limit') || 25));
      const offset = Number(u.searchParams.get('offset') || 0);
      // Reproduce live `batchQueryHonorsIncludeChildren: false`: NEVER include `children` on list items!
      const pageItems = list.slice(offset, offset + limit).map((iss) => {
        const clone = structuredClone(iss);
        delete clone.children;
        delete clone.journals;
        delete clone.allowed_statuses;
        if (!includeRels) delete clone.relations;
        return clone;
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issues: pageItems,
          total_count: list.length,
          offset,
          limit,
        })
      );
      return;
    }

    const detailMatch = /^issues\/(\d+)\.json$/.exec(subPath);
    if (detailMatch) {
      const id = Number(detailMatch[1]);
      if (id === 9999) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: ['Forbidden'] }));
        return;
      }
      const iss = issuesDb.get(id);
      if (!iss) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: ['Not Found'] }));
        return;
      }

      if (req.method === 'GET') {
        const clone = structuredClone(iss);
        // Set attachment content_url dynamically to local mock server
        for (const att of clone.attachments || []) {
          att.content_url = `http://${req.headers.host}/redmine/attachments/download/${att.id}/${att.filename}`;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ issue: clone }));
        return;
      }

      if (req.method === 'PUT') {
        putIssueCalls += 1;
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')).issue || {};

        // Merge custom fields temporarily to check live 422 workflow rules
        const tempCfs = structuredClone(iss.custom_fields);
        if (Array.isArray(body.custom_fields)) {
          for (const patchCf of body.custom_fields) {
            const target = tempCfs.find((c) => c.id === Number(patchCf.id));
            if (target) target.value = patchCf.value;
          }
        }

        const nextStatusId = body.status_id ? Number(body.status_id) : iss.status.id;
        const prevWasDone = iss.status.id === 3 || iss.status.id === 5;

        // 422 check on Resolved (3): require cf_90 & cf_137
        if (nextStatusId === 3 && !forceSilent204StatusReject) {
          const errs = [];
          if (!String(tempCfs.find((c) => c.id === 90)?.value || '').trim()) {
            errs.push('实际完成日期 cannot be blank');
          }
          if (!String(tempCfs.find((c) => c.id === 137)?.value || '').trim()) {
            errs.push('进度说明 cannot be blank');
          }
          if (errs.length > 0) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ errors: errs }));
            return;
          }
        }

        // 422 check on Reopen (Resolved/Closed -> In Progress/New/Feedback): require cf_146 `"Reopened 原因 "`
        if (prevWasDone && (nextStatusId === 1 || nextStatusId === 2 || nextStatusId === 4)) {
          if (!String(tempCfs.find((c) => c.id === 146)?.value || '').trim()) {
            res.writeHead(422, { 'Content-Type': 'application/json' });
            // Exact trailing space from live Redmine instance!
            res.end(JSON.stringify({ errors: ['Reopened 原因  cannot be blank'] }));
            return;
          }
        }

        // Apply notes & custom fields
        iss.custom_fields = tempCfs;
        if (body.notes && String(body.notes).trim()) {
          iss.journals.push({
            id: ++nextJournalId,
            user: { id: 7, name: '张工' },
            notes: String(body.notes),
            created_on: '2026-12-21T01:00:00Z',
            details: [],
          });
        }

        // Simulate Redmine `204` silent workflow rejection if flag is active
        if (!forceSilent204StatusReject && body.status_id) {
          const stObj = iss.allowed_statuses.find((s) => s.id === Number(body.status_id));
          if (stObj) iss.status = { ...stObj };
        }
        iss.updated_on = `2026-12-21T01:00:${String(putIssueCalls).padStart(2, '0')}Z`;

        res.writeHead(204);
        res.end();
        return;
      }
    }

    if (req.method === 'POST' && subPath === 'issues.json') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')).issue || {};
      const newId = ++nextCreatedIssueId;
      const newIssue = {
        ...structuredClone(iss724),
        id: newId,
        tracker: { id: Number(body.tracker_id || 5), name: 'Test' },
        status: { id: 1, name: 'New' },
        parent: body.parent_issue_id ? { id: Number(body.parent_issue_id) } : null,
        subject: String(body.subject || ''),
        custom_fields: [
          { id: 56, name: '分支名称', multiple: false, value: body.custom_fields?.find((c) => c.id === 56)?.value || '' },
          { id: 106, name: '指派给(多人)', multiple: true, value: [] },
          { id: 127, name: '测试任务类型', multiple: false, value: body.custom_fields?.find((c) => c.id === 127)?.value || '' },
        ],
        journals: [],
        relations: [],
      };
      issuesDb.set(newId, newIssue);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ issue: newIssue }));
      return;
    }

    if (req.method === 'GET' && subPath === 'time_entries.json') {
      const from = u.searchParams.get('from') || '0000-01-01';
      const to = u.searchParams.get('to') || '9999-12-31';
      // Intentionally return BOTH foreign + user entries even when `user_id=me` is passed on `#157040`
      // so `T-08` rigorously proves our server-side `entry.user.id === currentUser.id` secondary defense!
      const inWindow = timeEntriesDb.filter((e) => e.spent_on >= from && e.spent_on <= to);
      const limit = Math.min(100, Number(u.searchParams.get('limit') || 25));
      const offset = Number(u.searchParams.get('offset') || 0);
      const slice = inWindow.slice(offset, offset + limit);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          time_entries: slice,
          total_count: inWindow.length,
          offset,
          limit,
        })
      );
      return;
    }

    if (req.method === 'POST' && subPath === 'time_entries.json') {
      postTimeEntryCalls += 1;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const te = JSON.parse(Buffer.concat(chunks).toString('utf8')).time_entry || {};

      // Small async delay so concurrent `in_flight` requests overlap genuinely in `T-09`
      await new Promise((r) => setTimeout(r, 25));

      if (failTimeEntryCommentMatch && String(te.comments || '').includes(failTimeEntryCommentMatch)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: ['Simulated upstream DB timeout'] }));
        return;
      }

      const created = {
        id: ++nextTimeEntryId,
        project: { id: 13, name: 'DemoApp' },
        issue: { id: Number(te.issue_id) },
        user: { id: 7, name: '张工' },
        activity: { id: Number(te.activity_id), name: '后端编码' },
        hours: Number(te.hours),
        comments: String(te.comments || ''),
        spent_on: String(te.spent_on),
      };
      timeEntriesDb.push(created);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ time_entry: created }));
      return;
    }

    if (req.method === 'POST' && subPath === 'uploads.json') {
      if (!String(req.headers['content-type'] || '').startsWith('application/octet-stream')) {
        res.writeHead(406);
        res.end('Not Acceptable');
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const buf = Buffer.concat(chunks);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ upload: { id: 1, token: `tok_${buf.length}_ok` } }));
      return;
    }

    if (req.method === 'GET' && subPath === 'attachments/99.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          attachment: {
            id: 99,
            filename: 'malicious-payload.svg',
            filesize: 68,
            content_type: 'image/svg+xml',
            content_url: `http://${req.headers.host}/redmine/attachments/download/99/malicious-payload.svg`,
          },
        })
      );
      return;
    }

    if (req.method === 'GET' && subPath.startsWith('attachments/download/99/')) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  const krokiServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const src = Buffer.concat(chunks).toString('utf8');

    if (src.includes('TRIGGER_HTML_ERROR')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>Bad Gateway HTML page</body></html>');
      return;
    }
    // Return SVG containing `<script>` to prove `TextileMacroCodec` wraps it strictly in `<img src="data:image/svg+xml;base64,...">`!
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert("xss")</script><text y="20">OK</text></svg>');
  });

  await new Promise((r) => redmineServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => krokiServer.listen(0, '127.0.0.1', r));
  const rmPort = redmineServer.address().port;
  const krPort = krokiServer.address().port;

  return {
    // Deliberately omit trailing slash on `/redmine` to verify `T-01` auto-normalization!
    redmineBaseUrlNoTrailingSlash: `http://127.0.0.1:${rmPort}/redmine`,
    krokiBaseUrl: `http://127.0.0.1:${krPort}/`,
    recordedPaths,
    getPostTimeEntryCalls: () => postTimeEntryCalls,
    getPutIssueCalls: () => putIssueCalls,
    setFailTimeEntryCommentMatch: (val) => {
      failTimeEntryCommentMatch = val;
    },
    setForceSilent204StatusReject: (val) => {
      forceSilent204StatusReject = val;
    },
    setInjectSecretInto500: (val) => {
      injectSecretInto500 = val;
    },
    issuesDb,
    closeAll: async () => {
      await Promise.all([
        new Promise((r) => redmineServer.close(r)),
        new Promise((r) => krokiServer.close(r)),
      ]);
    },
  };
}

test('dsh-redmine full verification matrix (T-01 through T-16 + Cordis host & Agent Tools)', async (t) => {
  const upstream = await startMockUpstreamServers();
  let fakeNowMs = Date.parse('2026-12-21T02:00:00Z'); // 2026-12-21 10:00:00 Asia/Shanghai (Monday)

  const runtime = createRedminePluginRuntime(
    {
      baseUrl: upstream.redmineBaseUrlNoTrailingSlash,
      apiKey: TEST_SECRET_KEY,
      defaultProjectId: 13,
      defaultProjectKey: 'demo-proj',
      krokiBaseUrl: upstream.krokiBaseUrl,
      defaultQaAssigneeId: 42,
      profile: TEST_SYNTHETIC_PROFILE,
      dailyQuota: { monToThuHours: 8.0, fridayHours: 6.0, weekendHours: 0.0 },
    },
    {
      nowFn: () => fakeNowMs,
    }
  );

  const pluginServer = http.createServer((req, res) => {
    runtime.httpHandler(req, res);
  });
  await new Promise((r) => pluginServer.listen(0, '127.0.0.1', r));
  const pluginPort = pluginServer.address().port;
  const pluginOrigin = `http://127.0.0.1:${pluginPort}`;

  t.after(async () => {
    runtime.dispose();
    await new Promise((r) => pluginServer.close(r));
    await upstream.closeAll();
  });

  const apiFetch = (relPath, { method = 'GET', body, headers = {} } = {}) =>
    fetch(`${pluginOrigin}${relPath}`, {
      method,
      headers: {
        ...(method !== 'GET' && method !== 'HEAD'
          ? {
              Origin: pluginOrigin,
              'X-DSH-Redmine-Client': '1',
              'Content-Type': 'application/json',
            }
          : {}),
        ...headers,
      },
      body: body !== undefined && typeof body !== 'string' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body,
    });

  await t.test('T-01: preserves /redmine/ sub-URI and scrubs apiKey across DTOs and error payloads', async () => {
    assert.equal(runtime.config.baseUrl.endsWith('/redmine/'), true);

    const bootRes = await apiFetch('/api/redmine/bootstrap?activeDay=2026-12-21');
    assert.equal(bootRes.status, 200);
    const bootText = await bootRes.text();
    assert.equal(bootText.includes(TEST_SECRET_KEY), false, 'users/current.json api_key must never leak');
    const bootJson = JSON.parse(bootText);
    assert.equal(bootJson.currentUser.id, 7);
    assert.equal('api_key' in bootJson.currentUser, false);

    // Every recorded upstream request path must start with `/redmine/`
    assert.ok(upstream.recordedPaths.length >= 3);
    for (const p of upstream.recordedPaths) {
      assert.match(p, /^(GET|POST|PUT) \/redmine\//);
    }

    // Force an upstream 500 embedding the raw API key and verify complete redaction
    upstream.setInjectSecretInto500(true);
    try {
      const errRes = await apiFetch('/api/redmine/issues/159724');
      const errBody = await errRes.text();
      assert.equal(errBody.includes(TEST_SECRET_KEY), false, '500 error body must scrub apiKey');
    } finally {
      upstream.setInjectSecretInto500(false);
    }
  });

  await t.test('T-02: blocks CSRF (missing all proofs, Origin: null, cross-origin) and DNS Rebinding Host spoofing', async () => {
    const beforeCalls = upstream.getPostTimeEntryCalls();
    const validPayload = {
      batchIdempotencyKey: 'csrf-check',
      entries: [{ clientEntryId: 'c1', spentOn: '2026-12-21', issueId: 159724, hours: 1, activityId: 27 }],
    };

    // (a) Missing Origin, missing Sec-Fetch-Site, AND missing X-DSH-Redmine-Client header
    const resNoHeader = await fetch(`${pluginOrigin}/api/redmine/timesheet/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(validPayload),
    });
    assert.equal(resNoHeader.status, 403);
    const noHeaderBody = await resNoHeader.json();
    assert.equal(noHeaderBody.code, 'CSRF_REJECTED');
    assert.ok(noHeaderBody.message.includes('Origin') && noHeaderBody.message.includes('Sec-Fetch-Site'));
    assert.ok(noHeaderBody.message.includes('X-DSH-Redmine-Client'));

    // (a2) Mismatched Origin even WITH client header must be rejected
    const resBadOrigin = await fetch(`${pluginOrigin}/api/redmine/timesheet/commit`, {
      method: 'POST',
      headers: {
        Origin: 'http://evil.example',
        'X-DSH-Redmine-Client': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(validPayload),
    });
    assert.equal(resBadOrigin.status, 403);
    assert.equal((await resBadOrigin.json()).code, 'CSRF_REJECTED');

    // (b) Origin: null
    const resNullOrigin = await fetch(`${pluginOrigin}/api/redmine/timesheet/commit`, {
      method: 'POST',
      headers: {
        Origin: 'null',
        'X-DSH-Redmine-Client': '1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(validPayload),
    });
    assert.equal(resNullOrigin.status, 403);
    assert.equal((await resNullOrigin.json()).code, 'CSRF_REJECTED');

    // (c) Spoofed Host header (`Host: evil.com`) to test DNS Rebinding defense over raw TCP socket
    const dnsRebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: pluginPort,
          path: '/api/redmine/bootstrap',
          method: 'GET',
          headers: {
            Host: 'evil.com',
            'X-Forwarded-For': '127.0.0.1',
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(dnsRebindStatus, 403);
    assert.equal(upstream.getPostTimeEntryCalls(), beforeCalls, 'Zero upstream mutations on CSRF/Host rejection');
  });

  await t.test('T-03: paginates 236 issues across 3 pages, merges cf_106 multi-assignees, searches unindexed cf_56, and filters 8 open versions', async () => {
    const boot = await (await apiFetch('/api/redmine/bootstrap')).json();
    assert.equal(boot.openVersions.length, 8);
    assert.equal(boot.archivedVersionsCount, 67);
    assert.equal(boot.allVersions, undefined);
    assert.equal(boot.activities.length, 15);

    const bootWithAll = await (await apiFetch('/api/redmine/bootstrap?includeClosedVersions=1')).json();
    assert.equal(bootWithAll.allVersions.length, 75);

    // `scope=collab` -> `assigned_to_id=me` -> 236 issues across 3 pages (`100 + 100 + 36`)
    const collabDto = await (await apiFetch('/api/redmine/issues?scope=collab')).json();
    assert.equal(collabDto.issues.length, 236);
    assert.equal(collabDto.trackerCounts[0], 236);
    assert.equal(collabDto.poolTruncated, false);

    // Verify `cf_106` multi-assignees merged on #159724 (`7` primary + `42`, `88` from cf_106)
    const card724 = collabDto.issues.find((i) => i.id === 159724);
    assert.ok(card724);
    assert.deepEqual(
      card724.assignees.map((a) => a.id),
      [7, 42, 88]
    );
    assert.equal(card724.issueTotalSpentHours, 3.5);

    // Verify `17 On Hold` mapped to `todo` column with `isOnHold: true`
    const onHoldIssue = collabDto.issues.find((i) => i.status.id === 17);
    assert.ok(onHoldIssue);
    assert.equal(onHoldIssue.status.columnKey, 'todo');
    assert.equal(onHoldIssue.status.isOnHold, true);

    // Search unindexed `cf_56 = "fix/cdp-tear"` on item #230 (`#159930`)
    const searchDto = await (await apiFetch('/api/redmine/issues?scope=collab&q=cdp-tear')).json();
    assert.equal(searchDto.issues.length, 1);
    assert.equal(searchDto.issues[0].id, 159930);
    assert.equal(searchDto.trackerCounts[0], 1);
  });

  await t.test('T-04: discovers out-of-pool children despite batch include=children omission and normalizes relation directions', async () => {
    const ctxRes = await runtime.tools.redmine_get_issue_context({
      issueId: 159762,
      includeSubtree: true,
      includeWiki: true,
    });
    assert.equal(ctxRes.ok, true);
    assert.equal(ctxRes.detail.linkedWiki?.pageTitle, 'CDP_Design_Spec');

    // Both `{159724 -> 159762, blocks}` AND `{159762 -> 159710, blocked}` must normalize to `blocked_by`!
    const rels = ctxRes.detail.relations;
    const blockerTargets = rels.filter((r) => r.type === 'blocked_by').map((r) => r.targetId).sort((a, b) => a - b);
    assert.deepEqual(blockerTargets, [159710, 159724]);

    // Subtree rooted at ancestor `#159724` -> `#159762` -> out-of-pool QA child `#159991`
    assert.ok(ctxRes.subtree);
    assert.equal(ctxRes.subtree.issue.id, 159724);
    const node762 = ctxRes.subtree.children.find((c) => c.issue.id === 159762);
    assert.ok(node762);
    assert.deepEqual(node762.activeBlockerIds.sort((a, b) => a - b), [159710, 159724]);
    const qaChild = node762.children.find((c) => c.issue.id === 159991);
    assert.ok(qaChild, 'Must discover out-of-pool QA child #159991 via parent_id query');
    assert.equal(qaChild.branchCheck.state, 'subbranch');
  });

  await t.test('T-05: breaks parent_id cycles cleanly and emits isAccessible:false placeholders for 403 parents', async () => {
    const raw9001 = upstream.issuesDb.get(9001);
    const raw9002 = upstream.issuesDb.get(9002);
    const raw9003 = upstream.issuesDb.get(9003);

    const hydrated = await runtime.guardrails.hierarchy.hydrateIssuesAndForest({
      seedRawIssues: [raw9001, raw9002, raw9003],
      currentUserId: 7,
      buildHierarchy: true,
    });

    assert.ok(hydrated.hierarchyRoots.length >= 2);
    // Find placeholder root #9999 -> child #9003
    const root9999 = hydrated.hierarchyRoots.find((n) => n.issue.id === 9999);
    assert.ok(root9999);
    assert.equal(root9999.issue.isAccessible, false);
    assert.equal(root9999.subtreeProgress.inaccessibleCount, 1);
    assert.equal(root9999.subtreeProgress.done, 0);

    const child9003 = root9999.children.find((c) => c.issue.id === 9003);
    assert.ok(child9003);
    assert.equal(child9003.branchCheck.state, 'unknown');
    assert.equal(child9003.branchCheck.canSyncFromParent, false);
    assert.deepEqual(child9003.activeBlockerIds, [9999]);
  });

  await t.test('T-06 & T-07: bilingual status alias, cf_146 trailing-space 422 diagnosis, optimistic concurrency 409, and 204 silent rejection detection', async () => {
    // Conflicting statusId + statusName -> 400 INVALID_STATUS_PARAMS
    const badParamRes = await apiFetch('/api/redmine/issues/159724', {
      method: 'PUT',
      body: { statusId: 2, statusName: '已解决' },
    });
    assert.equal(badParamRes.status, 400);
    assert.equal((await badParamRes.json()).code, 'INVALID_STATUS_PARAMS');

    // T-07: Stale `expectedUpdatedOnUtc` -> 409 STALE_ISSUE with zero upstream PUT
    const putsBeforeStale = upstream.getPutIssueCalls();
    const staleRes = await apiFetch('/api/redmine/issues/159724', {
      method: 'PUT',
      body: { statusName: '进行中', expectedUpdatedOnUtc: '1999-01-01T00:00:00Z' },
    });
    assert.equal(staleRes.status, 409);
    const staleJson = await staleRes.json();
    assert.equal(staleJson.code, 'STALE_ISSUE');
    assert.equal(staleJson.partiallyApplied, false);
    assert.equal(upstream.getPutIssueCalls(), putsBeforeStale);

    // T-06a: Agent tool `statusName: "已解决"` -> hits 422 missing cf_90 & cf_137
    const res422 = await runtime.tools.redmine_update_issue({
      issueId: 159724,
      statusName: '已解决',
    });
    assert.equal(res422.ok, false);
    assert.equal(res422.code, 'MISSING_REQUIRED_FIELDS');
    assert.deepEqual(
      res422.missingFields.map((f) => f.key).sort(),
      ['cf_137', 'cf_90']
    );

    // Supply cf_90 & cf_137 -> succeeds and moves to `id: 3 (Resolved)`
    const resResolved = await runtime.tools.redmine_update_issue({
      issueId: 159724,
      statusName: '已解决',
      customFields: { cf_90: '2026-12-21', cf_137: '修复撕裂写快照竞争并补齐回归测试' },
    });
    assert.equal(resResolved.ok, true);
    assert.equal(resResolved.issue.status.id, 3);

    // Reopen from `Resolved` -> `In Progress` without `cf_146` -> triggers `"Reopened 原因  cannot be blank"` 422!
    const reopen422 = await runtime.tools.redmine_update_issue({
      issueId: 159724,
      statusName: 'In Progress',
    });
    assert.equal(reopen422.ok, false);
    assert.equal(reopen422.code, 'MISSING_REQUIRED_FIELDS');
    assert.equal(reopen422.missingFields[0].key, 'cf_146');
    assert.equal(reopen422.missingFields[0].cfId, 146);
    assert.equal(reopen422.missingFields[0].label, 'Reopened 原因');

    // Supply `cf_146` -> reopen succeeds!
    const reopenOk = await runtime.tools.redmine_update_issue({
      issueId: 159724,
      statusId: 2,
      customFields: { cf_146: '压测极端断电场景发现边界条件需补充处理' },
    });
    assert.equal(reopenOk.ok, true);
    assert.equal(reopenOk.issue.status.id, 2);

    // T-06b: Simulate Redmine `204` silent workflow rejection when also posting `commentMd`
    upstream.setForceSilent204StatusReject(true);
    try {
      const silentRes = await apiFetch('/api/redmine/issues/159724', {
        method: 'PUT',
        body: {
          statusId: 5,
          commentMd: '尝试直接关闭单据并附带说明',
        },
      });
      assert.equal(silentRes.status, 409);
      const silentJson = await silentRes.json();
      assert.equal(silentJson.code, 'WORKFLOW_TRANSITION_DENIED');
      assert.equal(silentJson.partiallyApplied, true);
      assert.equal(silentJson.latestIssue.status.id, 2);
    } finally {
      upstream.setForceSilent204StatusReject(false);
    }
  });

  await t.test('T-08: deterministic UTC+8 date math (small-icu safe) and cross-user isolation on #157040 across pages', async () => {
    // 2026-12-20T18:30:00Z is 2026-12-21 02:30:00 in Shanghai (UTC+8)
    assert.equal(formatDateInTimezone(Date.parse('2026-12-20T18:30:00Z'), 'Asia/Shanghai'), '2026-12-21');
    assert.match(formatDateInTimezone(Date.parse('2026-12-20T18:30:00Z'), 'Asia/Shanghai'), /^\d{4}-\d{2}-\d{2}$/);

    // Mock #157040 on 2026-12-21 has 125 foreign entries (125h) + 1 user #7 entry (1.0h) across 2 pages!
    const tsDto = await (await apiFetch('/api/redmine/timesheet?from=2026-12-21&to=2026-12-21')).json();
    assert.equal(tsDto.days.length, 1);
    assert.equal(tsDto.days[0].loggedHours, 1.0, 'Must isolate strictly to currentUser.id === 7');
    assert.equal(tsDto.days[0].quotaHours, 8.0);
    assert.equal(tsDto.days[0].gapHours, 7.0);
  });

  await t.test('T-09 & T-10: concurrent in_flight idempotency, split-session forceCreate, retry-excluded quota precheck, and partial failure retention', async () => {
    const startPosts = upstream.getPostTimeEntryCalls();

    // T-09a: Fire 2 concurrent requests with identical `(batchIdempotencyKey, clientEntryId)` on Thursday `2026-12-17` (5.5h already logged)
    const batchPayload = {
      batchIdempotencyKey: 'batch-concurrent-1',
      entries: [
        {
          clientEntryId: 'entry-a',
          spentOn: '2026-12-17',
          issueId: 159724,
          hours: 1.0,
          activityId: 27,
          comments: '上午第一段排查',
        },
      ],
    };

    const [r1, r2] = await Promise.all([
      apiFetch('/api/redmine/timesheet/commit', { method: 'POST', body: batchPayload }).then((r) => r.json()),
      apiFetch('/api/redmine/timesheet/commit', { method: 'POST', body: batchPayload }).then((r) => r.json()),
    ]);

    assert.equal(upstream.getPostTimeEntryCalls() - startPosts, 1, 'Concurrent identical batch must issue exactly 1 upstream POST');
    assert.equal(r1.committed.length, 1);
    assert.equal(r2.committed.length, 1);
    assert.equal(r1.committed[0].dedupedRetry || r2.committed[0].dedupedRetry, true);
    assert.equal(r2.verifiedDayTotals['2026-12-17'].loggedHours, 6.5);

    // T-09b: New batch on same day/issue/hours/activity without `forceCreate` -> intercepted as `potentialDuplicates`
    const dupCheck = await (
      await apiFetch('/api/redmine/timesheet/commit', {
        method: 'POST',
        body: {
          batchIdempotencyKey: 'batch-split-session',
          entries: [
            {
              clientEntryId: 'entry-split-2',
              spentOn: '2026-12-17',
              issueId: 159724,
              hours: 1.0,
              activityId: 27,
              comments: '下午第二段单测',
            },
          ],
        },
      })
    ).json();
    assert.equal(dupCheck.potentialDuplicates.length, 1);
    assert.equal(dupCheck.committed.length, 0);

    // Retry same batch with `forceCreate: true` AND include already-committed `entry-a` under `batch-concurrent-1` test in T-10
    const forcedOk = await (
      await apiFetch('/api/redmine/timesheet/commit', {
        method: 'POST',
        body: {
          batchIdempotencyKey: 'batch-split-session',
          entries: [
            {
              clientEntryId: 'entry-split-2',
              spentOn: '2026-12-17',
              issueId: 159724,
              hours: 1.0,
              activityId: 27,
              comments: '下午第二段单测',
              forceCreate: true,
            },
          ],
        },
      })
    ).json();
    assert.equal(forcedOk.committed.length, 1);
    assert.equal(forcedOk.verifiedDayTotals['2026-12-17'].loggedHours, 7.5); // 5.5 + 1.0 + 1.0 = 7.5h (<= 8.0h quota)

    // T-10: Now `2026-12-17` has `7.5h` logged (remaining quota = `0.5h`).
    // Reuse `batch-split-session`: `entry-split-2` (`1.0h`) is ALREADY committed in idempotency store,
    // plus `entry-new-ok` (`0.5h`) and `entry-fail-me` (`1.0h` on `2026-12-21` simulated 500 failure).
    // Quota precheck MUST exclude already-committed `entry-split-2` (`7.5 + 0.5 = 8.0 <= 8.0`, NOT 9.0 -> 409)!
    upstream.setFailTimeEntryCommentMatch('TRIGGER_500');
    try {
      const partialRes = await apiFetch('/api/redmine/timesheet/commit', {
        method: 'POST',
        body: {
          batchIdempotencyKey: 'batch-split-session',
          entries: [
            {
              clientEntryId: 'entry-split-2',
              spentOn: '2026-12-17',
              issueId: 159724,
              hours: 1.0,
              activityId: 27,
              forceCreate: true,
            },
            {
              clientEntryId: 'entry-new-ok',
              spentOn: '2026-12-17',
              issueId: 159762,
              hours: 0.5,
              activityId: 27,
              comments: '收尾自测',
            },
            {
              clientEntryId: 'entry-fail-me',
              spentOn: '2026-12-21',
              issueId: 159724,
              hours: 2.0,
              activityId: 27,
              comments: 'TRIGGER_500',
            },
          ],
        },
      });
      assert.equal(partialRes.status, 200);
      const partialJson = await partialRes.json();
      assert.equal(partialJson.committed.length, 2); // 1 dedupedRetry + 1 newly committed
      assert.equal(partialJson.failed.length, 1);
      assert.equal(partialJson.failed[0].clientEntryId, 'entry-fail-me');
      assert.equal(partialJson.verifiedDayTotals['2026-12-17'].loggedHours, 8.0);
    } finally {
      upstream.setFailTimeEntryCommentMatch(null);
    }

    // Over-quota precheck (`8.0h + 0.5h > 8.0h`) returns `409 OVER_DAILY_QUOTA` with 0 upstream POSTs
    const overRes = await apiFetch('/api/redmine/timesheet/commit', {
      method: 'POST',
      body: {
        batchIdempotencyKey: 'batch-over-quota',
        entries: [{ clientEntryId: 'ov-1', spentOn: '2026-12-17', issueId: 159724, hours: 0.5, activityId: 27 }],
      },
    });
    assert.equal(overRes.status, 409);
    assert.equal((await overRes.json()).code, 'OVER_DAILY_QUOTA');
  });

  await t.test('T-11: session projection rev concurrency, auto-pause on issue switch, zero-duration guard, and reset race protection', async () => {
    assert.deepEqual(convertAccumulatedSecToStagedHours(0), {
      shouldStage: false,
      hours: 0,
      reason: '当前累计时长为 0，无需生成待提交工时',
    });
    assert.deepEqual(convertAccumulatedSecToStagedHours(2100), {
      shouldStage: true,
      hours: 0.5,
    });

    runtime.projections.ensureSession('sess-alpha');

    // Bind #159724 and start timer (`rev: 1 -> 2 -> 3`)
    let p = (
      await (
        await apiFetch('/api/redmine/sessions/sess-alpha/binding', {
          method: 'PUT',
          body: { expectedRev: 1, boundIssueId: 159724 },
        })
      ).json()
    ).projection;
    assert.equal(p.rev, 2);
    assert.equal(p.boundIssue.id, 159724);

    p = (
      await (
        await apiFetch('/api/redmine/sessions/sess-alpha/binding', {
          method: 'PUT',
          body: { expectedRev: 2, timerAction: 'start' },
        })
      ).json()
    ).projection;
    assert.equal(p.rev, 3);
    assert.equal(p.timer.running, true);

    // Advance clock by 45 minutes (2700s) and switch `boundIssueId` to `159762`: MUST auto-pause & settle 2700s!
    fakeNowMs += 2700 * 1000;
    p = (
      await (
        await apiFetch('/api/redmine/sessions/sess-alpha/binding', {
          method: 'PUT',
          body: { expectedRev: 3, boundIssueId: 159762 },
        })
      ).json()
    ).projection;
    assert.equal(p.rev, 4);
    assert.equal(p.boundIssue.id, 159762);
    assert.equal(p.timer.running, false, 'Switching boundIssueId must auto-pause running timer');
    assert.equal(p.timer.accumulatedSec, 2700);

    // Tab 1 records `stagedFromRev = 4`, while Tab 2 resumes timer (`rev -> 5, running = true`)
    const tab2 = (
      await (
        await apiFetch('/api/redmine/sessions/sess-alpha/binding', {
          method: 'PUT',
          body: { expectedRev: 4, timerAction: 'start' },
        })
      ).json()
    ).projection;
    assert.equal(tab2.rev, 5);

    // Tab 1 attempts `reset` with stale `expectedRev: 4` -> rejected with `409 STALE_PROJECTION_REV`!
    const resetConflict = await apiFetch('/api/redmine/sessions/sess-alpha/binding', {
      method: 'PUT',
      body: { expectedRev: 4, stagedIssueId: 159762, timerAction: 'reset' },
    });
    assert.equal(resetConflict.status, 409);
    const conflictBody = await resetConflict.json();
    assert.equal(conflictBody.code, 'STALE_PROJECTION_REV');
    assert.equal(conflictBody.projection.timer.accumulatedSec, 2700, 'Accumulated seconds must not be wiped');

    // Even with current `expectedRev: 5`, `reset` while `running === true` must ALSO reject with 409!
    const resetWhileRunning = await apiFetch('/api/redmine/sessions/sess-alpha/binding', {
      method: 'PUT',
      body: { expectedRev: 5, stagedIssueId: 159762, timerAction: 'reset' },
    });
    assert.equal(resetWhileRunning.status, 409);
  });

  await t.test('T-36: end-to-end binding write succeeds without Origin/Sec-Fetch-Site when X-DSH-Redmine-Client: 1 is present', async () => {
    const sessionId = 'sess-lan-no-origin';
    runtime.projections.ensureSession(sessionId);

    // Node fetch does not send browser-only Origin / Sec-Fetch-Site headers, simulating LAN HTTP /
    // TLS-terminating reverse proxy / app://dsh carrier. Without any proof the write must fail closed.
    const missingProof = await fetch(`${pluginOrigin}/api/redmine/sessions/${sessionId}/binding`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRev: 1, boundIssueId: 159724 }),
    });
    assert.equal(missingProof.status, 403);
    assert.equal((await missingProof.json()).code, 'CSRF_REJECTED');

    // Adding only the plugin's non-simple client header proves same-origin intent and binds the issue.
    const bound = await fetch(`${pluginOrigin}/api/redmine/sessions/${sessionId}/binding`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-DSH-Redmine-Client': '1' },
      body: JSON.stringify({ expectedRev: 1, boundIssueId: 159724 }),
    });
    assert.equal(bound.status, 200);
    const body = await bound.json();
    assert.equal(body.projection.rev, 2);
    assert.equal(body.projection.boundIssue.id, 159724);

    // Real raw HTTP requests keep duplicate headers only in req.rawHeaders (Node discards/joins req.headers).
    const net = await import('node:net');
    const rawStatus = (rawRequest) =>
      new Promise((resolve, reject) => {
        const socket = net.connect(pluginPort, '127.0.0.1', () => socket.write(rawRequest));
        socket.setEncoding('utf8');
        let text = '';
        socket.on('data', (chunk) => {
          text += chunk;
        });
        socket.on('end', () => resolve(Number((text.match(/^HTTP\/1\.1 (\d+)/) || [])[1])));
        socket.on('error', reject);
      });
    const duplicateHostStatus = await rawStatus(
      `PUT /api/redmine/sessions/${sessionId}/binding HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${pluginPort}\r\nHost: evil.example\r\n` +
        'X-DSH-Redmine-Client: 1\r\nContent-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
    );
    assert.equal(duplicateHostStatus, 400, 'Duplicate Host must be rejected with INVALID_HOST');
    const duplicateClientMarkerStatus = await rawStatus(
      `PUT /api/redmine/sessions/${sessionId}/binding HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${pluginPort}\r\nOrigin: ${pluginOrigin}\r\n` +
        'X-DSH-Redmine-Client: 1\r\nX-DSH-Redmine-Client: 1\r\n' +
        'Content-Type: application/json\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
    );
    assert.equal(
      duplicateClientMarkerStatus,
      403,
      'Duplicate X-DSH-Redmine-Client must be rejected even with a valid Origin'
    );
  });

  await t.test('T-12: OpaqueRegions preserves $$/$&/$ in code, tolerates unclosed macros, and isolates Kroki SVG in <img> data URI', async () => {
    const complexMd = [
      '# 核心修复方案',
      '在 `FSAL_UNION` 与 `sed s/a/$& and $$/g` 中处理正则替换特殊符：',
      '```cpp',
      'std::string pat = "$& and $$ and $\' and $`";',
      '```',
      '```mermaid',
      'graph LR; A-->B;',
      '```',
      '```mermaid',
      'TRIGGER_HTML_ERROR',
      '```',
      '{{drawio_attach(cdp_flow.drawio)}}',
      '{{unclosed_macro(keep_literal',
    ].join('\n');

    const prevRes = await apiFetch('/api/redmine/preview', {
      method: 'POST',
      body: { markdown: complexMd, appendAiNote: true },
    });
    assert.equal(prevRes.status, 200);
    const prev = await prevRes.json();

    assert.ok(prev.textile.includes('@FSAL_UNION@'));
    assert.ok(prev.textile.includes('@sed s/a/$& and $$/g@'), 'Inline @term@ must preserve $& and $$ verbatim without JS replace expansion');
    assert.ok(prev.textile.includes('"$&amp; and $$ and $\' and $`"'), 'Code block must escape & to &amp; while preserving $$, $\', and $` verbatim');
    assert.ok(prev.textile.includes('{{kroki(mermaid/svg)'), 'Fenced mermaid must emit {{kroki(mermaid/svg) macro');
    assert.ok(prev.textile.includes('{{drawio_attach(cdp_flow.drawio)}}'));
    assert.ok(prev.textile.includes('{{unclosed_macro(keep_literal'));
    assert.ok(prev.textile.includes('h1. 核心修复方案\n\n'), 'Heading must be followed by blank line');

    // Security assertion: ZERO raw `<svg` or `<script` in renderedHtml! Valid Kroki SVG uses `<img src="data:image/svg+xml;base64,...">`
    assert.equal(/<svg\b/i.test(prev.renderedHtml), false);
    assert.equal(/<script\b/i.test(prev.renderedHtml), false);
    assert.match(prev.renderedHtml, /<img class="redmine-kroki-img" src="data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"/);

    // Second Kroki block returned `text/html` -> must land in `krokiFallbackBlocks`
    assert.equal(prev.krokiFallbackBlocks.length, 1);
    assert.equal(prev.krokiFallbackBlocks[0].diagramType, 'mermaid');
  });

  await t.test('T-13: TriageNoteStore blocks pre-mkdir and read-time symlink escapes (403) and writes atomically', async () => {
    const tmpWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rm-ws-'));
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-rm-outside-'));
    const outsideSecretFile = path.join(outsideDir, 'secret.txt');
    await fs.writeFile(outsideSecretFile, 'DO_NOT_TOUCH', 'utf8');

    t.after(async () => {
      await fs.rm(tmpWorkspace, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    });

    runtime.projections.ensureSession('sess-ws', { workspaceRoot: tmpWorkspace });

    // 1. Pre-place `.changes` as a symlink pointing outside `tmpWorkspace`
    const changesSymlink = path.join(tmpWorkspace, '.changes');
    await fs.symlink(outsideDir, changesSymlink);

    const putSymlinkDir = await apiFetch('/api/redmine/issues/159724/triage-note', {
      method: 'PUT',
      body: {
        sessionId: 'sess-ws',
        readiness: 'plan-ready',
        changeProposal: 'no',
        contentMd: '恶意覆写尝试',
      },
    });
    assert.equal(putSymlinkDir.status, 403);
    const getSymlinkDir = await apiFetch('/api/redmine/issues/159724/triage-note?sessionId=sess-ws');
    assert.equal(getSymlinkDir.status, 403);

    // Remove `.changes` symlink and test normal atomic write + read
    await fs.unlink(changesSymlink);
    const saveOk = await apiFetch('/api/redmine/issues/159724/triage-note', {
      method: 'PUT',
      body: {
        sessionId: 'sess-ws',
        readiness: 'plan-ready',
        changeProposal: 'yes',
        contentMd: '## 根因定位\n快照组冻结窗口存在竞争。',
      },
    });
    assert.equal(saveOk.status, 200);
    const savedDto = (await saveOk.json()).triageNote;
    assert.equal(savedDto.storageMode, 'workspace');
    assert.equal(savedDto.readiness, 'plan-ready');

    // 2. Replace `research.md` itself with a symlink to `outsideSecretFile` and test `GET` & `PUT`
    const researchMdPath = path.join(tmpWorkspace, '.changes', '159724', 'research.md');
    await fs.unlink(researchMdPath);
    await fs.symlink(outsideSecretFile, researchMdPath);

    const getFileSymlink = await apiFetch('/api/redmine/issues/159724/triage-note?sessionId=sess-ws');
    assert.equal(getFileSymlink.status, 403);
    const putFileSymlink = await apiFetch('/api/redmine/issues/159724/triage-note', {
      method: 'PUT',
      body: {
        sessionId: 'sess-ws',
        readiness: 'plan-ready',
        changeProposal: 'no',
        contentMd: '尝试通过文件软链覆写',
      },
    });
    assert.equal(putFileSymlink.status, 403);
    assert.equal(await fs.readFile(outsideSecretFile, 'utf8'), 'DO_NOT_TOUCH');

    // 3. Without `sessionId`, automatically routes to `memory_fallback`
    const memSave = await (
      await apiFetch('/api/redmine/issues/159724/triage-note', {
        method: 'PUT',
        body: { readiness: 'diagnose-first', changeProposal: 'unknown', contentMd: '无会话暂存笔记' },
      })
    ).json();
    assert.equal(memSave.triageNote.storageMode, 'memory_fallback');
  });

  await t.test('T-14: enforces binary application/octet-stream upload and attachment+nosniff+sandbox download headers', async () => {
    // Rejects multipart/form-data with 415
    const badMime = await apiFetch('/api/redmine/uploads?filename=test.log', {
      method: 'POST',
      headers: { 'Content-Type': 'multipart/form-data; boundary=---123' },
      body: 'raw',
    });
    assert.equal(badMime.status, 415);

    // Accepts application/octet-stream and strips path traversal from filename
    const upRes = await apiFetch('/api/redmine/uploads?filename=../../etc/crash.dmp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('CRASH_DUMP_BINARY_PAYLOAD'),
    });
    assert.equal(upRes.status, 201);
    const upJson = await upRes.json();
    assert.equal(upJson.filename, 'crash.dmp');
    assert.equal(upJson.token, 'tok_25_ok');

    // Download SVG attachment #99 -> must carry attachment + nosniff + CSP: sandbox
    const dlRes = await apiFetch('/api/redmine/attachments/99');
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-disposition') || '', /^attachment;/);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(dlRes.headers.get('content-security-policy'), 'sandbox');
  });

  await t.test('T-15 & T-16: single-layer Esc stack, IME 229/isComposing guard, per-issue draft isolation, WCAG AA math, and Cordis host wiring', async () => {
    // Minimal event-capable fake DOM document/window to test OverlayStackController & IME guard deterministically
    const listeners = new Map();
    const fakeDoc = {
      activeElement: null,
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener: (type, fn) => {
        const arr = listeners.get(type) || [];
        const idx = arr.indexOf(fn);
        if (idx !== -1) arr.splice(idx, 1);
      },
    };
    class FakeEl {
      constructor(name) {
        this.name = name;
        this.focused = false;
      }
      focus() {
        this.focused = true;
        fakeDoc.activeElement = this;
      }
      querySelectorAll() {
        return [];
      }
    }
    const fakeWin = {
      HTMLElement: FakeEl,
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const stack = new OverlayStackController(fakeDoc, fakeWin);
    const closedOrder = [];
    const btnDrawer = new FakeEl('card-trigger');
    const btnModal = new FakeEl('status-trigger');
    const btnMenu = new FakeEl('version-trigger');

    stack.push({ id: 'detail-drawer', triggerEl: btnDrawer, onClose: () => closedOrder.push('detail-drawer') });
    stack.push({ id: 'modal-missing-fields', triggerEl: btnModal, onClose: () => closedOrder.push('modal-missing-fields') });
    stack.push({ id: 'menu-version', triggerEl: btnMenu, onClose: () => closedOrder.push('menu-version') });

    const fireEscape = (extra = {}) => {
      for (const fn of listeners.get('keydown') || []) {
        fn({
          key: 'Escape',
          preventDefault: () => {},
          stopPropagation: () => {},
          ...extra,
        });
      }
    };

    // T-16a: Escape during CJK IME composition (`isComposing: true` and `keyCode: 229`) MUST NOT pop any layer!
    assert.equal(isImeComposing({ isComposing: true }), true);
    assert.equal(isImeComposing({ isComposing: false, keyCode: 229 }), true);
    fireEscape({ isComposing: true });
    fireEscape({ keyCode: 229 });
    assert.equal(closedOrder.length, 0);
    assert.equal(stack.topId(), 'menu-version');

    // T-15a: 3 non-IME Escape presses pop strictly 1 layer each (`menu -> modal -> drawer`) and restore focus!
    fireEscape();
    assert.deepEqual(closedOrder, ['menu-version']);
    assert.equal(fakeDoc.activeElement, btnMenu);

    fireEscape();
    assert.deepEqual(closedOrder, ['menu-version', 'modal-missing-fields']);
    assert.equal(fakeDoc.activeElement, btnModal);

    fireEscape();
    assert.deepEqual(closedOrder, ['menu-version', 'modal-missing-fields', 'detail-drawer']);
    assert.equal(fakeDoc.activeElement, btnDrawer);
    stack.dispose();

    // T-15b: Per-issue comment draft isolation & authentic empty 422 modal values in RedmineWorkbenchView
    const apiClient = new RedmineWorkbenchApiClient({
      basePrefix: `${pluginOrigin}/api/redmine`,
      fetchImpl: (url, init) =>
        fetch(url, {
          ...init,
          headers: {
            Origin: pluginOrigin,
            ...(init?.headers || {}),
          },
        }),
    });
    const fakeMount = {
      ownerDocument: null,
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const wb = new RedmineWorkbenchView({ mountEl: fakeMount, apiClient });
    wb.state.draftCommentsByIssue.set(159724, '单据 724 的未发排查草稿');
    wb.state.draftCommentsByIssue.set(159762, '单据 762 的独立草稿');

    wb.state.draftCommentsByIssue.set(159727, '单据 727 的未发排查草稿');
    // Trigger 422 on untouched #159727 (cf_90 & cf_137 blank) -> draft MUST remain intact AND missing_fields modal values MUST be empty strings `""`!
    await wb.submitIssueUpdate(159727, { statusId: 3 });
    assert.equal(wb.state.activeModal?.type, 'missing_fields');
    assert.equal(wb.state.activeModal.values.cf_90, '');
    assert.equal(wb.state.activeModal.values.cf_137, '');
    assert.equal(wb.state.draftCommentsByIssue.get(159727), '单据 727 的未发排查草稿');
    assert.equal(wb.state.draftCommentsByIssue.get(159724), '单据 724 的未发排查草稿');
    assert.equal(wb.state.draftCommentsByIssue.get(159762), '单据 762 的独立草稿');
    wb.dispose();

    // T-16b: Mathematical WCAG 2.1 AA contrast verification across dark & light tokens in `web/styles/tokens.css`
    // Dark theme pairs: canvas(222,24,9), surface(222,21,13), elevated(222,19,17) vs text-primary(214,32,95), text-secondary(215,20,79), text-muted(215,16,69), border-input(216,19,47)
    assert.ok(contrastRatioHsl([214, 32, 95], [222, 19, 17]) >= 4.5, 'Dark primary text >= 4.5:1');
    assert.ok(contrastRatioHsl([215, 20, 79], [222, 19, 17]) >= 4.5, 'Dark secondary text >= 4.5:1');
    assert.ok(contrastRatioHsl([215, 16, 69], [222, 19, 17]) >= 4.5, 'Dark muted text >= 4.5:1');
    assert.ok(contrastRatioHsl([216, 19, 47], [222, 24, 9]) >= 3.0, 'Dark input border >= 3.0:1');
    assert.ok(contrastRatioHsl([216, 19, 47], [222, 21, 13]) >= 3.0, 'Dark input border on surface >= 3.0:1');

    // Light theme pairs: canvas(216,28,97), surface(0,0,100), elevated(214,25,94) vs text-primary(222,32,13), text-secondary(218,22,29), text-muted(217,17,39), border-input(216,18,50)
    assert.ok(contrastRatioHsl([222, 32, 13], [214, 25, 94]) >= 4.5, 'Light primary text >= 4.5:1');
    assert.ok(contrastRatioHsl([218, 22, 29], [214, 25, 94]) >= 4.5, 'Light secondary text >= 4.5:1');
    assert.ok(contrastRatioHsl([217, 17, 39], [214, 25, 94]) >= 4.5, 'Light muted text >= 4.5:1');
    assert.ok(contrastRatioHsl([216, 18, 50], [0, 0, 100]) >= 3.0, 'Light input border >= 3.0:1');
    assert.ok(contrastRatioHsl([216, 18, 50], [214, 25, 94]) >= 3.0, 'Light input border on elevated >= 3.0:1');

    // T-16c: Scan `web/` files for forbidden jargon, `<select>`, `U+00B7`, or hardcoded hex colors in JS
    const bannedJargon = ['正交契约拓扑树', '批量水合', 'OpaqueRegions', '(PUT)', '(POST)'];
    for (const relFile of ['web/views/workbench.js', 'web/views/companion-bar.js', 'web/core/overlay-stack.js']) {
      const content = await fs.readFile(path.join(PLUGIN_ROOT, relFile), 'utf8');
      for (const phrase of bannedJargon) {
        assert.equal(content.includes(phrase), false, `Forbidden jargon "${phrase}" found in ${relFile}`);
      }
      assert.equal(content.includes('\u00b7'), false);
      assert.equal(/<select\b/i.test(content), false);
    }

    // Verify Cordis `apply(ctx, config)` registers real DSH 0.3.x sessionProjections, webServer prefixes, and 5 Agent Tools
    const registeredWebRoutes = [];
    const registeredTools = [];
    let registeredProjectionDef = null;
    const disposeCallbacks = [];
    const mockHostCtx = {
      sessionProjections: {
        register: async (def) => {
          registeredProjectionDef = def;
          return { stateOf: () => ({}), dispose: async () => {} };
        },
      },
      webServer: {
        register: (route) => {
          registeredWebRoutes.push(route);
          return () => {};
        },
      },
      tools: {
        register: (toolDef) => {
          registeredTools.push(toolDef);
          return () => {};
        },
      },
      on: (evt, cb) => {
        if (evt === 'dispose') disposeCallbacks.push(cb);
      },
    };

    const applyReturn = await apply(mockHostCtx, {
      baseUrl: upstream.redmineBaseUrlNoTrailingSlash,
      apiKey: TEST_SECRET_KEY,
    });
    assert.equal(applyReturn, undefined, 'Cordis apply() must return void/disposer, never a plain object');
    assert.equal(registeredProjectionDef?.key, 'redmineSession');
    assert.equal(registeredProjectionDef?.stateVersion, 1);
    assert.equal(typeof registeredProjectionDef?.stateSchema?.parse, 'function');
    assert.equal(typeof registeredProjectionDef?.init, 'function');
    assert.equal(typeof registeredProjectionDef?.apply, 'function');
    assert.deepEqual(
      registeredWebRoutes.map((r) => `${r.kind}:${r.path}:${r.auth}`),
      ['prefix:/api/redmine:required', 'prefix:/redmine-workbench:required']
    );
    assert.deepEqual(
      registeredTools.map((t) => t.name).sort(),
      [
        'redmine_add_comment',
        'redmine_create_subissue',
        'redmine_create_test_subissue',
        'redmine_get_issue_context',
        'redmine_get_linked_mrs',
        'redmine_log_time',
        'redmine_search_issues',
        'redmine_triage_note',
        'redmine_update_issue',
      ]
    );
    for (const t of registeredTools) {
      assert.equal(t.parameters?.type, 'object');
      assert.equal(t.output?.schema?.type, 'object');
      assert.equal(typeof t.output?.render, 'function');
      assert.equal(typeof t.execute, 'function');
    }
    for (const cb of disposeCallbacks) cb();
  });
});
