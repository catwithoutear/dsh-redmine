// TypeScript contract definitions for dsh-redmine (v0.2.4 multi-project context + redmineSession v1-provisional)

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
    | 'SUBISSUE_TEMPLATE_NOT_CONFIGURED';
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

  redmine_create_test_subissue(input: {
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

export declare const name: 'dsh-redmine';
export declare const inject: string[];
export declare function apply(ctx: unknown, config: RedminePluginConfig): Promise<void>;
