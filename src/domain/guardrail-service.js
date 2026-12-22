import {
  CONTAINER_ISSUE_PRESETS,
  DBACKUP2_TRACKERS,
  VERIFIED_ACTIVITIES,
  formatShanghaiDate,
  isIssueStatusResolvedOrClosed,
  parseIsoDateStrict,
} from '../constants.js';
import { HierarchyAggregator, normalizeIssueRelations } from './hierarchy-aggregator.js';
import { DomainValidationError, TransitionValidator } from './transition-validator.js';
import { TimesheetLedger } from './timesheet-ledger.js';
import { TriageNoteStore } from './triage-note-store.js';

const VALID_SCOPES = new Set(['sole', 'collab', 'watched', 'reported', 'all']);
const VALID_STATUS_COLUMNS = new Set(['todo', 'doing', 'review', 'done']);
const ACTIVITY_DIGEST_TTL_MS = 45_000;

function extractFirstWikiLink(textile) {
  const match = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/.exec(String(textile || ''));
  return match ? match[1].trim() : null;
}

export class DomainGuardrailService {
  /**
   * @param {{
   *   client: import('../adapters/scutech-redmine-client.js').ScutechRedmineClient,
   *   codec: import('../adapters/textile-macro-codec.js').TextileMacroCodec,
   *   hierarchyAggregator?: HierarchyAggregator,
   *   transitionValidator?: TransitionValidator,
   *   timesheetLedger?: TimesheetLedger,
   *   triageNoteStore?: TriageNoteStore,
   *   nowFn?: () => number,
   * }} deps
   */
  constructor(deps) {
    this.client = deps.client;
    this.codec = deps.codec;
    this.nowFn = deps.nowFn || (() => Date.now());
    this.getTheme = typeof deps.getTheme === 'function' ? deps.getTheme : () => this.client.config.theme || 'auto';
    this.getLiveMeta = typeof deps.getLiveMeta === 'function' ? deps.getLiveMeta : () => ({});
    this.hierarchy = deps.hierarchyAggregator || new HierarchyAggregator(this.client);
    this.transitions = deps.transitionValidator || new TransitionValidator(this.client, this.codec);
    this.timesheet = deps.timesheetLedger || new TimesheetLedger(this.client, { nowFn: this.nowFn });
    this.triageNotes = deps.triageNoteStore || new TriageNoteStore();

    this._recentHoursCache = null; // { expiresAt, map: Map<number, number> }
    this._inFlightHoursPromise = null;
    this._hoursCacheEpoch = 0;
    this._activityDigestCache = new Map();
    this._inFlightDigest = new Map();
  }

  invalidateHoursCache() {
    this._hoursCacheEpoch += 1;
    this._recentHoursCache = null;
    this._inFlightHoursPromise = null;
  }

  async _getRecentMyHoursMap() {
    const now = this.nowFn();
    if (this._recentHoursCache && this._recentHoursCache.expiresAt > now) {
      return this._recentHoursCache.map;
    }
    if (this._inFlightHoursPromise) {
      return await this._inFlightHoursPromise;
    }

    const startEpoch = this._hoursCacheEpoch;
    const toYmd = formatShanghaiDate(now);
    const fromYmd = formatShanghaiDate(now - 28 * 86_400_000);
    const inflight = (async () => {
      const map = new Map();
      let fetchFailed = false;
      try {
        const entries = await this.client.listMyTimeEntries(fromYmd, toYmd);
        for (const e of entries) {
          if (e.issueId > 0) {
            map.set(e.issueId, Number(((map.get(e.issueId) || 0) + e.hours).toFixed(2)));
          }
        }
      } catch {
        // Non-fatal on list summary if time_entries endpoint temporarily degrades; do NOT cache degraded empty map
        fetchFailed = true;
      }
      if (!fetchFailed && this._hoursCacheEpoch === startEpoch) {
        this._recentHoursCache = {
          expiresAt: this.nowFn() + this.client.config.cacheTtlMs,
          map,
        };
      }
      return map;
    })();

    this._inFlightHoursPromise = inflight;
    try {
      return await inflight;
    } finally {
      if (this._inFlightHoursPromise === inflight) {
        this._inFlightHoursPromise = null;
      }
    }
  }

