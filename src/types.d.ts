// TypeScript contract definitions for dsh-redmine (v0.2.7 period timesheet reconcile + weekly report draft export)

export type WorkbenchThemeMode = 'auto' | 'light' | 'dark';
export type AutoRefreshMinutes = 0 | 1 | 5 | 10 | 15;
export type RedmineTextFormatting = 'auto' | 'textile' | 'markdown';

export interface ProfileFieldMetaDto {
  id: number;
  expectedName?: string;
  expectedAliases?: string[];
  format?: string;
  multiple?: boolean;
  options?: string[];
  filterable?: true | false | 'unknown';
}

export interface ProfileTransitionRuleDto {
  trackerIds?: number[];
  fromStatusIds?: number[];
  toStatusIds?: number[];
  requiredFieldIds: number[];
}

export interface ProfileSubissueTemplateDto {
  key: string;
  label: string;
  trackerId: number;
  copyFieldIds?: number[];
  defaultCustomFields?: Array<{ id: number; value: string | string[] }>;
  requiredFieldIds?: number[];
  subjectPrefix?: string;
}

export interface ProfileProjectOverrideDto {
  projectId: number;
  transitionRequiredFields?: ProfileTransitionRuleDto[];
  subissueTemplates?: ProfileSubissueTemplateDto[];
}

export interface RedmineInstanceProfileDto {
  schemaVersion: 2;
  name?: string;
  instanceBaseUrl?: string;
  textFormatting?: RedmineTextFormatting;
  timezone?: string;
  fieldMapping?: {
    branchFieldId?: number | null;
    multiAssigneeFieldId?: number | null;
    completionDateFieldId?: number | null;
    progressNoteFieldId?: number | null;
    reopenReasonFieldId?: number | null;
  };
  fieldMeta?: ProfileFieldMetaDto[];
  transitionRequiredFields?: ProfileTransitionRuleDto[];
  subissueTemplates?: ProfileSubissueTemplateDto[];
  containerIssues?: ContainerIssuePresetDto[];
  projectOverrides?: ProfileProjectOverrideDto[];
  quirks?: {
    batchQueryHonorsIncludeChildren?: boolean;
    upgradeSameHostAttachmentHttp?: boolean;
  };
}

export interface RedminePluginConfig {
  schemaVersion?: 1 | 2;
  baseUrl: string;
  apiKey: string;
  defaultProjectId: number;
  defaultProjectKey: string;
  defaultQaAssigneeId?: number;
  allowInsecureTls?: boolean;
  krokiBaseUrl?: string;
  theme?: WorkbenchThemeMode;
  autoRefreshMinutes?: AutoRefreshMinutes;
  desktopNotifications?: boolean;
  contextInjectionEnabled?: boolean;
  contextInjectionMaxBytes?: number;
  updateManifestUrl?: string;
  defaultGitlabRepoUrl?: string;
  textFormatting?: RedmineTextFormatting;
  timezone?: string;
  profile?: RedmineInstanceProfileDto | null;
  cacheTtlMs: number;
  dailyQuota: {
    monToThuHours: number;
    fridayHours: number;
    weekendHours: number;
    weekStartDay?: number;
    quotaOverrides?: Record<string, number>;
  };
}

export type RedmineStatusId = number;
export type KanbanColumnKey = 'todo' | 'doing' | 'review' | 'done';
export type AssigneeScope = 'sole' | 'collab' | 'watched' | 'reported' | 'all';
export type TriageReadiness = 'needs-info' | 'diagnose-first' | 'plan-ready' | 'review-ready' | 'no-code';
export type ChangeProposalFlag = 'yes' | 'no' | 'unknown';
export type NormalizedRelationType =
  | 'blocks' | 'blocked_by'
  | 'precedes' | 'follows'
  | 'duplicates' | 'duplicated'
  | 'copied_to' | 'copied_from'
  | 'relates';

