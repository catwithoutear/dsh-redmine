import crypto from 'node:crypto';
import { RedmineHttpError } from './adapters/scutech-redmine-client.js';
import { formatShanghaiDate, scrubSecretFromText } from './constants.js';
import { DomainValidationError } from './domain/transition-validator.js';

/**
 * Conversational Agent Tool Bridge (`src/tools.js` — §7.4).
 * Always derives session context from trusted `toolCtx.session` (never trusting LLM-fabricated session IDs).
 */
export class RedmineToolBridge {
  /**
   * @param {{
   *   config: import('./types.js').RedminePluginConfig,
   *   guardrails: import('./domain/guardrail-service.js').DomainGuardrailService,
   *   projections: import('./projections.js').RedmineProjectionService,
   * }} deps
   */
  constructor(deps) {
    this.config = deps.config;
    this.guardrails = deps.guardrails;
    this.projections = deps.projections;
    this.resolveWorkspaceRoot = typeof deps.resolveWorkspaceRoot === 'function' ? deps.resolveWorkspaceRoot : null;
  }

  _extractTrustedSessionContext(toolCtx) {
    const agent = toolCtx?.agent;
    const sess = toolCtx?.session || agent?.session || agent;
    if (!sess) {
      return { sessionId: null, workspaceRoot: null, boundIssueId: null };
    }
    const sid = String(sess.id || sess.sessionId || agent?.id || '').trim() || null;
    const resolvedWs = agent && this.resolveWorkspaceRoot ? this.resolveWorkspaceRoot(agent) : null;
    const explicitWs = sess.workspaceRoot || sess.cwd || agent?.workspaceRoot || agent?.cwd || resolvedWs || null;
    if (sid) {
      const rec = this.projections.ensureSession(sid, { workspaceRoot: explicitWs });
      return {
        sessionId: sid,
        workspaceRoot: rec?.workspaceRoot ?? explicitWs,
        boundIssueId: rec?.projection?.boundIssue?.id ?? null,
      };
    }
    return {
      sessionId: null,
      workspaceRoot: explicitWs,
      boundIssueId: null,
    };
  }

  _resolveTargetIssueId(explicitId, sessionCtx) {
    if (explicitId !== undefined && explicitId !== null && explicitId !== '') {
      const num = Number(explicitId);
      if (!Number.isInteger(num) || num <= 0) {
        return { ok: false, error: { ok: false, code: 'INVALID_PARAMS', message: `非法的单据号: ${explicitId}` } };
      }
      return { ok: true, issueId: num };
    }
    if (sessionCtx.boundIssueId) {
      return { ok: true, issueId: sessionCtx.boundIssueId };
    }
    return {
      ok: false,
      error: {
        ok: false,
        code: 'NO_BOUND_ISSUE',
        message: '当前会话尚未绑定 Redmine 任务单，请显式传入 issueId 或先在会话顶部关联条绑定任务',
      },
    };
  }

  _mapErrorToToolResult(err) {
    const secrets = [this.config.apiKey];
    const safeMsg = scrubSecretFromText(err?.message || 'Redmine 工具执行异常', secrets);

    if (err instanceof DomainValidationError) {
      if (err.code === 'MISSING_REQUIRED_FIELDS') {
        return {
          ok: false,
          code: 'MISSING_REQUIRED_FIELDS',
          missingFields: err.payload?.missingFields || [],
        };
      }
      if (err.code === 'STALE_ISSUE' || err.code === 'WORKFLOW_TRANSITION_DENIED') {
        return {
          ok: false,
          code: err.code,
          message: safeMsg,
          partiallyApplied: Boolean(err.payload?.partiallyApplied),
          latestIssue: err.payload?.latestIssue,
        };
      }
      return {
        ok: false,
        code: 'INVALID_PARAMS',
        message: safeMsg,
      };
    }

    if (err instanceof RedmineHttpError) {
      if (err.statusCode === 403) {
        return { ok: false, code: 'FORBIDDEN', message: safeMsg };
      }
      if (err.statusCode === 404) {
        return { ok: false, code: 'NOT_FOUND', message: safeMsg };
      }
      return { ok: false, code: 'UPSTREAM_ERROR', message: safeMsg };
    }

    return { ok: false, code: 'UPSTREAM_ERROR', message: safeMsg };
  }