  async getBootstrap({ activeDay, includeClosedVersions = false } = {}) {
    const dayYmd = activeDay ? String(activeDay).trim() : formatShanghaiDate(this.nowFn());
    if (!parseIsoDateStrict(dayYmd).valid) {
      throw new DomainValidationError(`非法日期参数: ${activeDay}`, {
        statusCode: 400,
        code: 'INVALID_DATE',
      });
    }

    const [currentUser, versionInfo, trackers, statuses, dayRange] = await Promise.all([
      this.client.getCurrentUser(),
      this.client.getProjectVersions(),
      this.client.getProjectTrackers(),
      this.client.getIssueStatuses(),
      this.timesheet.getTimesheetRange(dayYmd, dayYmd),
    ]);

    const liveMeta = this.getLiveMeta() || {};
    return {
      configured: true,
      configSource: this.client.config.configSource || 'settings',
      baseUrl: this.client.config.baseUrl,
      theme: this.getTheme(),
      autoRefreshMinutes: liveMeta.autoRefreshMinutes ?? this.client.config.autoRefreshMinutes ?? 5,
      desktopNotifications: liveMeta.desktopNotifications ?? Boolean(this.client.config.desktopNotifications),
      ...(liveMeta.pluginVersion ? { pluginVersion: liveMeta.pluginVersion } : {}),
      ...(liveMeta.credentialStorage ? { credentialStorage: liveMeta.credentialStorage } : {}),
      currentUser,
      openVersions: versionInfo.openVersions,
      archivedVersionsCount: versionInfo.archivedVersionsCount,
      ...(includeClosedVersions ? { allVersions: versionInfo.allVersions } : {}),
      trackers,
      statuses,
      activities: [...VERIFIED_ACTIVITIES],
      containerIssues: [...CONTAINER_ISSUE_PRESETS],
      activeDaySummary: dayRange.days[0],
    };
  }

  _matchesQuery(rawIssue, queryLower) {
    if (!queryLower) return true;
    if (String(rawIssue.id).includes(queryLower) || `#${rawIssue.id}` === queryLower) return true;
    if (String(rawIssue.subject || '').toLowerCase().includes(queryLower)) return true;
    if (String(rawIssue.description || '').toLowerCase().includes(queryLower)) return true;
    if (String(rawIssue.assigned_to?.name || '').toLowerCase().includes(queryLower)) return true;
    if (String(rawIssue.fixed_version?.name || '').toLowerCase().includes(queryLower)) return true;
    const statusMeta = this.client.resolveStatusMetadata(rawIssue.status);
    if (String(statusMeta?.name || '').toLowerCase().includes(queryLower)) return true;
    if (String(statusMeta?.displayLabelZh || '').toLowerCase().includes(queryLower)) return true;
    if (Array.isArray(rawIssue.custom_fields)) {
      for (const cf of rawIssue.custom_fields) {
        const val = Array.isArray(cf?.value) ? cf.value.join(' ') : String(cf?.value ?? '');
        if (val.toLowerCase().includes(queryLower)) return true;
      }
    }
    return false;
  }

