import { isIssueStatusResolvedOrClosed } from '../constants.js';

const KNOWN_RELATION_TYPES = new Set([
  'blocks',
  'blocked_by',
  'precedes',
  'follows',
  'duplicates',
  'duplicated',
  'copied_to',
  'copied_from',
  'relates',
]);

const DIRECTIONAL_INVERSE = Object.freeze({
  blocks: 'blocked_by',
  blocked_by: 'blocks',
  precedes: 'follows',
  follows: 'precedes',
  duplicates: 'duplicated',
  duplicated: 'duplicates',
  copied_to: 'copied_from',
  copied_from: 'copied_to',
  relates: 'relates',
});

export function createInaccessibleIssueSummary(issueId, defaultProjectId = 13) {
  return {
    id: Number(issueId),
    isAccessible: false,
    projectId: defaultProjectId,
    tracker: { id: 6, name: 'Task' },
    subject: `单据 #${issueId}（无访问权限）`,
    status: {
      id: 0,
      name: 'Inaccessible',
      displayLabelZh: '无访问权限',
      columnKey: 'todo',
      isClosed: false,
      isOnHold: false,
    },
    priority: { id: 2, name: 'Normal' },
    assignees: [],
    parentId: null,
    customFields: {
      cf_56: '',
      cf_90: '',
      cf_106: [],
      cf_127: '',
      cf_137: '',
      cf_142: '',
      cf_143: '',
      cf_144: '',
      cf_146: '',
    },
    relations: [],
    mySprintSpentHours: 0,
    issueTotalSpentHours: 0,
    subtreeTotalSpentHours: 0,
    updatedOnUtc: '',
  };
}

/**
 * Normalizes Redmine relations for `selfId` in strict order (`INV-5`):
 * 1. Map raw `'blocked'` -> `'blocked_by'` first.
 * 2. If `issue_id === selfId`, keep `type` and `targetId = issue_to_id`.
 * 3. If `issue_to_id === selfId`, invert directional `type` and `targetId = issue_id`.
 * 4. Deduplicate by `${type}:${targetId}` and attach target accessibility / resolution state.
 */
