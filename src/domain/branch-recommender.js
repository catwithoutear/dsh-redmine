/**
 * Local Git branch -> Redmine issue auto-recommender (`src/domain/branch-recommender.js` — v0.2.6).
 *
 * Strictly scoped to the calling session's `ctx.workingDirectory`:
 * 1. Reads current Git branch via `execFile('git', ['-C', workspaceRoot, 'rev-parse', '--abbrev-ref', 'HEAD'])`
 *    (no shell interpolation, 1500ms timeout).
 * 2. Matches generic `#<id>` / branch-slug issue ID patterns via `fetchIssuesByIds`.
 * 3. Matches optional Profile `branchFieldId`:
 *    - When `fieldMeta.filterable === true`: bounded server-filtered query (`cf_<id>=<branch>`).
 *    - When `filterable === false | 'unknown'` (or metadata absent): strictly bounded single-page
 *      scan (`assigned_to_id=me&status_id=open&limit=100`) — NEVER triggers unbounded pagination.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { getBranchFieldId, getFieldMetaById } from '../profile.js';
import { sanitizeUntrustedField } from '../untrusted-data.js';

const execFileAsync = promisify(execFile);

const GIT_BRANCH_TIMEOUT_MS = 1500;
const BOUNDED_SCAN_LIMIT = 100;
const MAX_REGEX_CANDIDATES = 3;
const MAX_RECOMMENDATIONS = 5;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'dev', 'trunk', 'head']);

// Priority 1: explicit `#12345` token anywhere in branch name
const EXPLICIT_HASH_ID_RE = /(?:^|[^A-Za-z0-9_])#([1-9]\d{1,7})(?=$|[^0-9])/g;
// Priority 2: prefixed slug like `issue-12345`, `bug/12345`, `feat_12345`, `fix-12345`, `rm-12345`
const PREFIXED_SLUG_ID_RE =
  /(?:^|[/_\-.])(?:issue|bug|task|fix|feat|feature|hotfix|rm|redmine|ticket)[-_/#]?([1-9]\d{1,7})(?=$|[^0-9])/gi;
// Priority 3: delimited numeric segment (3-8 digits) such as `feat/135054-sync`
const DELIMITED_NUM_ID_RE = /(?:^|[/_\-.])([1-9]\d{2,7})(?=$|[/_\-.])/g;

/**
 * Extracts up to `MAX_REGEX_CANDIDATES` deduplicated positive integer issue IDs from a branch name.
 */
export function extractCandidateIssueIdsFromBranch(branchName) {
  const raw = String(branchName || '').trim();
  if (!raw || PROTECTED_BRANCHES.has(raw.toLowerCase())) return [];

  const found = [];
  const seen = new Set();
  const pushId = (numStr) => {
    const id = Number(numStr);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) return;
    // Skip obvious bare calendar dates like 20261224 (YYYYMMDD) unless explicitly prefixed with `#`
    seen.add(id);
    found.push(id);
  };

  for (const re of [EXPLICIT_HASH_ID_RE, PREFIXED_SLUG_ID_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null && found.length < MAX_REGEX_CANDIDATES) {
      pushId(m[1]);
    }
  }
  if (found.length < MAX_REGEX_CANDIDATES) {
    DELIMITED_NUM_ID_RE.lastIndex = 0;
    let m;
    while ((m = DELIMITED_NUM_ID_RE.exec(raw)) !== null && found.length < MAX_REGEX_CANDIDATES) {
      const s = m[1];
      if (/^(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(s)) continue;
      pushId(s);
    }
  }
  return found.slice(0, MAX_REGEX_CANDIDATES);
}

/**
 * Reads the checked-out Git branch name for `workspaceRoot` using `execFile` (no shell).
 * Returns `''` when `workspaceRoot` is absent, not a Git repo, or in detached `HEAD` state.
 */
export async function defaultReadCurrentBranch(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return '';
  try {
    const st = await fs.stat(workspaceRoot);
    if (!st.isDirectory()) return '';
  } catch {
    return '';
  }
  try {
    const { stdout } = await execFileAsync('git', ['-C', workspaceRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeout: GIT_BRANCH_TIMEOUT_MS,
      maxBuffer: 8 * 1024,
    });
    const branch = String(stdout || '').trim();
    if (!branch || branch === 'HEAD') return '';
    return branch;
  } catch {
    return '';
  }
}

export class BranchIssueRecommender {
  /**
   * @param {{
   *   client: import('../adapters/redmine-client.js').RedmineClient,
   *   readCurrentBranchFn?: (workspaceRoot: string) => Promise<string>,
   * }} deps
   */
  constructor(deps) {
    this.client = deps.client;
    this.readCurrentBranchFn =
      typeof deps.readCurrentBranchFn === 'function' ? deps.readCurrentBranchFn : defaultReadCurrentBranch;
  }