  /**
   * Lists sprint issues, filters unindexed `cf_*` in memory, derives single-source `trackerCounts` & `sprintProgress` (`INV-2`),
   * and optionally constructs the bounded `parent_id` spanning forest (`INV-5`).
   */
  async listIssues({
    versionId = 'all',
    scope = 'sole',
    q = '',
    includeHierarchy = false,
    includeClosed = true,
    statusIds = [],
    statusColumn = '',
  } = {}) {
    if (!VALID_SCOPES.has(scope)) {
      throw new DomainValidationError(`非法经办范围参数: ${scope}`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    const normalizedStatusIds = Array.isArray(statusIds) ? statusIds.map(Number) : [];
    for (const sid of normalizedStatusIds) {
      if (!Number.isInteger(sid) || sid <= 0) {
        throw new DomainValidationError(`非法状态过滤 ID: ${sid}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }
    const normalizedColumn = String(statusColumn || '').trim().toLowerCase();
    if (normalizedColumn && !VALID_STATUS_COLUMNS.has(normalizedColumn)) {
      throw new DomainValidationError(`非法状态分列参数: ${statusColumn}`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }

    const [currentUser, pool, myHoursByIssue] = await Promise.all([
      this.client.getCurrentUser(),
      this.client.fetchSprintIssuePool({
        versionId,
        scope,
        includeClosed: Boolean(includeClosed),
        includeRelations: Boolean(includeHierarchy),
      }),
      this._getRecentMyHoursMap(),
      this.client.getIssueStatuses(),
    ]);

    const queryLower = String(q || '').trim().toLowerCase();
    let filteredRaw = queryLower
      ? pool.rawIssues.filter((iss) => this._matchesQuery(iss, queryLower))
      : pool.rawIssues;

    if (normalizedStatusIds.length > 0) {
      const idSet = new Set(normalizedStatusIds);
      filteredRaw = filteredRaw.filter((iss) => idSet.has(Number(iss.status?.id)));
    }
    if (normalizedColumn) {
      filteredRaw = filteredRaw.filter(
        (iss) => this.client.resolveStatusMetadata(iss.status).columnKey === normalizedColumn
      );
    }

    const hydrated = await this.hierarchy.hydrateIssuesAndForest({
      seedRawIssues: filteredRaw,
      currentUserId: currentUser.id,
      myHoursByIssue,
      buildHierarchy: Boolean(includeHierarchy),
      expandChildrenForIds: includeHierarchy
        ? filteredRaw.slice(0, 8).map((iss) => Number(iss.id))
        : [],
    });

    // Single-source-of-truth counts derived strictly from `hydrated.issues` (`INV-2`)
    const trackerCounts = { 0: hydrated.issues.length };
    for (const t of DBACKUP2_TRACKERS) {
      trackerCounts[t.id] = 0;
    }
    let doneCount = 0;
    for (const iss of hydrated.issues) {
      trackerCounts[iss.tracker.id] = (trackerCounts[iss.tracker.id] || 0) + 1;
      if (iss.status.isClosed || isIssueStatusResolvedOrClosed(iss.status.id, iss.status.name)) {
        doneCount += 1;
      }
    }

    return {
      issues: hydrated.issues,
      trackerCounts,
      sprintProgress: {
        doneCount,
        totalCount: hydrated.issues.length,
      },
      ...(includeHierarchy ? { hierarchyRoots: hydrated.hierarchyRoots } : {}),
      hierarchyTruncated: hydrated.hierarchyTruncated,
      poolTruncated: pool.poolTruncated,
      totalUpstreamCount: pool.totalUpstreamCount,
    };
  }

  /**
   * Single-flight coalesced, 45s-cached incremental activity digest across assigned/watched/reported issues.
   * Excludes updates whose latest journal entry was authored by `currentUser.id` to avoid self-notification noise.
   */
  async getActivityDigest({ since = '' } = {}) {
    const now = this.nowFn();
    const serverTimeIso = new Date(now).toISOString();
    const trimmedSince = String(since || '').trim();
    const parsedSinceMs = trimmedSince ? Date.parse(trimmedSince) : NaN;
    const effectiveSinceMs = Number.isFinite(parsedSinceMs) ? parsedSinceMs : now - 24 * 3600_000;
    const sinceYmd = formatShanghaiDate(effectiveSinceMs - 86_400_000);
    const cacheKey = `${sinceYmd}:${Number.isFinite(parsedSinceMs) ? Math.floor(parsedSinceMs / 1000) : 'init'}`;

    const cached = this._activityDigestCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const inflight = this._inFlightDigest.get(cacheKey);
    if (inflight) {
      return await inflight;
    }

    const promise = (async () => {
      const currentUser = await this.client.getCurrentUser();
      const settled = await Promise.allSettled([
        this.client.fetchRecentUpdatedIssues({ sinceYmd, roleParam: 'assigned_to_id', limit: 30 }),
        this.client.fetchRecentUpdatedIssues({ sinceYmd, roleParam: 'watcher_id', limit: 30 }),
        this.client.fetchRecentUpdatedIssues({ sinceYmd, roleParam: 'author_id', limit: 30 }),
      ]);
      const failed = settled.filter((r) => r.status === 'rejected');
      if (failed.length === settled.length) {
        throw failed[0].reason;
      }
      const isPartial = failed.length > 0;
      const [assignedList, watchedList, reportedList] = settled.map((r) => (r.status === 'fulfilled' ? r.value : []));

      const byId = new Map();
      const ingest = (list, roleHint) => {
        for (const raw of list) {
          const id = Number(raw?.id);
          if (!Number.isInteger(id) || id <= 0) continue;
          if (!byId.has(id)) {
            byId.set(id, { raw, roleHint });
          }
        }
      };
      ingest(assignedList, 'assigned');
      ingest(watchedList, 'watched');
      ingest(reportedList, 'reported');

      const candidates = [...byId.values()]
        .filter(({ raw }) => {
          const ts = Date.parse(String(raw.updated_on || ''));
          if (!Number.isFinite(ts)) return false;
          return Number.isFinite(parsedSinceMs) ? ts > parsedSinceMs : true;
        })
        .sort((a, b) => Date.parse(b.raw.updated_on || 0) - Date.parse(a.raw.updated_on || 0))
        .slice(0, 15);

      const items = [];
      for (let i = 0; i < candidates.length; i += 1) {
        const { raw, roleHint } = candidates[i];
        const statusMeta = this.client.resolveStatusMetadata(raw.status);
        let actorName = String(raw.author?.name || raw.assigned_to?.name || '');
        let summaryKind = 'updated';
        if (i < 5) {
          try {
            const detail = await this.client.getRawIssueDetail(raw.id);
            const journals = Array.isArray(detail?.journals) ? detail.journals : [];
            const lastJournal = journals.length > 0 ? journals[journals.length - 1] : null;
            if (lastJournal) {
              if (Number(lastJournal.user?.id) === currentUser.id) {
                continue;
              }
              actorName = String(lastJournal.user?.name || actorName);
              const hasNotes = Boolean(String(lastJournal.notes || '').trim());
              const hasStatusChange =
                Array.isArray(lastJournal.details) &&
                lastJournal.details.some((d) => d.property === 'attr' && d.name === 'status_id');
              summaryKind =
                hasStatusChange && hasNotes
                  ? 'status_and_comment'
                  : hasStatusChange
                    ? 'status'
                    : hasNotes
                      ? 'comment'
                      : 'updated';
            } else if (Number(raw.author?.id) === currentUser.id && trimmedSince && raw.created_on === raw.updated_on) {
              continue;
            }
          } catch {
            // Non-fatal fallback
          }
        }
        items.push({
          id: Number(raw.id),
          subject: String(raw.subject || ''),
          status: statusMeta,
          updatedOnUtc: String(raw.updated_on || ''),
          actorName,
          summaryKind,
          roleHint,
        });
      }

      const result = { serverTimeIso, items, ...(isPartial ? { partial: true } : {}) };
      if (!isPartial) {
        if (this._activityDigestCache.size > 32) {
          this._activityDigestCache.clear();
        }
        this._activityDigestCache.set(cacheKey, {
          expiresAt: this.nowFn() + ACTIVITY_DIGEST_TTL_MS,
          value: result,
        });
      }
      return result;
    })();

    this._inFlightDigest.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (this._inFlightDigest.get(cacheKey) === promise) {
        this._inFlightDigest.delete(cacheKey);
      }
    }
  }

  async _hydrateRawDetail(rawIssue, { wikiPage, includeWiki = false, workspaceRoot = null } = {}) {
    const [currentUser, myHoursByIssue] = await Promise.all([
      this.client.getCurrentUser(),
      this._getRecentMyHoursMap(),
      this.client.getIssueStatuses(),
    ]);

    const summary = this.client.mapRawIssueToSummary(rawIssue, currentUser.id, myHoursByIssue);

    // Hydrate external relation targets so `isResolved` and `targetSubject` are accurate
    const summaryById = new Map([[summary.id, summary]]);
    if (Array.isArray(rawIssue.relations) && rawIssue.relations.length > 0) {
      const targetIds = [];
      for (const r of rawIssue.relations) {
        const a = Number(r?.issue_id);
        const b = Number(r?.issue_to_id);
        if (a > 0 && a !== summary.id) targetIds.push(a);
        if (b > 0 && b !== summary.id) targetIds.push(b);
      }
      if (targetIds.length > 0) {
        const relatedRaw = await this.client.fetchIssuesByIds(targetIds);
        for (const item of relatedRaw) {
          summaryById.set(Number(item.id), this.client.mapRawIssueToSummary(item, currentUser.id, myHoursByIssue));
        }
      }
      summary.relations = normalizeIssueRelations(summary.id, rawIssue.relations, summaryById);
    }

    const attachments = Array.isArray(rawIssue.attachments)
      ? rawIssue.attachments.map((att) => ({
          id: Number(att.id),
          filename: String(att.filename || ''),
          filesize: Number(att.filesize || 0),
          contentType: String(att.content_type || 'application/octet-stream'),
          createdOnUtc: String(att.created_on || ''),
          authorName: String(att.author?.name || ''),
          proxyDownloadUrl: `/api/redmine/attachments/${Number(att.id)}`,
        }))
      : [];

    const rawDescriptionTextile = String(rawIssue.description || '');
    const descRendered = await this.codec.renderTextileToSafeHtml(rawDescriptionTextile, { attachments });

    const rawJournals = Array.isArray(rawIssue.journals) ? rawIssue.journals : [];
    const journals = await Promise.all(
      rawJournals.map(async (j) => {
        const rawNotes = String(j.notes || '');
        const rendered = rawNotes.trim()
          ? await this.codec.renderTextileToSafeHtml(rawNotes, { attachments })
          : { renderedHtml: '' };
        const propertyChanges = Array.isArray(j.details)
          ? j.details.map((d) => ({
              property: String(d.property || ''),
              name: String(d.name || ''),
              ...(d.old_value !== undefined && d.old_value !== null ? { oldValue: String(d.old_value) } : {}),
              ...(d.new_value !== undefined && d.new_value !== null ? { newValue: String(d.new_value) } : {}),
            }))
          : [];
        return {
          id: Number(j.id),
          user: {
            id: Number(j.user?.id || 0),
            name: String(j.user?.name || '未知用户'),
          },
          createdOnUtc: String(j.created_on || ''),
          rawNotesTextile: rawNotes,
          renderedNotesHtml: rendered.renderedHtml,
          propertyChanges,
        };
      })
    );

    const { allowedStatuses, allowedStatusesSource } = this.transitions.extractAllowedStatuses(rawIssue);

    let linkedWiki;
    const targetWikiTitle =
      typeof wikiPage === 'string' && wikiPage.trim()
        ? wikiPage.trim()
        : includeWiki
          ? extractFirstWikiLink(rawDescriptionTextile)
          : null;

    if (targetWikiTitle) {
      try {
        const wp = await this.client.getWikiPage(targetWikiTitle);
        if (wp) {
          const wikiRender = await this.codec.renderTextileToSafeHtml(wp.rawTextile, {
            attachments: wp.attachments || [],
          });
          linkedWiki = {
            ...wp,
            renderedHtml: wikiRender.renderedHtml,
          };
        }
      } catch {
        // Leave linkedWiki undefined if referenced wiki page does not exist or is restricted
      }
    }

    const triageNote = await this.triageNotes.readNote(summary.id, { workspaceRoot });

    return {
      ...summary,
      rawDescriptionTextile,
      renderedDescriptionHtml: descRendered.renderedHtml,
      krokiFallbackBlocks: descRendered.krokiFallbackBlocks,
      attachments,
      journals,
      allowedStatuses,
      allowedStatusesSource,
      ...(linkedWiki ? { linkedWiki } : {}),
      triageNote,
    };
  }

  async getIssueDetail(issueId, { wikiPage, includeWiki = false, includeSubtree = false, workspaceRoot = null } = {}) {
    const raw = await this.client.getRawIssueDetail(issueId);
    const detail = await this._hydrateRawDetail(raw, { wikiPage, includeWiki, workspaceRoot });
    if (!includeSubtree) {
      return { issue: detail };
    }
    const [currentUser, myHoursByIssue] = await Promise.all([
      this.client.getCurrentUser(),
      this._getRecentMyHoursMap(),
    ]);
    const subtree = await this.hierarchy.buildSingleIssueSubtree(raw, currentUser.id, myHoursByIssue);
    return { issue: detail, subtree };
  }

  async updateIssue(issueId, body = {}, { workspaceRoot = null } = {}) {
    return await this.transitions.updateIssueGuarded({
      issueId,
      statusId: body.statusId,
      statusName: body.statusName,
      customFields: body.customFields,
      commentMd: body.commentMd,
      appendAiNote: Boolean(body.appendAiNote ?? false),
      uploads: body.uploads,
      expectedUpdatedOnUtc: body.expectedUpdatedOnUtc,
      hydrateDetailFn: (raw) => this._hydrateRawDetail(raw, { workspaceRoot }),
      nowMs: this.nowFn(),
    });
  }

  async addComment(issueId, { markdown, appendAiNote = true, workspaceRoot = null }) {
    const md = String(markdown ?? '').trim();
    if (!md) {
      throw new DomainValidationError('评论内容不能为空', {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    const textile = this.codec.markdownToTextile(md, { appendAiNote });
    const updatedIssue = await this.updateIssue(
      issueId,
      { commentMd: md, appendAiNote },
      { workspaceRoot }
    );
    const lastJournal =
      updatedIssue.journals.length > 0
        ? updatedIssue.journals[updatedIssue.journals.length - 1]
        : null;
    return {
      journalId: lastJournal ? lastJournal.id : 0,
      textile,
      issue: updatedIssue,
    };
  }

  async createTestSubissue(parentIssueId, body = {}, { workspaceRoot = null } = {}) {
    return await this.transitions.createTestSubissueGuarded({
      parentIssueId,
      subject: body.subject,
      cf_56: body.cf_56,
      cf_127: body.cf_127,
      assigneeId: body.assigneeId,
      hydrateDetailFn: (raw) => this._hydrateRawDetail(raw, { workspaceRoot }),
    });
  }

  async getTriageNote(issueId, { workspaceRoot = null } = {}) {
    return await this.triageNotes.readNote(issueId, { workspaceRoot });
  }

  async saveTriageNote(issueId, body = {}, { workspaceRoot = null } = {}) {
    return await this.triageNotes.writeNote(
      issueId,
      {
        readiness: body.readiness,
        changeProposal: body.changeProposal,
        contentMd: body.contentMd,
      },
      { workspaceRoot }
    );
  }

  async previewMarkdown(body = {}) {
    const md = String(body.markdown ?? '');
    if (Buffer.byteLength(md, 'utf8') > 1024 * 1024) {
      throw new DomainValidationError('预览文本体积超过 1MB 上限', {
        statusCode: 400,
        code: 'PAYLOAD_TOO_LARGE',
      });
    }
    return await this.codec.previewMarkdown(md, {
      appendAiNote: Boolean(body.appendAiNote ?? false),
    });
  }

  async getTimesheet(fromYmd, toYmd) {
    let candidateIssues = [];
    try {
      const currentUser = await this.client.getCurrentUser();
      const pool = await this.client.fetchSprintIssuePool({ versionId: 'all', scope: 'collab' });
      candidateIssues = pool.rawIssues.map((r) => this.client.mapRawIssueToSummary(r, currentUser.id));
    } catch {
      // Optional enrichment for issue subjects & backfill suggestion
    }
    return await this.timesheet.getTimesheetRange(fromYmd, toYmd, { candidateIssues });
  }

  async commitTimesheet(body = {}) {
    const res = await this.timesheet.commitTimesheetBatch({
      batchIdempotencyKey: body.batchIdempotencyKey,
      allowOverQuota: Boolean(body.allowOverQuota ?? false),
      entries: body.entries,
    });
    this.invalidateHoursCache();
    return res;
  }
}