export interface IssueRelationDto {
  id: number;
  type: NormalizedRelationType;
  targetId: number;
  targetSubject?: string;
  targetStatusName?: string;
  isAccessible: boolean;
  isResolved: boolean;
}

export interface IssueCustomFieldEntryDto {
  id: number;
  key: string;
  name: string;
  value: string | string[];
  multiple: boolean;
}

export interface IssueCustomFieldsDto {
  branch: string;
  multiAssigneeIds: string[];
  byId: Record<number, IssueCustomFieldEntryDto>;
  extraFields?: Record<number, string | string[]>;
  [dynamicCfKey: string]: unknown;
}

export interface RedmineAssigneeDto {
  id: number;
  name: string;
  isPrimary: boolean;
  isMe: boolean;
}

export interface RedmineIssueSummaryDto {
  id: number;
  isAccessible: boolean;
  projectId: number;
  projectName?: string;
  tracker: { id: number; name: string };
  subject: string;
  status: {
    id: RedmineStatusId;
    name: string;
    displayLabelZh: string;
    columnKey: KanbanColumnKey;
    isClosed: boolean;
    isOnHold: boolean;
  };
  priority: { id: number; name: string };
  version?: { id: number; name: string };
  author?: { id: number; name: string; isMe: boolean };
  assignees: RedmineAssigneeDto[];
  parentId: number | null;
  customFields: IssueCustomFieldsDto;
  relations: IssueRelationDto[];
  mySprintSpentHours: number;
  issueTotalSpentHours: number;
  subtreeTotalSpentHours: number;
  updatedOnUtc: string;
}

export interface KrokiFallbackBlockDto {
  index: number;
  diagramType: string;
  source: string;
}

export interface RedmineAttachmentDto {
  id: number;
  filename: string;
  filesize: number;
  contentType: string;
  createdOnUtc: string;
  authorName: string;
  proxyDownloadUrl: string;
}

export interface RedmineIssueDetailDto extends RedmineIssueSummaryDto {
  rawDescriptionTextile: string;
  renderedDescriptionHtml: string;
  krokiFallbackBlocks: KrokiFallbackBlockDto[];
  attachments: RedmineAttachmentDto[];
  journals: Array<{
    id: number;
    user: { id: number; name: string };
    createdOnUtc: string;
    rawNotesTextile: string;
    renderedNotesHtml: string;
    propertyChanges: Array<{ property: string; name: string; oldValue?: string; newValue?: string }>;
  }>;
  allowedStatuses: Array<{
    id: RedmineStatusId;
    name: string;
    displayLabelZh: string;
    columnKey?: KanbanColumnKey;
    isClosed?: boolean;
    isOnHold?: boolean;
  }>;
  allowedStatusesSource: 'upstream' | 'static_fallback';
  projectCapabilities?: {
    timeTracking: boolean;
    hasTestSubissueTemplate: boolean;
  };
  projectActivities?: TimeActivityOptionDto[];
  linkedWiki?: {
    pageTitle: string;
    version: number;
    updatedOnUtc: string;
    authorName: string;
    rawTextile: string;
    renderedHtml: string;
    attachments?: RedmineAttachmentDto[];
  };
  triageNote: TriageNoteDto;
}

export interface TriageNoteDto {
  issueId: number;
  storageMode: 'workspace' | 'memory_fallback';
  readiness: TriageReadiness;
  changeProposal: ChangeProposalFlag;
  contentMd: string;
  updatedAtMs: number | null;
}

export interface HierarchyNodeDto {
  issue: RedmineIssueSummaryDto;
  depth: number;
  isAncestorContext: boolean;
  myOwnHours: number;
  mySubtreeHours: number;
  subtreeProgress: { done: number; totalAccessible: number; inaccessibleCount: number };
  branchCheck: {
    state: 'root' | 'aligned' | 'subbranch' | 'mismatch' | 'missing' | 'unknown';
    parentBranch?: string;
    canSyncFromParent: boolean;
  };
  activeBlockerIds: number[];
  children: HierarchyNodeDto[];
}