  /**
   * Recommends Redmine issues matching the calling session's current local Git branch.
   * Never throws on missing workspaces or protected branches; bounds client-side scan to <= 100 issues.
   */
  async recommendForWorkspace({ workspaceRoot = null, project = null } = {}) {
    if (!workspaceRoot) {
      return {
        branch: '',
        workspaceRootPresent: false,
        skippedReason: 'no_workspace',
        scanBounded: false,
        scanLimit: BOUNDED_SCAN_LIMIT,
        scannedCount: 0,
        scanTruncated: false,
        recommendations: [],
      };
    }

    const rawBranch = await this.readCurrentBranchFn(workspaceRoot).catch(() => '');
    const branch = String(rawBranch || '').trim();
    if (!branch) {
      return {
        branch: '',
        workspaceRootPresent: true,
        skippedReason: 'no_git_branch',
        scanBounded: false,
        scanLimit: BOUNDED_SCAN_LIMIT,
        scannedCount: 0,
        scanTruncated: false,
        recommendations: [],
      };
    }
    if (PROTECTED_BRANCHES.has(branch.toLowerCase())) {
      return {
        branch,
        workspaceRootPresent: true,
        skippedReason: 'protected_branch',
        scanBounded: false,
        scanLimit: BOUNDED_SCAN_LIMIT,
        scannedCount: 0,
        scanTruncated: false,
        recommendations: [],
      };
    }

    const currentUser = await this.client.getCurrentUser();
    const candidatesById = new Map();
    const ingestMatch = (raw, matchReason, confidence) => {
      if (!raw || !Number.isInteger(Number(raw.id))) return;
      const summary = this.client.mapRawIssueToSummary(raw, currentUser.id);
      const existing = candidatesById.get(summary.id);
      if (existing) {
        if (existing.matchReason !== matchReason && existing.matchReason !== 'branch_field_and_id') {
          existing.matchReason = 'branch_field_and_id';
          existing.confidence = 'high';
        }
        return;
      }
      candidatesById.set(summary.id, {
        id: summary.id,
        projectId: summary.projectId,
        ...(summary.projectName ? { projectName: sanitizeUntrustedField(summary.projectName, 120) } : {}),
        trackerName: sanitizeUntrustedField(summary.tracker.name, 64),
        statusName: sanitizeUntrustedField(summary.status.name, 64),
        statusLabelZh: sanitizeUntrustedField(summary.status.displayLabelZh, 64),
        isClosed: Boolean(summary.status.isClosed),
        subject: sanitizeUntrustedField(summary.subject, 240),
        branch: sanitizeUntrustedField(summary.customFields?.branch || '', 160),
        matchReason,
        confidence,
      });
    };

    // 1. Generic `#<id>` / branch-slug regex matching verified against live Redmine issues
    const regexIds = extractCandidateIssueIdsFromBranch(branch);
    if (regexIds.length > 0) {
      const fetched = await this.client.fetchIssuesByIds(regexIds).catch(() => []);
      const wantedSet = new Set(regexIds);
      for (const raw of fetched) {
        if (wantedSet.has(Number(raw?.id))) {
          ingestMatch(raw, 'branch_id_regex', 'high');
        }
      }
    }

    // 2. Optional Profile `branchFieldId` matching (server-filtered if filterable===true, else bounded <= 100 scan)
    let scanBounded = false;
    let scannedCount = 0;
    let scanTruncated = false;
    const branchFieldId = getBranchFieldId(this.client.profile);
    if (branchFieldId) {
      const meta = getFieldMetaById(this.client.profile, branchFieldId);
      const lowerBranch = branch.toLowerCase();
      if (meta?.filterable === true) {
        const filteredRaw = await this.client
          .searchOpenIssuesByCustomField({ project, fieldId: branchFieldId, value: branch, limit: 20 })
          .catch(() => []);
        for (const raw of filteredRaw) {
          const cfs = this.client.normalizeCustomFields(raw?.custom_fields);
          if (String(cfs.branch || '').trim().toLowerCase() === lowerBranch) {
            ingestMatch(raw, 'branch_field', 'high');
          }
        }
      } else {
        // Strictly bounded single-page scan (`<= 100` open assigned issues, NEVER unbounded pagination!)
        scanBounded = true;
        const pool = await this.client
          .listBoundedOpenAssignedIssues({ project, limit: BOUNDED_SCAN_LIMIT })
          .catch(() => ({ rawIssues: [], scanTruncated: false }));
        scannedCount = pool.rawIssues.length;
        scanTruncated = Boolean(pool.scanTruncated);
        for (const raw of pool.rawIssues) {
          const cfs = this.client.normalizeCustomFields(raw?.custom_fields);
          if (String(cfs.branch || '').trim().toLowerCase() === lowerBranch) {
            ingestMatch(raw, 'branch_field', 'high');
          }
        }
      }
    }

    // Order: open issues first, then `branch_field_and_id` > `branch_field` > `branch_id_regex`
    const reasonRank = { branch_field_and_id: 0, branch_field: 1, branch_id_regex: 2 };
    const recommendations = [...candidatesById.values()]
      .sort((a, b) => {
        if (a.isClosed !== b.isClosed) return a.isClosed ? 1 : -1;
        return (reasonRank[a.matchReason] ?? 9) - (reasonRank[b.matchReason] ?? 9);
      })
      .slice(0, MAX_RECOMMENDATIONS);

    return {
      branch,
      workspaceRootPresent: true,
      skippedReason: null,
      scanBounded,
      scanLimit: BOUNDED_SCAN_LIMIT,
      scannedCount,
      scanTruncated,
      recommendations,
    };
  }
}
