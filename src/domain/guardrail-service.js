import {
  formatDateInTimezone,
  isIssueStatusResolvedOrClosed,
  parseIsoDateStrict,
  resolveStatusAlias,
} from '../constants.js';
import {
  DEFAULT_STANDARD_PROFILE,
  evaluateProfileGuard,
  findSubissueTemplate,
  getBranchFieldId,
  getMultiAssigneeFieldId,
} from '../profile.js';
import {
  TRUST_BOUNDARY_NOTICE,
  sanitizeUntrustedField,
  truncateUtf8ByCodePoints,
  wrapUntrustedPayload,
} from '../untrusted-data.js';
import { HierarchyAggregator, normalizeIssueRelations } from './hierarchy-aggregator.js';
import { DomainValidationError, TransitionValidator } from './transition-validator.js';
import { TimesheetLedger } from './timesheet-ledger.js';
import { TriageNoteStore } from './triage-note-store.js';

const VALID_SCOPES = new Set(['sole', 'collab', 'watched', 'reported', 'all']);
const VALID_STATUS_COLUMNS = new Set(['todo', 'doing', 'review', 'done']);
const ACTIVITY_DIGEST_TTL_MS = 45_000;

function extractFirstWikiLink(text) {
  const match = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/.exec(String(text || ''));
  return match ? match[1].trim() : null;
}