export interface TimeActivityOptionDto {
  id: number;
  name: string;
}

export interface ContainerIssuePresetDto {
  issueId: number;
  title: string;
  activityId: number;
  activityName: string;
  defaultHours: number;
}

export interface TimeEntryItemDto {
  id: number;
  spentOn: string;
  issueId: number;
  issueSubject?: string;
  hours: number;
  activityId: number;
  activityName: string;
  comments: string;
}

export interface TimesheetDaySummaryDto {
  spentOn: string;
  weekdayLabel: string;
  quotaHours: number;
  loggedHours: number;
  gapHours: number;
  entries: TimeEntryItemDto[];
}

export interface WeeklyBackfillSuggestionDto {
  spentOn: string;
  weekdayLabel: string;
  issueId: number;
  subject: string;
  hours: number;
  activityId: number;
  activityName: string;
  reason: string;
}

export interface CredentialStorageStatusDto {
  available: boolean;
  writable: boolean;
  hasStoredRecord: boolean;
  recordKey: string;
  error?: string;
}

export interface ActivityDigestItemDto {
  id: number;
  subject: string;
  status: RedmineIssueSummaryDto['status'];
  updatedOnUtc: string;
  actorName: string;
  summaryKind: 'status' | 'comment' | 'status_and_comment' | 'updated';
  roleHint: 'assigned' | 'watched' | 'reported';
}

export interface ActivityDigestResponseDto {
  serverTimeIso: string;
  items: ActivityDigestItemDto[];
}

export interface BootstrapResponseDto {
  configured?: boolean;
  projectConfigured?: boolean;
  theme?: WorkbenchThemeMode;
  timezone?: string;
  textFormatting?: RedmineTextFormatting;
  autoRefreshMinutes?: AutoRefreshMinutes;
  desktopNotifications?: boolean;
  pluginVersion?: string;
  credentialStorage?: CredentialStorageStatusDto;
  currentUser: { id: number; login: string; name: string } | null;
  project?: { id: number; identifier: string; name: string } | null;
  availableProjects?: Array<{ id: number; identifier: string; name: string; description?: string }>;
  openVersions: Array<{ id: number; name: string; status: 'open'; dueDate?: string }>;
  archivedVersionsCount: number;
  allVersions?: Array<{ id: number; name: string; status: 'open' | 'locked' | 'closed'; dueDate?: string }>;
  trackers: Array<{ id: number; name: string }>;
  statuses?: Array<{
    id: number;
    name: string;
    displayLabelZh: string;
    columnKey: KanbanColumnKey;
    isClosed: boolean;
    isOnHold: boolean;
  }>;
  activities: TimeActivityOptionDto[];
  enabledModules?: string[] | null;
  capabilities?: {
    timeTracking: boolean;
    hasBranchField: boolean;
    hasMultiAssigneeField: boolean;
    hasTestSubissueTemplate: boolean;
  };
  containerIssues: ContainerIssuePresetDto[];
  activeDaySummary: TimesheetDaySummaryDto | null;
}

export interface IssueListResponseDto {
  issues: RedmineIssueSummaryDto[];
  trackerCounts: Record<number, number>;
  sprintProgress: { doneCount: number; totalCount: number };
  hierarchyRoots?: HierarchyNodeDto[];
  hierarchyTruncated: boolean;
  poolTruncated: boolean;
  totalUpstreamCount: number;
}

export interface TimesheetRangeResponseDto {
  days: TimesheetDaySummaryDto[];
  weeklyBackfillPlan: WeeklyBackfillSuggestionDto[];
}

export interface MissingFieldDiagnosticDto {
  key: string;
  cfId?: number;
  label: string;
  format?: string;
  options?: string[];
  suggestion?: string;
}

