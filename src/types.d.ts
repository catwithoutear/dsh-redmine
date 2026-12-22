// TypeScript contract definitions for dsh-redmine (v1.1 live-calibrated specification)

export type WorkbenchThemeMode = 'auto' | 'light' | 'dark';
export type AutoRefreshMinutes = 0 | 1 | 5 | 10 | 15;

export interface RedminePluginConfig {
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
  updateManifestUrl?: string;
  cacheTtlMs: number;
  dailyQuota: {
    monToThuHours: number;
    fridayHours: number;
    weekendHours: number;
    quotaOverrides?: Record<string, number>;
  };
}

export type KnownScutechStatusId = 1 | 2 | 3 | 4 | 5 | 17 | (number & {});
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

export interface IssueCustomFieldsDto {
  cf_56: string;
  cf_90: string;
  cf_106: string[];
  cf_127: string;
  cf_137: string;
  cf_142: string;
  cf_143: string;
  cf_144: string;
  cf_146: string;
  extraFields?: Record<number, string | string[]>;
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
  tracker: { id: 1 | 2 | 3 | 5 | 6 | 26; name: string };
  subject: string;
  status: {
    id: KnownScutechStatusId;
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
    id: KnownScutechStatusId;
    name: string;
    displayLabelZh: string;
    columnKey?: KanbanColumnKey;
    isClosed?: boolean;
    isOnHold?: boolean;
  }>;
  allowedStatusesSource: 'upstream' | 'static_fallback';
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
  theme?: WorkbenchThemeMode;
  autoRefreshMinutes?: AutoRefreshMinutes;
  desktopNotifications?: boolean;
  pluginVersion?: string;
  credentialStorage?: CredentialStorageStatusDto;
  currentUser: { id: number; login: string; name: string };
  openVersions: Array<{ id: number; name: string; status: 'open'; dueDate?: string }>;
  archivedVersionsCount: number;
  allVersions?: Array<{ id: number; name: string; status: 'open' | 'locked' | 'closed'; dueDate?: string }>;
  trackers: Array<{ id: 1 | 2 | 3 | 5 | 6 | 26; name: string }>;
  statuses?: Array<{
    id: number;
    name: string;
    displayLabelZh: string;
    columnKey: 'todo' | 'doing' | 'review' | 'done';
    isClosed: boolean;
    isOnHold: boolean;
  }>;
  activities: TimeActivityOptionDto[];
  containerIssues: ContainerIssuePresetDto[];
  activeDaySummary: TimesheetDaySummaryDto;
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
  suggestion?: string;
}

export interface IssueConflictErrorResponse {
  code: 'STALE_ISSUE' | 'WORKFLOW_TRANSITION_DENIED';
  message: string;
  partiallyApplied: boolean;
  latestIssue: RedmineIssueDetailDto;
}

export interface RedmineSessionProjection {
  rev: number;
  hasWorkspace: boolean;
  boundIssue: {
    id: number;
    trackerName: string;
    subject: string;
    statusId: KnownScutechStatusId;
    statusName: string;
    statusLabelZh: string;
    branchCf56: string;
    readiness: TriageReadiness;
    parentSummary?: { id: number; subject: string; branchCf56: string };
  } | null;
  linkedTaskGroup: Array<{
    id: number;
    trackerName: string;
    subject: string;
    statusName: string;
    statusLabelZh: string;
    branchCf56: string;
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
  code: 'NO_BOUND_ISSUE' | 'FORBIDDEN' | 'NOT_FOUND' | 'UPSTREAM_ERROR' | 'INVALID_PARAMS';
  message: string;
};

export interface DshRedmineAgentTools {
  redmine_get_issue_context(input: {
    issueId?: number;
    includeSubtree?: boolean;
    includeWiki?: boolean;
  }): Promise<{ ok: true; detail: RedmineIssueDetailDto; subtree?: HierarchyNodeDto } | ToolCommonError>;

  redmine_update_issue(input: {
    issueId?: number;
    statusId?: KnownScutechStatusId;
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

  redmine_create_test_subissue(input: {
    parentIssueId?: number;
    subject: string;
    cf_56: string;
    cf_127: string;
    assigneeId?: number;
  }): Promise<
    | { ok: true; createdIssueId: number; subject: string }
    | { ok: false; code: 'MISSING_REQUIRED_FIELDS'; missingFields: MissingFieldDiagnosticDto[] }
    | ToolCommonError
  >;

  redmine_log_time(input: {
    issueId?: number;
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

export declare const name: 'dsh-redmine';
export declare const inject: { sessionProjections: { required: false } };
export declare function apply(ctx: unknown, config: RedminePluginConfig): Promise<void>;