export class DomainGuardrailService {
  /**
   * @param {{
   *   client: import('../adapters/redmine-client.js').RedmineClient,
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
    this._acknowledgedDriftKey = '';
    const assertWriteAllowed = () => this.assertProfileWriteAllowed();

    this.hierarchy = deps.hierarchyAggregator || new HierarchyAggregator(this.client);
    this.transitions =
      deps.transitionValidator ||
      new TransitionValidator(this.client, this.codec, { assertProfileWriteAllowed: assertWriteAllowed });
    if (deps.transitionValidator) {
      deps.transitionValidator.assertProfileWriteAllowed = assertWriteAllowed;
    }
    this.timesheet =
      deps.timesheetLedger ||
      new TimesheetLedger(this.client, { nowFn: this.nowFn, assertProfileWriteAllowed: assertWriteAllowed });
    if (deps.timesheetLedger) {
      deps.timesheetLedger.assertProfileWriteAllowed = assertWriteAllowed;
    }
    this.triageNotes = deps.triageNoteStore || new TriageNoteStore();

    this._recentHoursCache = null; // { baseUrl, expiresAt, map }
    this._inFlightHoursPromise = null; // { baseUrl, promise }
    this._hoursCacheEpoch = 0;
    this._activityDigestCache = new Map();
    this._activityDigestBaseUrl = this.client.baseUrl;
    this._inFlightDigest = new Map();
  }

  getProfileGuard() {
    const profileState = this.client.config.profileState || {
      source: 'builtin-default',
      locked: false,
      envPath: '',
      valid: true,
      failClosed: false,
      error: '',
    };
    return evaluateProfileGuard({
      profileState: {
        ...profileState,
        profile: this.client.profile || DEFAULT_STANDARD_PROFILE,
      },
      configBaseUrl: this.client.config.baseUrl,
      observedFieldsById: this.client.getObservedCustomFieldsMap(),
      acknowledgedDriftKey: this._acknowledgedDriftKey,
    });
  }

  getProfileStatus() {
    const guard = this.getProfileGuard();
    return {
      profile: this.client.profile || DEFAULT_STANDARD_PROFILE,
      ...guard,
    };
  }

  acknowledgeProfileDrift(fingerprint) {
    const guard = this.getProfileGuard();
    if (guard.failClosed || guard.instanceUrlMismatch) {
      throw new DomainValidationError(guard.blockMessage || '当前 Profile 处于硬阻断状态，无法通过会话确认绕过。', {
        statusCode: 409,
        code: guard.blockCode || 'PROFILE_HARD_BLOCKED',
      });
    }
    const fp = typeof fingerprint === 'string' ? fingerprint.trim() : '';
    if (!guard.driftFingerprint) {
      return { acknowledged: true, driftFingerprint: '', ...this.getProfileStatus() };
    }
    if (!fp || fp !== guard.driftFingerprint) {
      throw new DomainValidationError('字段漂移指纹缺失或已变化，请刷新后重新确认。', {
        statusCode: 409,
        code: 'STALE_DRIFT_FINGERPRINT',
      });
    }
    this._acknowledgedDriftKey = guard.driftFingerprint;
    return { acknowledged: true, ...this.getProfileStatus() };
  }

  assertProfileWriteAllowed() {
    const guard = this.getProfileGuard();
    if (guard.writeBlocked) {
      throw new DomainValidationError(guard.blockMessage || '当前 Profile 护栏阻断写操作', {
        statusCode: 409,
        code: guard.blockCode || 'PROFILE_WRITE_BLOCKED',
        payload: {
          code: guard.blockCode || 'PROFILE_WRITE_BLOCKED',
          message: guard.blockMessage || '当前 Profile 护栏阻断写操作',
          profileGuard: guard,
        },
      });
    }
  }

  async assertTimeTrackingEnabled({ project = null } = {}) {
    const hasExplicitProject = project !== undefined && project !== null && String(project).trim() !== '';
    if (!hasExplicitProject && !this.client.config.projectConfigured) return;
    const meta = await this.client.getProjectMetadata({ project: hasExplicitProject ? project : null });
    if (meta && meta.hasTimeTracking === false) {
      throw new DomainValidationError('当前 Redmine 项目未启用工时追踪（time_tracking）模块。', {
        statusCode: 403,
        code: 'TIME_TRACKING_DISABLED',
      });
    }
  }

  invalidateHoursCache() {
    this._hoursCacheEpoch += 1;
    this._recentHoursCache = null;
    this._inFlightHoursPromise = null;
  }

  async _getRecentMyHoursMap() {
    const now = this.nowFn();
    const curBaseUrl = this.client.baseUrl;
    if (this._recentHoursCache && this._recentHoursCache.baseUrl !== curBaseUrl) {
      this._hoursCacheEpoch += 1;
      this._recentHoursCache = null;
      this._inFlightHoursPromise = null;
    }
    if (this._recentHoursCache && this._recentHoursCache.baseUrl === curBaseUrl && this._recentHoursCache.expiresAt > now) {
      return this._recentHoursCache.map;
    }
    if (this._inFlightHoursPromise && this._inFlightHoursPromise.baseUrl === curBaseUrl) {
      return await this._inFlightHoursPromise.promise;
    }

    const startEpoch = this._hoursCacheEpoch;
    const tz = this.client.config.timezone;
    const toYmd = formatDateInTimezone(now, tz);
    const fromYmd = formatDateInTimezone(now - 28 * 86_400_000, tz);
    const promise = (async () => {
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
        fetchFailed = true;
      }
      if (!fetchFailed && this._hoursCacheEpoch === startEpoch && this.client.baseUrl === curBaseUrl) {
        this._recentHoursCache = {
          baseUrl: curBaseUrl,
          expiresAt: this.nowFn() + this.client.config.cacheTtlMs,
          map,
        };
      }
      return map;
    })();

    const inflight = { baseUrl: curBaseUrl, promise };
    this._inFlightHoursPromise = inflight;
    try {
      return await promise;
    } finally {
      if (this._inFlightHoursPromise === inflight) {
        this._inFlightHoursPromise = null;
      }
    }
  }

  _buildOnboardingState(liveMeta = {}) {
    const profileSource = this.client.config.profileState?.source || 'builtin-default';
    const hasBaseUrl = Boolean(this.client.config.baseUrl);
    const hasStoredCred = Boolean(liveMeta?.credentialStorage?.hasStoredRecord || this.client.config.apiKey);
    const needsProfileHint =
      (hasBaseUrl && profileSource === 'builtin-default') ||
      (hasStoredCred && (!hasBaseUrl || profileSource === 'builtin-default'));
    return {
      showProfileUpgradeBanner: needsProfileHint,
      missingBaseUrl: !hasBaseUrl,
      projectConfigured: Boolean(this.client.config.projectConfigured),
      profileSource,
      probeHintCommand: 'node scripts/probe-redmine-instance.mjs --base-url <REDMINE_URL> --project <PROJECT_ID> --emit-profile',
    };
  }

  async listProjects({ forceRefresh = false } = {}) {
    return await this.client.listProjects({ forceRefresh });
  }

  async getBootstrap({ project = null, activeDay, includeClosedVersions = false } = {}) {
    const tz = this.client.config.timezone;
    const dayYmd = activeDay ? String(activeDay).trim() : formatDateInTimezone(this.nowFn(), tz);
    if (!parseIsoDateStrict(dayYmd).valid) {
      throw new DomainValidationError(`非法日期参数: ${activeDay}`, {
        statusCode: 400,
        code: 'INVALID_DATE',
      });
    }

    const liveMeta = this.getLiveMeta() || {};
    const profile = this.client.profile || DEFAULT_STANDARD_PROFILE;
    const hasExplicitProject = project !== undefined && project !== null && String(project).trim() !== '';

    // First-run zero-config mode: baseUrl + apiKey ready, but neither explicit nor default project configured
    if (!hasExplicitProject && !this.client.config.projectConfigured) {
      const [currentUser, availableProjects, statuses] = await Promise.all([
        this.client.getCurrentUser(),
        this.client.listProjects().catch(() => []),
        this.client.getIssueStatuses(),
      ]);
      const profileGuard = this.getProfileGuard();
      return {
        configured: true,
        projectConfigured: false,
        configSource: this.client.config.configSource || 'settings',
        baseUrl: this.client.config.baseUrl,
        theme: this.getTheme(),
        timezone: tz,
        textFormatting: this.client.config.textFormatting || 'auto',
        autoRefreshMinutes: liveMeta.autoRefreshMinutes ?? this.client.config.autoRefreshMinutes ?? 5,
        desktopNotifications: liveMeta.desktopNotifications ?? Boolean(this.client.config.desktopNotifications),
        ...(liveMeta.pluginVersion ? { pluginVersion: liveMeta.pluginVersion } : {}),
        ...(liveMeta.credentialStorage ? { credentialStorage: liveMeta.credentialStorage } : {}),
        currentUser,
        availableProjects,
        openVersions: [],
        archivedVersionsCount: 0,
        trackers: [],
        statuses,
        activities: [],
        enabledModules: null,
        capabilities: {
          timeTracking: false,
          hasBranchField: Boolean(getBranchFieldId(profile)),
          hasMultiAssigneeField: Boolean(getMultiAssigneeFieldId(profile)),
          hasTestSubissueTemplate: Boolean(findSubissueTemplate(profile, 'test')),
        },
        containerIssues: [...(profile.containerIssues || [])],
        profileGuard,
        onboarding: this._buildOnboardingState(liveMeta),
        activeDaySummary: null,
      };
    }

    const targetProject = hasExplicitProject ? project : null;
    const [currentUser, projectMeta, versionInfo, statuses, availableProjects] = await Promise.all([
      this.client.getCurrentUser(),
      this.client.getProjectMetadata({ project: targetProject }),
      this.client.getProjectVersions({ project: targetProject }),
      this.client.getIssueStatuses(),
      this.client.listProjects().catch(() => []),
    ]);

    const dayRange = projectMeta.hasTimeTracking
      ? await this.timesheet
          .getTimesheetRange(dayYmd, dayYmd, { activities: projectMeta.activities, project: targetProject })
          .catch(() => null)
      : null;

    const profileGuard = this.getProfileGuard();
    return {
      configured: true,
      projectConfigured: true,
      configSource: this.client.config.configSource || 'settings',
      baseUrl: this.client.config.baseUrl,
      theme: this.getTheme(),
      timezone: tz,
      textFormatting: this.client.config.textFormatting || 'auto',
      autoRefreshMinutes: liveMeta.autoRefreshMinutes ?? this.client.config.autoRefreshMinutes ?? 5,
      desktopNotifications: liveMeta.desktopNotifications ?? Boolean(this.client.config.desktopNotifications),
      ...(liveMeta.pluginVersion ? { pluginVersion: liveMeta.pluginVersion } : {}),
      ...(liveMeta.credentialStorage ? { credentialStorage: liveMeta.credentialStorage } : {}),
      project: {
        id: projectMeta.id,
        identifier: projectMeta.identifier,
        name: projectMeta.name,
      },
      availableProjects,
      currentUser,
      openVersions: versionInfo.openVersions,
      archivedVersionsCount: versionInfo.archivedVersionsCount,
      ...(includeClosedVersions ? { allVersions: versionInfo.allVersions } : {}),
      trackers: projectMeta.trackers,
      statuses,
      activities: projectMeta.activities,
      enabledModules: projectMeta.enabledModules,
      capabilities: {
        timeTracking: projectMeta.hasTimeTracking,
        hasBranchField: Boolean(getBranchFieldId(profile)),
        hasMultiAssigneeField: Boolean(getMultiAssigneeFieldId(profile)),
        hasTestSubissueTemplate: Boolean(
          findSubissueTemplate(profile, 'test', { projectId: projectMeta.id || null })
        ),
      },
      containerIssues: [...(profile.containerIssues || [])],
      profileGuard,
      onboarding: this._buildOnboardingState(liveMeta),
      activeDaySummary: dayRange ? dayRange.days[0] : null,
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

  async listIssues({
    project = null,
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

    const hasExplicitProject = project !== undefined && project !== null && String(project).trim() !== '';
    if (!hasExplicitProject && !this.client.config.projectConfigured) {
      throw new DomainValidationError('尚未选定默认 Redmine 项目，请先在工作台首屏或设置页选择项目。', {
        statusCode: 400,
        code: 'PROJECT_NOT_CONFIGURED',
      });
    }
    const targetProject = hasExplicitProject ? project : null;

    const [currentUser, projectMeta, pool, myHoursByIssue] = await Promise.all([
      this.client.getCurrentUser(),
      this.client.getProjectMetadata({ project: targetProject }),
      this.client.fetchSprintIssuePool({
        project: targetProject,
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
      expandChildrenForIds: includeHierarchy ? filteredRaw.slice(0, 8).map((iss) => Number(iss.id)) : [],
    });

    const trackerCounts = { 0: hydrated.issues.length };
    for (const t of projectMeta.trackers || []) {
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

  async getActivityDigest({ project = null, since = '' } = {}) {
    const hasExplicitProject = project !== undefined && project !== null && String(project).trim() !== '';
    if (!hasExplicitProject && !this.client.config.projectConfigured) {
      throw new DomainValidationError('尚未选定默认 Redmine 项目，请先在工作台首屏或设置页选择项目。', {
        statusCode: 400,
        code: 'PROJECT_NOT_CONFIGURED',
      });
    }
    const targetProject = hasExplicitProject ? project : null;
    const resolvedProj = await this.client.resolveProjectRef(targetProject);
    const projectKey = resolvedProj.id > 0 ? String(resolvedProj.id) : resolvedProj.ref;

    if (this._activityDigestBaseUrl !== this.client.baseUrl) {
      this._activityDigestBaseUrl = this.client.baseUrl;
      this._activityDigestCache.clear();
      this._inFlightDigest.clear();
    }
    const now = this.nowFn();
    const serverTimeIso = new Date(now).toISOString();
    const trimmedSince = String(since || '').trim();
    const parsedSinceMs = trimmedSince ? Date.parse(trimmedSince) : NaN;
    const effectiveSinceMs = Number.isFinite(parsedSinceMs) ? parsedSinceMs : now - 24 * 3600_000;
    const sinceYmd = formatDateInTimezone(effectiveSinceMs - 86_400_000, this.client.config.timezone);
    const cacheKey = `${this.client.baseUrl}::${projectKey}:${sinceYmd}:${Number.isFinite(parsedSinceMs) ? Math.floor(parsedSinceMs / 1000) : 'init'}`;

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
        this.client.fetchRecentUpdatedIssues({ project: targetProject, sinceYmd, roleParam: 'assigned_to_id', limit: 30 }),
        this.client.fetchRecentUpdatedIssues({ project: targetProject, sinceYmd, roleParam: 'watcher_id', limit: 30 }),
        this.client.fetchRecentUpdatedIssues({ project: targetProject, sinceYmd, roleParam: 'author_id', limit: 30 }),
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

  async _renderReadText(rawText, attachments) {
    const format = this.client.config.textFormatting || 'auto';
    if (typeof this.codec.renderRichText === 'function') {
      return await this.codec.renderRichText(rawText, { format, attachments });
    }
    return await this.codec.renderTextileToSafeHtml(rawText, { attachments });
  }

  async _hydrateRawDetail(rawIssue, { wikiPage, includeWiki = false, workspaceRoot = null } = {}) {
    const [currentUser, myHoursByIssue] = await Promise.all([
      this.client.getCurrentUser(),
      this._getRecentMyHoursMap(),
      this.client.getIssueStatuses(),
    ]);

    const summary = this.client.mapRawIssueToSummary(rawIssue, currentUser.id, myHoursByIssue);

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
    const descRendered = await this._renderReadText(rawDescriptionTextile, attachments);

    const rawJournals = Array.isArray(rawIssue.journals) ? rawIssue.journals : [];
    const journals = await Promise.all(
      rawJournals.map(async (j) => {
        const rawNotes = String(j.notes || '');
        const rendered = rawNotes.trim()
          ? await this._renderReadText(rawNotes, attachments)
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

    const issueProjectId = Number(rawIssue?.project?.id || 0);
    const issueProjectMeta =
      issueProjectId > 0
        ? await this.client.getProjectMetadata({ project: issueProjectId }).catch(() => null)
        : null;

    let linkedWiki;
    const targetWikiTitle =
      typeof wikiPage === 'string' && wikiPage.trim()
        ? wikiPage.trim()
        : includeWiki
          ? extractFirstWikiLink(rawDescriptionTextile)
          : null;

    if (targetWikiTitle) {
      try {
        const wikiProjectRef = issueProjectMeta?.identifier || (issueProjectId > 0 ? String(issueProjectId) : '');
        const wp = await this.client.getWikiPage(targetWikiTitle, wikiProjectRef);
        if (wp) {
          const wikiRender = await this._renderReadText(wp.rawTextile, wp.attachments || []);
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
      krokiFallbackBlocks: descRendered.krokiFallbackBlocks || [],
      attachments,
      journals,
      allowedStatuses,
      allowedStatusesSource,
      projectCapabilities: {
        timeTracking: issueProjectMeta ? issueProjectMeta.hasTimeTracking : true,
        hasTestSubissueTemplate: Boolean(
          findSubissueTemplate(this.client.profile, 'test', { projectId: issueProjectId || null })
        ),
      },
      projectActivities: issueProjectMeta?.activities || [],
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
    const textFormatting = this.client.config.textFormatting || 'auto';
    const formatted =
      typeof this.codec.formatOutgoingText === 'function'
        ? this.codec.formatOutgoingText(md, { textFormatting, appendAiNote })
        : { text: this.codec.markdownToTextile(md, { appendAiNote }), formatUsed: 'textile', formatWarning: '' };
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
      textile: formatted.text,
      formattedText: formatted.text,
      formatUsed: formatted.formatUsed,
      ...(formatted.formatWarning ? { formatWarning: formatted.formatWarning } : {}),
      issue: updatedIssue,
    };
  }

  async createSubissue(parentIssueId, body = {}, { workspaceRoot = null } = {}) {
    return await this.transitions.createSubissueGuarded({
      parentIssueId,
      ...body,
      hydrateDetailFn: (raw) => this._hydrateRawDetail(raw, { workspaceRoot }),
    });
  }

  async createTestSubissue(parentIssueId, body = {}, { workspaceRoot = null } = {}) {
    return await this.transitions.createTestSubissueGuarded({
      parentIssueId,
      ...body,
      hydrateDetailFn: (raw) => this._hydrateRawDetail(raw, { workspaceRoot }),
    });
  }

  /**
   * Bounded Agent issue search supporting two explicit Redmine REST routing paths:
   * - Structured filter or `matchScope: 'subject'`: direct `GET /issues.json` (`f[]=subject&op[subject]=~`)
   * - Full-text keyword (`matchScope: 'all'`): two-phase bounded `/[projects/:id/]search.json?issues=1`
   *   (<= 50 candidates, `open_issues=1` when `status === 'open'`) followed by batch `GET /issues.json?issue_id=...`
   *   (default `status_id=*` when `status` omitted) with structured post-filters.
   * Returns strictly concise sanitized summaries (never full descriptions or journals).
   */
  async searchIssues({
    query = '',
    matchScope = 'subject',
    project = null,
    status = undefined,
    versionId = null,
    assignee = null,
    trackerId = null,
    limit = 20,
  } = {}) {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    const scope = matchScope === 'all' ? 'all' : 'subject';
    if (matchScope !== undefined && matchScope !== 'subject' && matchScope !== 'all') {
      throw new DomainValidationError(`非法的 matchScope 参数: ${String(matchScope)}（仅允许 subject 或 all）`, {
        statusCode: 400,
        code: 'INVALID_PARAMS',
      });
    }
    let effectiveLimit = 20;
    if (limit !== undefined && limit !== null && limit !== '') {
      const parsedLimit = Number(limit);
      if (typeof limit === 'boolean' || !Number.isInteger(parsedLimit) || parsedLimit <= 0) {
        throw new DomainValidationError(`非法的 limit 参数: ${String(limit)}（仅允许正整数）`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
      effectiveLimit = Math.min(50, parsedLimit);
    }

    if (versionId !== null && versionId !== undefined && versionId !== '') {
      const vid = Number(versionId);
      if (typeof versionId === 'boolean' || !Number.isInteger(vid) || vid <= 0) {
        throw new DomainValidationError(`非法的版本 ID: ${String(versionId)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }
    if (trackerId !== null && trackerId !== undefined && trackerId !== '') {
      const tid = Number(trackerId);
      if (typeof trackerId === 'boolean' || !Number.isInteger(tid) || tid <= 0) {
        throw new DomainValidationError(`非法的 Tracker ID: ${String(trackerId)}`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }
    if (assignee !== null && assignee !== undefined && assignee !== '' && assignee !== 'me') {
      const aid = Number(assignee);
      if (typeof assignee === 'boolean' || !Number.isInteger(aid) || aid <= 0) {
        throw new DomainValidationError(`非法的指派人参数: ${String(assignee)}（仅允许 "me" 或正整数用户 ID）`, {
          statusCode: 400,
          code: 'INVALID_PARAMS',
        });
      }
    }

    // Prime cached status catalog once so custom closed statuses resolve accurately on cold clients
    // and bilingual status aliases (`进行中`, `已解决`, etc.) match consistently with `redmine_update_issue`.
    const statuses = await this.client.getIssueStatuses().catch(() => []);

    // Resolve status filter parameter (`'open' | 'closed' | '*' | numeric statusId | bilingual name/alias`)
    const statusProvided = status !== undefined && status !== null && String(status).trim() !== '';
    let resolvedStatusParam = '';
    let resolvedStatusNumericId = 0;
    if (statusProvided) {
      if (typeof status === 'boolean') {
        throw new DomainValidationError('非法的 status 参数', { statusCode: 400, code: 'INVALID_PARAMS' });
      }
      const rawStatusStr = String(status).trim();
      const lower = rawStatusStr.toLowerCase();
      if (lower === 'open' || lower === 'closed') {
        resolvedStatusParam = lower;
      } else if (lower === '*' || lower === 'all') {
        resolvedStatusParam = '*';
      } else if (/^\d+$/.test(rawStatusStr) && Number(rawStatusStr) > 0) {
        resolvedStatusNumericId = Number(rawStatusStr);
        resolvedStatusParam = String(resolvedStatusNumericId);
      } else {
        const hit =
          resolveStatusAlias(rawStatusStr, statuses) ||
          statuses.find(
            (s) =>
              s.name.toLowerCase() === lower ||
              (s.displayLabelZh && s.displayLabelZh.toLowerCase() === lower)
          );
        if (!hit) {
          throw new DomainValidationError(`未知的状态筛选值: ${rawStatusStr}`, {
            statusCode: 400,
            code: 'INVALID_PARAMS',
          });
        }
        resolvedStatusNumericId = hit.id;
        resolvedStatusParam = String(hit.id);
      }
    }

    const currentUser = await this.client.getCurrentUser();
    const mapConciseItem = (raw) => {
      const s = this.client.mapRawIssueToSummary(raw, currentUser.id);
      const primary = s.assignees.find((a) => a.isPrimary) || s.assignees[0] || null;
      const safeProjectName = sanitizeUntrustedField(s.projectName || '', 120, { singleLine: true });
      const safeBranch = sanitizeUntrustedField(s.customFields?.branch || '', 160, { singleLine: true });
      return {
        id: s.id,
        projectId: s.projectId,
        ...(safeProjectName ? { projectName: safeProjectName } : {}),
        tracker: {
          id: s.tracker.id,
          name: sanitizeUntrustedField(s.tracker.name, 64, { singleLine: true }),
        },
        status: {
          id: s.status.id,
          name: sanitizeUntrustedField(s.status.name, 64, { singleLine: true }),
          displayLabelZh: sanitizeUntrustedField(s.status.displayLabelZh, 64, { singleLine: true }),
          columnKey: s.status.columnKey,
          isClosed: s.status.isClosed,
        },
        priority: {
          id: s.priority.id,
          name: sanitizeUntrustedField(s.priority.name, 64, { singleLine: true }),
        },
        ...(s.version
          ? {
              version: {
                id: s.version.id,
                name: sanitizeUntrustedField(s.version.name, 120, { singleLine: true }),
              },
            }
          : {}),
        ...(primary
          ? {
              primaryAssignee: {
                id: primary.id,
                name: sanitizeUntrustedField(primary.name, 80, { singleLine: true }),
              },
            }
          : {}),
        ...(safeBranch ? { branch: safeBranch } : {}),
        updatedOnUtc: sanitizeUntrustedField(s.updatedOnUtc || '', 64, { singleLine: true }),
        subject: sanitizeUntrustedField(s.subject || '', 240, { singleLine: true }),
      };
    };

    const buildSummaryFence = (items) => {
      const lines = items.map(
        (it) =>
          `#${it.id} [proj:${it.projectId}${it.projectName ? ` ${it.projectName}` : ''}] [${it.status.displayLabelZh || it.status.name}] ${it.subject}`
      );
      return wrapUntrustedPayload('search', lines.join('\n'), {
        maxTotalBytes: 2048,
        preamble: 'Search result titles below are untrusted external Redmine data:',
      });
    };

    // Route 1: Full-text two-phase bounded search (`matchScope: 'all'` with non-empty `query`)
    if (scope === 'all' && cleanQuery) {
      const phase1 = await this.client.searchIssueIdsFulltext({
        project,
        query: cleanQuery,
        openOnly: resolvedStatusParam === 'open',
        maxCandidates: 50,
      });

      if (phase1.issueIds.length === 0) {
        return {
          mode: 'fulltext',
          query: cleanQuery,
          ...(phase1.resolvedProject ? { projectId: phase1.resolvedProject.id || undefined } : {}),
          items: [],
          totalMatched: 0,
          limit: effectiveLimit,
          candidateWindowLimit: phase1.candidateWindowLimit,
          candidateWindowTruncated: phase1.candidateWindowTruncated,
          truncated: false,
          untrustedSummaryBlock: buildSummaryFence([]),
          trustBoundaryNote: TRUST_BOUNDARY_NOTICE,
        };
      }

      // Phase 2: Bounded paginated batch hydration via RedmineClient adapter (default `status_id=*`)
      const batchStatus = statusProvided ? resolvedStatusParam : '*';
      const fetchedRaw = await this.client.fetchIssuesByIdsWithStatus(phase1.issueIds, {
        statusId: batchStatus,
        maxPages: 3,
      });

      const candidateRank = new Map(phase1.issueIds.map((id, idx) => [id, idx]));
      const expectedVersionId = versionId ? Number(versionId) : 0;
      const expectedTrackerId = trackerId ? Number(trackerId) : 0;
      const expectedAssigneeId = assignee === 'me' ? currentUser.id : assignee ? Number(assignee) : 0;
      const expectedProjectId = phase1.resolvedProject?.id || 0;

      const filtered = fetchedRaw
        .filter((raw) => {
          const rid = Number(raw?.id);
          if (!candidateRank.has(rid)) return false;
          if (expectedProjectId > 0 && Number(raw?.project?.id) !== expectedProjectId) return false;
          if (expectedVersionId > 0 && Number(raw?.fixed_version?.id) !== expectedVersionId) return false;
          if (expectedTrackerId > 0 && Number(raw?.tracker?.id) !== expectedTrackerId) return false;
          if (expectedAssigneeId > 0) {
            const primaryMatch = Number(raw?.assigned_to?.id) === expectedAssigneeId;
            const cfs = this.client.normalizeCustomFields(raw?.custom_fields);
            const multiMatch = Array.isArray(cfs.multiAssigneeIds) && cfs.multiAssigneeIds.includes(String(expectedAssigneeId));
            if (!primaryMatch && !multiMatch) return false;
          }
          if (statusProvided && resolvedStatusParam !== '*') {
            const stMeta = this.client.resolveStatusMetadata(raw?.status);
            if (resolvedStatusParam === 'open' && stMeta.isClosed) return false;
            if (resolvedStatusParam === 'closed' && !stMeta.isClosed) return false;
            if (resolvedStatusNumericId > 0 && stMeta.id !== resolvedStatusNumericId) return false;
          }
          return true;
        })
        .sort((a, b) => (candidateRank.get(Number(a.id)) ?? 999) - (candidateRank.get(Number(b.id)) ?? 999));

      const sliced = filtered.slice(0, effectiveLimit).map(mapConciseItem);
      return {
        mode: 'fulltext',
        query: cleanQuery,
        ...(phase1.resolvedProject ? { projectId: phase1.resolvedProject.id || undefined } : {}),
        items: sliced,
        totalMatched: filtered.length,
        limit: effectiveLimit,
        candidateWindowLimit: phase1.candidateWindowLimit,
        candidateWindowTruncated: phase1.candidateWindowTruncated,
        truncated: filtered.length > sliced.length || phase1.candidateWindowTruncated,
        untrustedSummaryBlock: buildSummaryFence(sliced),
        trustBoundaryNote: TRUST_BOUNDARY_NOTICE,
      };
    }

    // Route 2: Direct structured filter or `matchScope: 'subject'`
    const res = await this.client.searchIssuesStructured({
      project,
      query: cleanQuery,
      statusId: statusProvided ? resolvedStatusParam : 'open',
      versionId,
      assigneeId: assignee,
      trackerId,
      limit: effectiveLimit,
    });
    const items = res.rawIssues.map(mapConciseItem);
    return {
      mode: cleanQuery ? 'subject' : 'structured',
      ...(cleanQuery ? { query: cleanQuery } : {}),
      ...(res.resolvedProject ? { projectId: res.resolvedProject.id || undefined } : {}),
      items,
      totalMatched: res.totalCount,
      limit: effectiveLimit,
      candidateWindowTruncated: false,
      truncated: res.truncated,
      untrustedSummaryBlock: buildSummaryFence(items),
      trustBoundaryNote: TRUST_BOUNDARY_NOTICE,
    };
  }

  /**
   * Read-only locator & structured summary for `.changes/<issueId>/research.md` bound strictly to
   * the calling session's `workspaceRoot`. Generates a read-only formatted comment draft without
   * performing any Redmine write operation.
   */
  async getTriageNoteSummaryAndDraft(
    issueId,
    { workspaceRoot = null, generateCommentDraft = true, appendAiNote = true } = {}
  ) {
    const id = Number(issueId);
    if (typeof issueId === 'boolean' || !Number.isInteger(id) || id <= 0) {
      throw new DomainValidationError(`非法单据编号: ${String(issueId)}`, {
        statusCode: 400,
        code: 'INVALID_ISSUE_ID',
      });
    }

    const readOnlyNotice =
      '只读操作：未修改任何本地文件或提交 Redmine 评论；如需发布评论，请经用户确认后显式调用 redmine_add_comment。';

    if (!workspaceRoot) {
      return {
        issueId: id,
        found: false,
        storageMode: 'no_workspace',
        notePath: null,
        readiness: null,
        changeProposal: null,
        updatedAtMs: null,
        summary: {
          headings: [],
          excerpt: '',
          charCount: 0,
          truncated: false,
        },
        commentDraft: null,
        readOnlyNotice,
      };
    }

    let note;
    try {
      note = await this.triageNotes.readNote(id, { workspaceRoot });
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return {
          issueId: id,
          found: false,
          storageMode: 'no_workspace',
          notePath: null,
          readiness: null,
          changeProposal: null,
          updatedAtMs: null,
          summary: {
            headings: [],
            excerpt: '',
            charCount: 0,
            truncated: false,
          },
          commentDraft: null,
          readOnlyNotice,
        };
      }
      throw err;
    }
    const content = String(note.contentMd || '');
    const found = Boolean(note.updatedAtMs !== null || content.trim().length > 0);
    const headings = content
      .split(/\r?\n/)
      .map((line) => /^\s{0,3}(#{1,4})\s+(.+?)\s*$/.exec(line))
      .filter(Boolean)
      .slice(0, 12)
      .map((m) => truncateUtf8ByCodePoints(m[2].trim(), 120));

    const maxExcerptBytes = 1200;
    const excerpt = truncateUtf8ByCodePoints(content.trim(), maxExcerptBytes);
    const truncated = Buffer.byteLength(content.trim(), 'utf8') > maxExcerptBytes;

    let commentDraft = null;
    if (generateCommentDraft && content.trim()) {
      const textFormatting = this.client?.config?.textFormatting || 'auto';
      const formatted =
        typeof this.codec?.formatOutgoingText === 'function'
          ? this.codec.formatOutgoingText(content.trim(), { textFormatting, appendAiNote })
          : { text: this.codec.markdownToTextile(content.trim(), { appendAiNote }), formatUsed: 'textile', formatWarning: '' };
      commentDraft = {
        formatUsed: formatted.formatUsed,
        text: formatted.text,
        ...(formatted.formatWarning ? { formatWarning: formatted.formatWarning } : {}),
        readOnly: true,
      };
    }

    return {
      issueId: id,
      found,
      storageMode: note.storageMode,
      notePath: `.changes/${id}/research.md`,
      readiness: note.readiness,
      changeProposal: note.changeProposal,
      updatedAtMs: note.updatedAtMs,
      summary: {
        headings,
        excerpt,
        charCount: content.length,
        truncated,
      },
      commentDraft,
      readOnlyNotice,
    };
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
      textFormatting: this.client.config.textFormatting || 'auto',
    });
  }

  async getTimesheet(fromYmd, toYmd, { project = null } = {}) {
    const hasExplicitProject = project !== undefined && project !== null && String(project).trim() !== '';
    const targetProject = hasExplicitProject ? project : null;
    await this.assertTimeTrackingEnabled({ project: targetProject });
    let candidateIssues = [];
    let activities = [];
    try {
      const [currentUser, projectMeta] = await Promise.all([
        this.client.getCurrentUser(),
        hasExplicitProject || this.client.config.projectConfigured
          ? this.client.getProjectMetadata({ project: targetProject })
          : Promise.resolve(null),
      ]);
      activities = projectMeta?.activities || [];
      if (hasExplicitProject || this.client.config.projectConfigured) {
        const pool = await this.client.fetchSprintIssuePool({
          project: targetProject,
          versionId: 'all',
          scope: 'collab',
        });
        candidateIssues = pool.rawIssues.map((r) => this.client.mapRawIssueToSummary(r, currentUser.id));
      }
    } catch {
      // Optional enrichment
    }
    return await this.timesheet.getTimesheetRange(fromYmd, toYmd, {
      candidateIssues,
      activities,
      project: targetProject,
    });
  }

  async commitTimesheet(body = {}) {
    this.assertProfileWriteAllowed();
    const hasExplicitProject =
      body.project !== undefined && body.project !== null && String(body.project).trim() !== '';
    if (hasExplicitProject) {
      await this.assertTimeTrackingEnabled({ project: body.project });
    }

    // Enforce each target entry's own `issue.project.id` time_tracking module so cross-project
    // batches can neither bypass disabled projects nor be falsely rejected by an unrelated view project.
    const entryIssueIds = Array.isArray(body.entries)
      ? [...new Set(body.entries.map((e) => Number(e?.issueId)).filter((id) => Number.isInteger(id) && id > 0))]
      : [];
    const entryIssueIdSet = new Set(entryIssueIds);
    const checkedProjectIds = new Set();
    if (entryIssueIds.length > 0 && typeof this.client?.fetchIssuesByIds === 'function') {
      const rawIssues = await this.client.fetchIssuesByIds(entryIssueIds);
      for (const raw of rawIssues) {
        if (!entryIssueIdSet.has(Number(raw?.id))) continue;
        const pid = Number(raw?.project?.id || 0);
        if (Number.isInteger(pid) && pid > 0 && !checkedProjectIds.has(pid)) {
          checkedProjectIds.add(pid);
          await this.assertTimeTrackingEnabled({ project: pid });
        }
      }
    }
    if (!hasExplicitProject && checkedProjectIds.size === 0) {
      await this.assertTimeTrackingEnabled();
    }

    const res = await this.timesheet.commitTimesheetBatch({
      batchIdempotencyKey: body.batchIdempotencyKey,
      allowOverQuota: Boolean(body.allowOverQuota ?? false),
      entries: body.entries,
    });
    this.invalidateHoursCache();
    return res;
  }
}