export interface IssueConflictErrorResponse {
  code: 'STALE_ISSUE' | 'WORKFLOW_TRANSITION_DENIED';
  message: string;
  partiallyApplied: boolean;
  latestIssue: RedmineIssueDetailDto;
}

export interface RedmineSessionProjection {
  schemaVersion: 1;
  contractStability: 'v1-provisional';
  rev: number;
  hasWorkspace: boolean;
  instanceBaseUrl: string;
  projectId: number | null;
  issueId: number | null;
  updatedOn: string | null;
  boundIssue: {
    id: number;
    projectId: number | null;
    projectName?: string;
    timeTracking?: boolean;
    trackerName: string;
    subject: string;
    statusId: RedmineStatusId;
    statusName: string;
    statusLabelZh: string;
    assigneesSummary?: string;
    branch: string;
    readiness: TriageReadiness;
    updatedOnUtc?: string;
    parentSummary?: { id: number; subject: string; branch: string };
  } | null;
  linkedTaskGroup: Array<{
    id: number;
    trackerName: string;
    subject: string;
    statusName: string;
    statusLabelZh: string;
    branch: string;
    relationRole: 'root' | 'self' | 'child' | 'sibling' | 'blocker';
  }>;
  timer: {
    running: boolean;
    accumulatedSec: number;
    lastResumedAtMs: number | null;
    serverNowMs: number;
  };
}

export interface CommitTimesheetRequest {
  batchIdempotencyKey: string;
  project?: number | string;
  sessionId?: string;
  allowOverQuota?: boolean;
  entries: Array<{
    clientEntryId: string;
    spentOn: string;
    issueId: number;
    hours: number;
    activityId: number;
    comments?: string;
    forceCreate?: boolean;
  }>;
}

export interface CommitTimesheetResponse {
  committed: Array<{ clientEntryId: string; timeEntryId: number; dedupedRetry: boolean }>;
  potentialDuplicates: Array<{
    clientEntryId: string;
    existingTimeEntryId: number;
    spentOn: string;
    issueId: number;
    hours: number;
    activityId: number;
    existingComments: string;
  }>;
  failed: Array<{ clientEntryId: string; httpStatus?: number; errorCode: string; message: string }>;
  verifiedDayTotals: Record<string, { loggedHours: number; quotaHours: number; gapHours: number }>;
}

export interface OverQuotaErrorResponse {
  code: 'OVER_DAILY_QUOTA';
  message: string;
  days: Array<{
    spentOn: string;
    quotaHours: number;
    loggedHours: number;
    proposedHours: number;
    projectedHours: number;
  }>;
}

export type ToolCommonError = {
  ok: false;
  code:
    | 'NO_BOUND_ISSUE'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'UPSTREAM_ERROR'
    | 'INVALID_PARAMS'
    | 'PROJECT_NOT_CONFIGURED'
    | 'TIME_TRACKING_DISABLED'
    | 'PROFILE_INSTANCE_MISMATCH'
    | 'PROFILE_LOAD_FAILED'
    | 'PROFILE_FIELD_DRIFT_UNACKNOWLEDGED'
    | 'SUBISSUE_TEMPLATE_NOT_CONFIGURED'
    | 'SYMLINK_ESCAPE_REJECTED'
    | 'HARDLINK_ESCAPE_REJECTED'
    | 'WORKSPACE_PATH_ESCAPE'
    | 'INVALID_PATH_TYPE'
    | 'NOTE_TOO_LARGE'
    | 'INVALID_ISSUE_ID';
  message: string;
};

export interface RedmineSearchResultItemDto {
  id: number;
  projectId: number;
  projectName?: string;
  tracker: { id: number; name: string };
  status: {
    id: RedmineStatusId;
    name: string;
    displayLabelZh: string;
    columnKey: KanbanColumnKey;
    isClosed: boolean;
  };
  priority: { id: number; name: string };
  version?: { id: number; name: string };
  primaryAssignee?: { id: number; name: string };
  branch?: string;
  updatedOnUtc: string;
  subject: string;
}