  createToolHandlers() {
    return {
      redmine_get_issue_context: async (input = {}, toolCtx = {}) => {
        const sessCtx = this._extractTrustedSessionContext(toolCtx);
        const resolved = this._resolveTargetIssueId(input.issueId, sessCtx);
        if (!resolved.ok) return resolved.error;

        try {
          const { issue, subtree } = await this.guardrails.getIssueDetail(resolved.issueId, {
            includeWiki: Boolean(input.includeWiki ?? true),
            includeSubtree: Boolean(input.includeSubtree ?? true),
            workspaceRoot: sessCtx.workspaceRoot,
          });
          return {
            ok: true,
            detail: issue,
            ...(subtree ? { subtree } : {}),
          };
        } catch (err) {
          return this._mapErrorToToolResult(err);
        }
      },

      redmine_update_issue: async (input = {}, toolCtx = {}) => {
        const sessCtx = this._extractTrustedSessionContext(toolCtx);
        const resolved = this._resolveTargetIssueId(input.issueId, sessCtx);
        if (!resolved.ok) return resolved.error;

        try {
          const updated = await this.guardrails.updateIssue(
            resolved.issueId,
            {
              statusId: input.statusId,
              statusName: input.statusName,
              customFields: input.customFields,
              expectedUpdatedOnUtc: input.expectedUpdatedOnUtc,
              appendAiNote: false,
            },
            { workspaceRoot: sessCtx.workspaceRoot }
          );
          return { ok: true, issue: updated };
        } catch (err) {
          return this._mapErrorToToolResult(err);
        }
      },

      redmine_add_comment: async (input = {}, toolCtx = {}) => {
        const sessCtx = this._extractTrustedSessionContext(toolCtx);
        const resolved = this._resolveTargetIssueId(input.issueId, sessCtx);
        if (!resolved.ok) return resolved.error;

        try {
          const result = await this.guardrails.addComment(resolved.issueId, {
            markdown: input.markdown,
            appendAiNote: input.appendAiNote ?? true, // Agent calls default to `true`
            workspaceRoot: sessCtx.workspaceRoot,
          });
          return {
            ok: true,
            journalId: result.journalId,
            textile: result.textile,
          };
        } catch (err) {
          return this._mapErrorToToolResult(err);
        }
      },

      redmine_create_test_subissue: async (input = {}, toolCtx = {}) => {
        const sessCtx = this._extractTrustedSessionContext(toolCtx);
        const resolved = this._resolveTargetIssueId(input.parentIssueId, sessCtx);
        if (!resolved.ok) return resolved.error;

        try {
          const created = await this.guardrails.createTestSubissue(
            resolved.issueId,
            {
              subject: input.subject,
              cf_56: input.cf_56,
              cf_127: input.cf_127,
              assigneeId: input.assigneeId,
            },
            { workspaceRoot: sessCtx.workspaceRoot }
          );
          return {
            ok: true,
            createdIssueId: created.id,
            subject: created.subject,
          };
        } catch (err) {
          return this._mapErrorToToolResult(err);
        }
      },

      redmine_log_time: async (input = {}, toolCtx = {}) => {
        const sessCtx = this._extractTrustedSessionContext(toolCtx);
        const resolved = this._resolveTargetIssueId(input.issueId, sessCtx);
        if (!resolved.ok) return resolved.error;

        const spentOn = input.spentOn
          ? String(input.spentOn).trim()
          : formatShanghaiDate(this.guardrails.nowFn());

        const batchIdempotencyKey = `agent-tool-${crypto.randomBytes(8).toString('hex')}`;
        const clientEntryId = 'entry-1';

        try {
          const res = await this.guardrails.commitTimesheet({
            batchIdempotencyKey,
            allowOverQuota: Boolean(input.allowOverQuota ?? false),
            entries: [
              {
                clientEntryId,
                spentOn,
                issueId: resolved.issueId,
                hours: Number(input.hours),
                activityId: Number(input.activityId),
                comments: input.comments ? String(input.comments) : '',
                forceCreate: Boolean(input.forceCreate ?? false),
              },
            ],
          });

          if (res.potentialDuplicates.length > 0) {
            const dup = res.potentialDuplicates[0];
            return {
              ok: false,
              code: 'POTENTIAL_DUPLICATE',
              existingTimeEntryId: dup.existingTimeEntryId,
              message: `${spentOn} 在单据 #${resolved.issueId} 下已存在 ${dup.hours}h 同活动工时 (#${dup.existingTimeEntryId})；若确为分段工时请显式传入 forceCreate: true`,
            };
          }

          if (res.failed.length > 0) {
            const f = res.failed[0];
            return {
              ok: false,
              code: 'UPSTREAM_ERROR',
              message: scrubSecretFromText(f.message, [this.config.apiKey]),
            };
          }

          const created = res.committed[0];
          const dayStats = res.verifiedDayTotals[spentOn] || {
            loggedHours: Number(input.hours),
            quotaHours: this.guardrails.timesheet.getQuotaForDate(spentOn),
          };

          return {
            ok: true,
            timeEntryId: created.timeEntryId,
            verifiedDayTotal: dayStats.loggedHours,
            quotaHours: dayStats.quotaHours,
          };
        } catch (err) {
          if (err instanceof DomainValidationError && err.code === 'OVER_DAILY_QUOTA') {
            const dayViolation = err.payload?.days?.[0];
            return {
              ok: false,
              code: 'OVER_DAILY_QUOTA',
              spentOn,
              loggedHours: dayViolation ? dayViolation.loggedHours : 0,
              requestedHours: Number(input.hours),
              quotaHours: dayViolation
                ? dayViolation.quotaHours
                : this.guardrails.timesheet.getQuotaForDate(spentOn),
            };
          }
          return this._mapErrorToToolResult(err);
        }
      },
    };
  }

  registerWithHost(ctx) {
    const handlers = this.createToolHandlers();
    const registry = ctx?.tools || ctx?.tool;
    const disposers = [];

    const outputSpec = {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      },
    };