export function normalizeIssueRelations(selfId, rawRelations, summaryById) {
  if (!Array.isArray(rawRelations) || rawRelations.length === 0) return [];
  const numericSelf = Number(selfId);
  const seen = new Set();
  const normalized = [];

  for (const rel of rawRelations) {
    if (!rel || typeof rel !== 'object') continue;
    let rawType = String(rel.relation_type || 'relates').trim().toLowerCase();
    if (rawType === 'blocked') {
      rawType = 'blocked_by';
    }
    if (!KNOWN_RELATION_TYPES.has(rawType)) {
      rawType = 'relates';
    }

    const fromId = Number(rel.issue_id);
    const toId = Number(rel.issue_to_id);
    let finalType = rawType;
    let targetId = NaN;

    if (fromId === numericSelf && Number.isInteger(toId) && toId > 0) {
      targetId = toId;
      finalType = rawType;
    } else if (toId === numericSelf && Number.isInteger(fromId) && fromId > 0) {
      targetId = fromId;
      finalType = DIRECTIONAL_INVERSE[rawType] || 'relates';
    } else {
      continue;
    }
    if (targetId === numericSelf) continue;

    const dedupeKey = `${finalType}:${targetId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const targetSummary = summaryById.get(targetId);
    const isAccessible = Boolean(targetSummary && targetSummary.isAccessible);
    const isResolved = isAccessible
      ? Boolean(targetSummary.status.isClosed) ||
        isIssueStatusResolvedOrClosed(targetSummary.status.id, targetSummary.status.name)
      : false;

    normalized.push({
      id: Number(rel.id || 0),
      type: finalType,
      targetId,
      targetSubject: isAccessible ? targetSummary.subject : undefined,
      targetStatusName: isAccessible ? targetSummary.status.displayLabelZh : undefined,
      isAccessible,
      isResolved,
    });
  }

  return normalized;
}

export function evaluateBranchAlignment(issueSummary, parentSummary) {
  if (issueSummary.parentId === null) {
    return { state: 'root', canSyncFromParent: false };
  }
  if (!parentSummary || !parentSummary.isAccessible) {
    return { state: 'unknown', canSyncFromParent: false };
  }
  const parentBranch = String(parentSummary.customFields?.cf_56 || '').trim();
  const ownBranch = String(issueSummary.customFields?.cf_56 || '').trim();

  if (!parentBranch) {
    return {
      state: ownBranch ? 'aligned' : 'missing',
      canSyncFromParent: false,
    };
  }
  if (!ownBranch) {
    return {
      state: 'missing',
      parentBranch,
      canSyncFromParent: true,
    };
  }
  if (ownBranch === parentBranch) {
    return {
      state: 'aligned',
      parentBranch,
      canSyncFromParent: false,
    };
  }
  if (
    ownBranch.startsWith(`${parentBranch}/`) ||
    ownBranch.startsWith(`${parentBranch}-`) ||
    ownBranch.startsWith(`${parentBranch}_`)
  ) {
    return {
      state: 'subbranch',
      parentBranch,
      canSyncFromParent: false,
    };
  }
  return {
    state: 'mismatch',
    parentBranch,
    canSyncFromParent: true,
  };
}

export class HierarchyAggregator {
  /**
   * @param {import('../adapters/scutech-redmine-client.js').ScutechRedmineClient} client
   * @param {{ maxDepth?: number, maxNodes?: number }} [limits]
   */
  constructor(client, limits = {}) {
    this.client = client;
    this.maxDepth = limits.maxDepth ?? 3; // depths 0..3
    this.maxNodes = limits.maxNodes ?? 40;
  }

  /**
   * Hydrates summaries, out-of-pool ancestors, optional out-of-pool children, and relation targets,
   * then optionally builds the bounded acyclic `parent_id` spanning forest (`depth <= 3`, `nodes <= 40`).
   */
  async hydrateIssuesAndForest({
    seedRawIssues,
    currentUserId,
    myHoursByIssue = new Map(),
    buildHierarchy = false,
    expandChildrenForIds = [],
  }) {
    /** @type {Map<number, any>} */
    const rawById = new Map();
    const seedIds = new Set();

    for (const raw of seedRawIssues) {
      const id = Number(raw?.id);
      if (Number.isInteger(id) && id > 0) {
        rawById.set(id, raw);
        seedIds.add(id);
      }
    }

    const needExternalHydration = Boolean(buildHierarchy || expandChildrenForIds.length > 0);

    // 1. If building hierarchy or expanding specific issues, walk upward up to `maxDepth` hops for missing ancestors
    if (needExternalHydration) {
      const queriedAncestorIds = new Set();
      const maxAncestorHops = Math.max(1, this.maxDepth - 1);
      for (let hop = 0; hop < maxAncestorHops; hop += 1) {
        const missingParentIds = [];
        for (const raw of rawById.values()) {
          const pid = typeof raw.parent?.id === 'number' ? raw.parent.id : null;
          if (pid && !rawById.has(pid) && !queriedAncestorIds.has(pid)) {
            queriedAncestorIds.add(pid);
            missingParentIds.push(pid);
          }
        }
        if (missingParentIds.length === 0) break;
        const fetchedAncestors = await this.client.fetchIssuesByIds(missingParentIds);
        for (const anc of fetchedAncestors) {
          rawById.set(Number(anc.id), anc);
        }
      }
    }

    // 2. Discover out-of-pool children via `GET /issues.json?parent_id=<id>` (`batchQueryHonorsIncludeChildren: false`)
    if (expandChildrenForIds.length > 0) {
      let currentFrontier = [...new Set(expandChildrenForIds.map(Number).filter((id) => id > 0))];
      const queriedParents = new Set();
      const maxParentQueries = 24;

      for (
        let level = 0;
        level < this.maxDepth && currentFrontier.length > 0 && queriedParents.size < maxParentQueries && rawById.size < this.maxNodes * 2;
        level += 1
      ) {
        const levelParents = currentFrontier
          .filter((pid) => !queriedParents.has(pid))
          .slice(0, maxParentQueries - queriedParents.size);
        if (levelParents.length === 0) break;
        for (const pid of levelParents) queriedParents.add(pid);

        const nextFrontier = [];
        for (let offset = 0; offset < levelParents.length; offset += 4) {
          const chunk = levelParents.slice(offset, offset + 4);
          const childLists = await Promise.all(
            chunk.map((pid) => this.client.fetchChildrenByParentId(pid))
          );
          for (const children of childLists) {
            for (const child of children) {
              const cid = Number(child.id);
              if (!rawById.has(cid)) {
                rawById.set(cid, child);
              }
              if (level + 1 < this.maxDepth && !queriedParents.has(cid)) {
                nextFrontier.push(cid);
              }
            }
          }
        }
        currentFrontier = [...new Set(nextFrontier)];
      }
    }

    // 3. Collect external relation target IDs and unreturned parent IDs ONLY when hierarchy/subtree hydration is requested
    const missingReferencedIds = new Set();
    if (needExternalHydration) {
      for (const raw of rawById.values()) {
        const pid = typeof raw.parent?.id === 'number' ? raw.parent.id : null;
        if (pid && !rawById.has(pid)) {
          missingReferencedIds.add(pid);
        }
        if (Array.isArray(raw.relations)) {
          for (const rel of raw.relations) {
            const a = Number(rel?.issue_id);
            const b = Number(rel?.issue_to_id);
            if (Number.isInteger(a) && a > 0 && !rawById.has(a)) missingReferencedIds.add(a);
            if (Number.isInteger(b) && b > 0 && !rawById.has(b)) missingReferencedIds.add(b);
          }
        }
      }

      if (missingReferencedIds.size > 0) {
        const hydratedRefs = await this.client.fetchIssuesByIds([...missingReferencedIds]);
        for (const item of hydratedRefs) {
          rawById.set(Number(item.id), item);
        }
      }
    }

    // 4. Build initial `summaryById` (creating `isAccessible: false` stubs for still-missing IDs when hydrating hierarchy)
    /** @type {Map<number, import('../types.js').RedmineIssueSummaryDto>} */
    const summaryById = new Map();
    for (const [id, raw] of rawById.entries()) {
      summaryById.set(id, this.client.mapRawIssueToSummary(raw, currentUserId, myHoursByIssue));
    }
    if (needExternalHydration) {
      for (const refId of missingReferencedIds) {
        if (!summaryById.has(refId)) {
          summaryById.set(
            refId,
            createInaccessibleIssueSummary(refId, this.client.config.defaultProjectId)
          );
        }
      }

      // 5. Normalize directional relations deterministically only when external targets were hydrated
      for (const [id, raw] of rawById.entries()) {
        const summary = summaryById.get(id);
        if (summary) {
          summary.relations = normalizeIssueRelations(id, raw.relations, summaryById);
        }
      }
    }

    const seedSummaries = [];
    for (const raw of seedRawIssues) {
      const s = summaryById.get(Number(raw.id));
      if (s) seedSummaries.push(s);
    }

    if (!buildHierarchy) {
      return {
        issues: seedSummaries,
        summaryById,
        hierarchyRoots: undefined,
        hierarchyTruncated: false,
      };
    }

    // 6. Construct bounded acyclic `parent_id` spanning forest (`depth <= 3`, `nodes <= 40`)
    const treeCandidateIds = new Set(seedIds);
    // Include ancestor chain & discovered children connected to seed issues
    for (const id of [...treeCandidateIds]) {
      let cur = summaryById.get(id);
      const chainGuard = new Set([id]);
      let hops = 0;
      while (cur && cur.parentId !== null && hops < this.maxDepth) {
        const pid = cur.parentId;
        treeCandidateIds.add(pid);
        if (chainGuard.has(pid)) break; // cycle detected!
        chainGuard.add(pid);
        cur = summaryById.get(pid);
        hops += 1;
      }
    }
    for (let pass = 0; pass < this.maxDepth; pass += 1) {
      let added = false;
      for (const [id, sum] of summaryById.entries()) {
        if (!treeCandidateIds.has(id) && sum.parentId !== null && treeCandidateIds.has(sum.parentId)) {
          treeCandidateIds.add(id);
          added = true;
        }
      }
      if (!added) break;
    }

    // Reverse index `parentId -> childIds[]` among tree candidates
    const childrenByParent = new Map();
    for (const id of treeCandidateIds) {
      const sum = summaryById.get(id);
      if (!sum) continue;
      const pid = sum.parentId;
      if (pid !== null && treeCandidateIds.has(pid) && pid !== id) {
        if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
        childrenByParent.get(pid).push(id);
      }
    }

    // Identify root IDs (no parent in candidate set, OR cycle break if every node in a cycle had a parent)
    const rootIds = [];
    const hasParentInSet = new Set();
    for (const id of treeCandidateIds) {
      const sum = summaryById.get(id);
      if (!sum) continue;
      if (sum.parentId === null || !treeCandidateIds.has(sum.parentId) || sum.parentId === id) {
        rootIds.push(id);
      } else {
        hasParentInSet.add(id);
      }
    }

    // Cycle rescue: if any connected component forms a pure cycle (`A -> B -> A`), pick smallest ID as root
    const reachableCheck = new Set();
    const markReachable = (nid) => {
      if (reachableCheck.has(nid)) return;
      reachableCheck.add(nid);
      for (const cid of childrenByParent.get(nid) || []) {
        markReachable(cid);
      }
    };
    for (const rid of rootIds) markReachable(rid);
    for (const id of [...treeCandidateIds].sort((a, b) => a - b)) {
      if (!reachableCheck.has(id)) {
        rootIds.push(id);
        markReachable(id);
      }
    }

    const visitedTreeIds = new Set();
    let emittedNodes = 0;
    let hierarchyTruncated = false;

    const buildNode = (issueId, depth, parentSummary) => {
      if (visitedTreeIds.has(issueId)) {
        return null; // Cycle blocked!
      }
      if (emittedNodes >= this.maxNodes) {
        hierarchyTruncated = true;
        return null;
      }
      const summary = summaryById.get(issueId);
      if (!summary) return null;

      visitedTreeIds.add(issueId);
      emittedNodes += 1;

      const childIds = childrenByParent.get(issueId) || [];
      const childNodes = [];
      if (depth < this.maxDepth) {
        for (const cid of childIds) {
          if (visitedTreeIds.has(cid)) continue;
          if (emittedNodes >= this.maxNodes) {
            hierarchyTruncated = true;
            break;
          }
          const built = buildNode(cid, depth + 1, summary);
          if (built) childNodes.push(built);
        }
      } else if (childIds.some((cid) => !visitedTreeIds.has(cid))) {
        hierarchyTruncated = true;
      }

      const myOwnHours = summary.mySprintSpentHours;
      let mySubtreeHours = myOwnHours;
      let done =
        summary.isAccessible &&
        (Boolean(summary.status.isClosed) || isIssueStatusResolvedOrClosed(summary.status.id, summary.status.name))
          ? 1
          : 0;
      let totalAccessible = summary.isAccessible ? 1 : 0;
      let inaccessibleCount = summary.isAccessible ? 0 : 1;

      for (const ch of childNodes) {
        mySubtreeHours += ch.mySubtreeHours;
        done += ch.subtreeProgress.done;
        totalAccessible += ch.subtreeProgress.totalAccessible;
        inaccessibleCount += ch.subtreeProgress.inaccessibleCount;
      }

      const activeBlockerIds = summary.relations
        .filter((r) => r.type === 'blocked_by' && !r.isResolved)
        .map((r) => r.targetId);

      return {
        issue: summary,
        depth,
        isAncestorContext: !seedIds.has(issueId),
        myOwnHours: Number(myOwnHours.toFixed(2)),
        mySubtreeHours: Number(mySubtreeHours.toFixed(2)),
        subtreeProgress: {
          done,
          totalAccessible,
          inaccessibleCount,
        },
        branchCheck: evaluateBranchAlignment(summary, parentSummary),
        activeBlockerIds,
        children: childNodes,
      };
    };

    const hierarchyRoots = [];
    for (const rid of rootIds) {
      if (emittedNodes >= this.maxNodes) {
        hierarchyTruncated = true;
        break;
      }
      const rootParentSummary = (() => {
        const s = summaryById.get(rid);
        return s?.parentId ? summaryById.get(s.parentId) || null : null;
      })();
      const rootNode = buildNode(rid, 0, rootParentSummary);
      if (rootNode) hierarchyRoots.push(rootNode);
    }

    return {
      issues: seedSummaries,
      summaryById,
      hierarchyRoots,
      hierarchyTruncated,
    };
  }

  /**
   * Builds a focused subtree centered around a single issue (up to its ancestor root + children).
   */
  async buildSingleIssueSubtree(rawIssue, currentUserId, myHoursByIssue = new Map()) {
    const focusId = Number(rawIssue.id);
    const { hierarchyRoots } = await this.hydrateIssuesAndForest({
      seedRawIssues: [rawIssue],
      currentUserId,
      myHoursByIssue,
      buildHierarchy: true,
      expandChildrenForIds: [focusId],
    });
    return hierarchyRoots && hierarchyRoots.length > 0 ? hierarchyRoots[0] : undefined;
  }
}