export interface RedmineLinkedMrSummaryDto {
  iid: number;
  url: string;
  title: string;
  state: string | null;
  draft: boolean;
  headBranch: string;
  baseBranch: string;
  checksRollup: string | null;
  reviewDecision: string | null;
  unresolvedThreads: number;
  mergeReady: boolean;
  sources: string[];
  trackedInSession: boolean;
}

export interface DshRedmineAgentTools {
  redmine_search_issues(input?: {
    query?: string;
    matchScope?: 'subject' | 'all';
    project?: number | string;
    status?: number | string;
    versionId?: number;
    assignee?: 'me' | number;
    trackerId?: number;
    limit?: number;
  }): Promise<
    | {
        ok: true;
        mode: 'structured' | 'subject' | 'fulltext';
        query?: string;
        projectId?: number;
        items: RedmineSearchResultItemDto[];
        totalMatched: number;
        limit: number;
        candidateWindowLimit?: number;
        candidateWindowTruncated: boolean;
        truncated: boolean;
        untrustedSummaryBlock: string;
        trustBoundaryNote: string;
      }
    | ToolCommonError
  >;

  redmine_get_linked_mrs(input?: {
    issueId?: number;
  }): Promise<
    | {
        ok: true;
        issueId: number;
        branch: string;
        forgeState: string;
        forgeHint: string;
        available: boolean;
        items: RedmineLinkedMrSummaryDto[];
        untrustedSummaryBlock: string;
        trustBoundaryNote: string;
      }
    | ToolCommonError
  >;

  redmine_triage_note(input?: {
    issueId?: number;
    generateCommentDraft?: boolean;
    appendAiNote?: boolean;
  }): Promise<
    | {
        ok: true;
        issueId: number;
        found: boolean;
        storageMode: 'workspace' | 'no_workspace' | 'memory_fallback';
        notePath: string | null;
        readiness: TriageReadiness | null;
        changeProposal: ChangeProposalFlag | null;
        updatedAtMs: number | null;
        summary: { headings: string[]; excerpt: string; charCount: number; truncated: boolean };
        commentDraft: { formatUsed: string; text: string; formatWarning?: string; readOnly: true } | null;
        readOnlyNotice: string;
      }
    | ToolCommonError
  >;

  redmine_get_issue_context(input: {
    issueId?: number;
    includeSubtree?: boolean;
    includeWiki?: boolean;
  }): Promise<{ ok: true; detail: RedmineIssueDetailDto; subtree?: HierarchyNodeDto } | ToolCommonError>;

  redmine_update_issue(input: {
    issueId?: number;
    statusId?: RedmineStatusId;
    statusName?: string;
    customFields?: Partial<IssueCustomFieldsDto>;
    expectedUpdatedOnUtc?: string;
  }): Promise<
    | { ok: true; issue: RedmineIssueDetailDto }
    | { ok: false; code: 'MISSING_REQUIRED_FIELDS'; missingFields: MissingFieldDiagnosticDto[] }
    | (IssueConflictErrorResponse & { ok: false })
    | ToolCommonError
  >;

  redmine_add_comment(input: {
    issueId?: number;
    markdown: string;
    appendAiNote?: boolean;
  }): Promise<{ ok: true; journalId: number; textile: string } | ToolCommonError>;

  redmine_create_subissue(input: {
    parentIssueId?: number;
    templateKey?: string;
    trackerId?: number;
    subject: string;
    customFields?: Record<string, unknown>;
    assigneeId?: number;
    [dynamicFieldKey: string]: unknown;
  }): Promise<
    | { ok: true; createdIssueId: number; subject: string }
    | { ok: false; code: 'MISSING_REQUIRED_FIELDS'; missingFields: MissingFieldDiagnosticDto[] }
    | ToolCommonError
  >;