    const toolSpecs = [
      {
        name: 'redmine_get_issue_context',
        description: '读取当前绑定或指定 DBackup Redmine 单据的完整详情、父子任务层级、阻塞关系、关联 Wiki 与本地排查笔记。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            issueId: { type: 'integer', minimum: 1, description: '目标单据号；省略时使用当前会话绑定单据。' },
            includeWiki: { type: 'boolean', description: '是否读取关联 Wiki 页面（默认 true）。' },
            includeSubtree: { type: 'boolean', description: '是否聚合父子任务层级树（默认 true）。' },
          },
        },
        output: outputSpec,
        execute: handlers.redmine_get_issue_context,
        isConcurrencySafe: () => true,
        presentCall: (args) => ({ card: 'generic', title: 'redmine_get_issue_context', kind: 'read', rawInput: args }),
      },
      {
        name: 'redmine_update_issue',
        description: '更新 Redmine 单据状态（支持中英文名如 "Resolved" / "已解决"）或自定义字段，自动执行并发校验、必填项诊断与写后状态核查。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            issueId: { type: 'integer', minimum: 1, description: '目标单据号；省略时使用当前会话绑定单据。' },
            statusId: { type: 'integer', minimum: 1, description: '目标状态数字 ID。' },
            statusName: { type: 'string', description: '目标状态名（支持中英文，如 "In Progress" / "处理中" / "Resolved" / "已解决"）。' },
            customFields: { type: 'object', additionalProperties: true, description: '需要更新的自定义字段映射（如 cf_56、cf_146）。' },
            expectedUpdatedOnUtc: { type: 'string', description: '乐观并发校验时间戳（来自最近一次单据读取）。' },
          },
        },
        output: outputSpec,
        execute: handlers.redmine_update_issue,
        isConcurrencySafe: () => false,
        presentCall: (args) => ({ card: 'generic', title: 'redmine_update_issue', kind: 'execute', rawInput: args }),
      },
      {
        name: 'redmine_add_comment',
        description: '将 Markdown 排查结论安全转译为 Scutech Textile（保留宏与代码特殊符号）并发表为单据评论。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            issueId: { type: 'integer', minimum: 1, description: '目标单据号；省略时使用当前会话绑定单据。' },
            markdown: { type: 'string', description: 'Markdown 格式评论正文。' },
            appendAiNote: { type: 'boolean', description: '是否附加 AI 辅助标注（默认 true）。' },
          },
          required: ['markdown'],
        },
        output: outputSpec,
        execute: handlers.redmine_add_comment,
        isConcurrencySafe: () => false,
        presentCall: (args) => ({ card: 'generic', title: 'redmine_add_comment', kind: 'execute', rawInput: args }),
      },
      {
        name: 'redmine_create_test_subissue',
        description: '在父任务下创建 Test (id=5) 提测子任务，强校验分支名称 (cf_56) 与测试任务类型 (cf_127)。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            parentIssueId: { type: 'integer', minimum: 1, description: '父单据号；省略时使用当前会话绑定单据。' },
            subject: { type: 'string', description: '提测子任务标题。' },
            cf_56: { type: 'string', description: '代码分支名称（cf_56）。' },
            cf_127: { type: 'string', description: '测试任务类型（cf_127）。' },
            assigneeId: { type: 'integer', minimum: 1, description: '测试负责人用户 ID（可选）。' },
          },
          required: ['subject', 'cf_56', 'cf_127'],
        },
        output: outputSpec,
        execute: handlers.redmine_create_test_subissue,
        isConcurrencySafe: () => false,
        presentCall: (args) => ({ card: 'generic', title: 'redmine_create_test_subissue', kind: 'execute', rawInput: args }),
      },
      {
        name: 'redmine_log_time',
        description: '登记单笔 Redmine 工时（只增不改删），带同日同额重复检测、每日定额预检与写后当日总工时回查。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            issueId: { type: 'integer', minimum: 1, description: '目标单据号；省略时使用当前会话绑定单据。' },
            hours: { type: 'number', description: '工时小时数（> 0）。' },
            activityId: { type: 'integer', minimum: 1, description: '工时活动 ID。' },
            spentOn: { type: 'string', description: '日期 YYYY-MM-DD（Asia/Shanghai 口径，默认当日）。' },
            comments: { type: 'string', description: '工时说明（可选）。' },
            forceCreate: { type: 'boolean', description: '同日同单同活动分段工时确认标记（默认 false）。' },
            allowOverQuota: { type: 'boolean', description: '允许超出当日工时定额（默认 false）。' },
          },
          required: ['hours', 'activityId'],
        },
        output: outputSpec,
        execute: handlers.redmine_log_time,
        isConcurrencySafe: () => false,
        presentCall: (args) => ({ card: 'generic', title: 'redmine_log_time', kind: 'execute', rawInput: args }),
      },
    ];

    if (registry && typeof registry.register === 'function') {
      for (const spec of toolSpecs) {
        const dispose = registry.register(spec);
        if (typeof dispose === 'function') disposers.push(dispose);
      }
    }
    return { handlers, disposers };
  }
}
