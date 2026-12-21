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
  }

  _extractTrustedSessionContext(toolCtx) {
    const sess = toolCtx?.session;
    if (!sess) {
      return { sessionId: null, workspaceRoot: null, boundIssueId: null };
    }
    const sid = String(sess.id || sess.sessionId || '').trim() || null;
    const explicitWs = sess.workspaceRoot || sess.cwd || null;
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

    const toolSpecs = [
      {
        name: 'redmine_get_issue_context',
        description: '读取当前绑定或指定 DBackup Redmine 单据的完整详情、父子任务层级、阻塞关系、关联 Wiki 与本地排查笔记。',
        execute: handlers.redmine_get_issue_context,
      },
      {
        name: 'redmine_update_issue',
        description: '更新 Redmine 单据状态（支持中英文名如 "Resolved" / "已解决"）或自定义字段，自动执行并发校验、必填项诊断与写后状态核查。',
        execute: handlers.redmine_update_issue,
      },
      {
        name: 'redmine_add_comment',
        description: '将 Markdown 排查结论安全转译为 Scutech Textile（保留宏与代码特殊符号）并发表为单据评论。',
        execute: handlers.redmine_add_comment,
      },
      {
        name: 'redmine_create_test_subissue',
        description: '在父任务下创建 Test (id=5) 提测子任务，强校验分支名称 (cf_56) 与测试任务类型 (cf_127)。',
        execute: handlers.redmine_create_test_subissue,
      },
      {
        name: 'redmine_log_time',
        description: '登记单笔 Redmine 工时（只增不改删），带同日同额重复检测、每日定额预检与写后当日总工时回查。',
        execute: handlers.redmine_log_time,
      },
    ];

    if (registry && typeof registry.register === 'function') {
      for (const spec of toolSpecs) {
        const dispose = registry.register(spec.name, spec);
        if (typeof dispose === 'function') disposers.push(dispose);
      }
    }
    return { handlers, disposers };
  }
}