  /** @deprecated Use `redmine_create_subissue` instead. Retained in 0.2.x for compatibility. */
  redmine_create_test_subissue(input: {
    parentIssueId?: number;
    templateKey?: string;
    trackerId?: number;
    subject: string;
    customFields?: Record<string, unknown>;
    assigneeId?: number;
    [dynamicFieldKey: string]: unknown;
  }): Promise<
    | { ok: true; createdIssueId: number; subject: string; deprecated?: true }
    | { ok: false; code: 'MISSING_REQUIRED_FIELDS'; missingFields: MissingFieldDiagnosticDto[] }
    | ToolCommonError
  >;

  redmine_log_time(input: {
    issueId?: number;
    project?: number | string;
    spentOn?: string;
    hours: number;
    activityId: number;
    comments?: string;
    allowOverQuota?: boolean;
    forceCreate?: boolean;
  }): Promise<
    | { ok: true; timeEntryId: number; verifiedDayTotal: number; quotaHours: number }
    | { ok: false; code: 'POTENTIAL_DUPLICATE'; existingTimeEntryId: number; message: string }
    | { ok: false; code: 'OVER_DAILY_QUOTA'; spentOn: string; loggedHours: number; requestedHours: number; quotaHours: number }
    | ToolCommonError
  >;
}

export declare const REDMINE_SESSION_PROJECTION_KEY: 'redmineSession';
export declare const REDMINE_SESSION_SCHEMA_VERSION: 1;
export declare const REDMINE_SESSION_CONTRACT_STABILITY: 'v1-provisional';
export declare function readRedmineSessionProjection(
  hostOrRegistry: unknown,
  sessionOrId: string | { id?: string; sessionId?: string }
): Promise<RedmineSessionProjection | null>;
export declare function renderBoundIssueContextSnapshot(
  projection: RedmineSessionProjection | null | undefined,
  options?: { maxBytes?: number }
): string;
export declare function registerRedmineContextInjection(
  systemPromptService: unknown,
  options: {
    projections: unknown;
    getContextConfig?: () => { enabled?: boolean; maxBytes?: number };
  }
): { mode: 'runtime-context' | 'scoped-section' | 'disabled'; dispose: () => void };
export declare function sanitizeUntrustedField(
  value: unknown,
  maxBytes?: number,
  options?: { singleLine?: boolean }
): string;
export declare function truncateUtf8ByCodePoints(
  value: unknown,
  maxBytes: number,
  options?: { suffix?: string }
): string;
export declare function wrapUntrustedPayload(
  sourceLabel: string,
  innerPayload: unknown,
  options?: { maxTotalBytes?: number; preamble?: string }
): string;
export declare const TRUST_BOUNDARY_NOTICE: string;

export interface BranchRecommendationResponseDto {
  branch: string;
  workspaceRootPresent: boolean;
  skippedReason: string | null;
  scanBounded: boolean;
  scanLimit: number;
  scannedCount: number;
  scanTruncated: boolean;
  recommendations: Array<{
    id: number;
    projectId: number;
    projectName?: string;
    trackerName: string;
    statusName: string;
    statusLabelZh: string;
    isClosed: boolean;
    subject: string;
    branch: string;
    matchReason: 'branch_field_and_id' | 'branch_field' | 'branch_id_regex';
    confidence: 'high';
  }>;
}

export interface CloseoutLedgerRecordDto {
  key: string;
  operationId: string;
  instanceBaseUrl: string;
  issueId: number;
  projectId: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  status: string;
  watermarks: {
    currentUserId: number;
    preStepUpdatedOn: string;
    preStepMaxTimeEntryId: number;
    preStepLastJournalId: number;
  };
  step1: {
    status: 'skipped' | 'pending' | 'uncertain' | 'succeeded' | 'failed' | 'compensated';
    timeEntryId: number | null;
    reconciled: boolean;
    error: string | null;
  };
  step2: {
    status: 'pending' | 'uncertain' | 'succeeded' | 'failed';
    journalId: number | null;
    reconciled: boolean;
    silentlyDroppedFieldIds: number[];
    warnings: string[];
    error: string | null;
  };
}

export interface PeriodReconcileResponseDto {
  summary: {
    preset: 'this_week' | 'last_week' | 'custom';
    from: string;
    to: string;
    spanDays: number;
    timezone: string;
    todayYmd: string;
    weekStartDay: number;
    dailyBaselineHours: number | null;
    userId: number;
    userName: string;
    projectFilter: { id: number; ref: string; identifier: string } | null;
    totalLoggedHours: number;
    totalQuotaHours: number;
    totalGapHours: number;
    totalOvertimeHours: number;
    entryCount: number;
    projectCount: number;
    issueCount: number;
    missingDaysCount: number;
    underQuotaDaysCount: number;
    overQuotaDaysCount: number;
    anomalyCount: number;
    pagesFetched: number;
    readOnly: true;
  };
  days: Array<{
    spentOn: string;
    weekdayIndex: number;
    weekdayLabel: string;
    quotaHours: number;
    loggedHours: number;
    gapHours: number;
    overtimeHours: number;
    status: 'ok' | 'missing' | 'under' | 'over' | 'off';
    statusLabelZh: string;
    anomalies: Array<{ kind: string; severity: string; spentOn: string; message: string }>;
    entries: Array<{
      id: number;
      spentOn: string;
      projectId: number;
      projectName: string;
      issueId: number;
      issueSubject: string;
      issueStatusName: string;
      issueStatusLabelZh: string;
      activityId: number;
      activityName: string;
      hours: number;
      comments: string;
    }>;
  }>;
  byProject: Array<{
    projectId: number;
    projectName: string;
    totalHours: number;
    entryCount: number;
    issueCount: number;
    sharePercent: number;
  }>;
  byIssue: Array<{
    issueId: number;
    issueSubject: string;
    projectId: number;
    projectName: string;
    statusName: string;
    statusLabelZh: string;
    totalHours: number;
    entryCount: number;
    activities: string[];
    dates: string[];
    commentsSummary: string[];
  }>;
  anomalies: Array<{
    kind: string;
    severity: string;
    spentOn: string;
    message: string;
  }>;
}

export interface PeriodReportDraftDto {
  format: 'markdown' | 'csv' | 'json';
  filename: string;
  mimeType: string;
  content: string;
  summary: PeriodReconcileResponseDto['summary'];
}

export declare function shiftCalendarDate(ymd: string, deltaDays: number): string;
export declare function computeWeekCalendarRange(opts?: {
  anchorYmd: string;
  weekStartDay?: number;
}): { from: string; to: string; weekStartDay: number };
export declare function escapeCsvCell(val: unknown): string;
export declare function renderPeriodReportDraft(
  reconciliation: PeriodReconcileResponseDto,
  format?: 'markdown' | 'csv' | 'json',
  options?: { nowIso?: string }
): PeriodReportDraftDto;

export declare class PeriodTimesheetReconciler {
  constructor(deps: { client: unknown; nowFn?: () => number });
  reconcilePeriod(opts?: {
    preset?: 'this_week' | 'last_week' | 'custom';
    from?: string;
    to?: string;
    weekStartDay?: number;
    dailyBaselineHours?: number | string;
    project?: number | string | null;
    maxPages?: number;
  }): Promise<PeriodReconcileResponseDto>;
  exportReportDraft(opts?: {
    preset?: 'this_week' | 'last_week' | 'custom';
    from?: string;
    to?: string;
    weekStartDay?: number;
    dailyBaselineHours?: number | string;
    project?: number | string | null;
    format?: 'markdown' | 'csv' | 'json';
    maxPages?: number;
  }): Promise<PeriodReportDraftDto>;
}

export declare const name: 'dsh-redmine';
export declare const inject: string[];
export declare function apply(ctx: unknown, config: RedminePluginConfig): Promise<void>;
