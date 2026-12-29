import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { DomainValidationError } from '../domain/transition-validator.js';

const execFileAsync = promisify(execFile);

const FIND_BY_HEAD_TTL_MS = 60_000;
const GIT_CONFIG_TIMEOUT_MS = 1500;
const FORGE_CALL_TIMEOUT_MS = 3500;
const HYDRATE_WATCH_TIMEOUT_MS = 1500;
const MAX_HYDRATE_ITEMS = 5;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'dev', 'head']);

// Matches https?://<host>/<namespace>/-/merge_requests/<iid> (and optional trailing segments like /diffs)
const GITLAB_MR_URL_RE =
  /\b(https?:\/\/[^\s<>"'`)\]]+\/-\/merge_requests\/(\d+)(?:\/[^\s<>"'`)\]]*)?(?:\?[^\s<>"'`)\]]*)?(?:#[^\s<>"'`)\]]*)?)/gi;

const ISSUE_ID_TOKEN_RE = /(?:^|[^A-Za-z0-9_])#(\d{3,8})(?=$|[^0-9])/g;

/**
 * Strips trailing punctuation and normalizes a GitLab MR URL to its canonical
 * `<protocol>//<host>/<namespace>/-/merge_requests/<iid>` form.
 * Rejects embedded credentials and non-http(s) protocols.
 */
export function normalizeGitlabMrUrl(rawUrl) {
  const cleaned = String(rawUrl || '')
    .trim()
    .replace(/[.,;:!?'"`)\]}]+$/, '');
  if (!cleaned) return null;
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  const pathMatch = /^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/i.exec(parsed.pathname);
  if (!pathMatch) return null;
  const namespace = pathMatch[1].replace(/^\/+|\/+$/g, '');
  const iid = Number(pathMatch[2]);
  if (!namespace || !Number.isInteger(iid) || iid <= 0) return null;
  return {
    url: `${parsed.protocol}//${parsed.host}/${namespace}/-/merge_requests/${iid}`,
    host: parsed.hostname.toLowerCase(),
    namespace,
    iid,
  };
}

/**
 * Extracts deduplicated canonical GitLab MR links from arbitrary Textile/Markdown text.
 */
export function extractGitlabMrUrls(text) {
  const src = String(text || '');
  if (!src) return [];
  const seen = new Map();
  GITLAB_MR_URL_RE.lastIndex = 0;
  let match;
  while ((match = GITLAB_MR_URL_RE.exec(src)) !== null) {
    const norm = normalizeGitlabMrUrl(match[1]);
    if (norm && !seen.has(norm.url)) {
      seen.set(norm.url, norm);
    }
  }
  return [...seen.values()];
}

/**
 * Extracts Redmine issue numbers (`#135054`) from MR titles, branches, or descriptions.
 */
export function extractRedmineIssueIdsFromText(text) {
  const src = String(text || '');
  if (!src) return [];
  const ids = new Set();
  ISSUE_ID_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = ISSUE_ID_TOKEN_RE.exec(src)) !== null) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) ids.add(n);
  }
  return [...ids];
}

function createCallAbort(callerSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error(`Forge call timed out after ${timeoutMs}ms`));
    } catch {
      controller.abort();
    }
  }, timeoutMs);
  if (typeof timer?.unref === 'function') timer.unref();
  const signal =
    callerSignal instanceof AbortSignal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([callerSignal, controller.signal])
      : controller.signal;
  return {
    signal,
    cleanup() {
      clearTimeout(timer);
    },
  };
}

function isFailureUpdate(raw) {
  return Boolean(raw && typeof raw === 'object' && (raw.failure || raw.update?.failure));
}

function unwrapSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.update && typeof raw.update === 'object') {
    if (raw.update.snapshot && typeof raw.update.snapshot === 'object') return raw.update.snapshot;
    if (raw.update.brief && typeof raw.update.brief === 'object') return raw.update.brief;
  }
  if (raw.snapshot && typeof raw.snapshot === 'object') return raw.snapshot;
  if (raw.brief && typeof raw.brief === 'object') return raw.brief;
  if (raw.result && typeof raw.result === 'object') {
    if (raw.result.snapshot && typeof raw.result.snapshot === 'object') return raw.result.snapshot;
    if (raw.result.brief && typeof raw.result.brief === 'object') return raw.result.brief;
    if (raw.result.status === 'ok' && raw.result.value && typeof raw.result.value === 'object') return raw.result.value;
    if (typeof raw.result.state === 'string' && typeof raw.result.url === 'string') return raw.result;
  }
  if (typeof raw.state === 'string' && (typeof raw.url === 'string' || typeof raw.title === 'string')) {
    return raw;
  }
  return null;
}

function extractRefNumber(ref, fallbackIid = 0) {
  const n = Number(ref?.number ?? ref?.iid ?? fallbackIid);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

async function defaultReadOriginRemote(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string') return '';
  try {
    const st = await fs.stat(workspaceRoot);
    if (!st.isDirectory()) return '';
  } catch {
    return '';
  }
  try {
    const { stdout } = await execFileAsync('git', ['-C', workspaceRoot, 'config', '--get', 'remote.origin.url'], {
      timeout: GIT_CONFIG_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
    });
    return String(stdout || '').trim();
  } catch {
    return '';
  }
}

/**
 * Zero-dependency optional runtime bridge to DSH's official `@deepseek-ai/dsh-experimental-forge-bundle`
 * (`ctx.forge` and `ctx.forgeSession`). Never imports any `@deepseek-ai/dsh-experimental-*` package and
 * degrades cleanly across all 4 runtime states (`ready`, `unauthenticated`, `tool-missing`, `disabled`).
 */
export class RedmineForgeBridge {
  /**
   * @param {{
   *   getForge?: () => any,
   *   getForgeStatus?: () => any,
   *   getForgeSession?: () => any,
   *   getDefaultGitlabRepoUrl?: () => string,
   *   nowFn?: () => number,
   *   readOriginRemoteFn?: (workspaceRoot: string) => Promise<string>,
   * }} deps
   */
  constructor(deps = {}) {
    this.getForge = typeof deps.getForge === 'function' ? deps.getForge : () => undefined;
    this.getForgeStatus = typeof deps.getForgeStatus === 'function' ? deps.getForgeStatus : () => undefined;
    this.getForgeSession = typeof deps.getForgeSession === 'function' ? deps.getForgeSession : () => undefined;
    this.getDefaultGitlabRepoUrl =
      typeof deps.getDefaultGitlabRepoUrl === 'function' ? deps.getDefaultGitlabRepoUrl : () => '';
    this.nowFn = typeof deps.nowFn === 'function' ? deps.nowFn : () => Date.now();
    this.readOriginRemoteFn =
      typeof deps.readOriginRemoteFn === 'function' ? deps.readOriginRemoteFn : defaultReadOriginRemote;

    this._findByHeadCache = new Map(); // `${repoKey}:${branch}` -> { expiresAt, refs }
    this._findByHeadInFlight = new Map();
  }

  invalidateCaches() {
    this._findByHeadCache.clear();
    this._findByHeadInFlight.clear();
  }

  async _findByHeadCached(forge, repo, branch, signal) {
    const repoKey = `${repo.forge || 'gitlab'}:${repo.host || ''}:${repo.owner || ''}/${repo.name || ''}`;
    const cacheKey = `${repoKey}:${branch}`;
    const now = this.nowFn();
    const cached = this._findByHeadCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.refs;
    }
    const inflight = this._findByHeadInFlight.get(cacheKey);
    if (inflight) {
      return await inflight;
    }

    const promise = (async () => {
      const { signal: callSignal, cleanup } = createCallAbort(signal, FORGE_CALL_TIMEOUT_MS);
      try {
        const rawRefs = await forge.findByHead(repo, branch, callSignal);
        const refs = Array.isArray(rawRefs) ? rawRefs : [];
        if (this._findByHeadCache.size > 128) {
          this._findByHeadCache.clear();
        }
        this._findByHeadCache.set(cacheKey, {
          expiresAt: this.nowFn() + FIND_BY_HEAD_TTL_MS,
          refs,
        });
        return refs;
      } catch {
        return [];
      } finally {
        cleanup();
      }
    })();

    this._findByHeadInFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (this._findByHeadInFlight.get(cacheKey) === promise) {
        this._findByHeadInFlight.delete(cacheKey);
      }
    }
  }

  async _hydrateSnapshot(forge, ref) {
    if (!forge || !ref) return null;
    const status = (() => {
      try {
        const service = this.getForgeStatus();
        if (service && typeof service === 'object') return service;
      } catch {
        // Fall back to the pre-0.4 root forge service.
      }
      try {
        if (forge.status && typeof forge.status === 'object') return forge.status;
      } catch {
        // Fall back to the pre-0.4 root forge service.
      }
      return forge;
    })();
    try {
      if (typeof status.latest === 'function') {
        const latest = unwrapSnapshot(status.latest(ref));
        if (latest) return latest;
      }
    } catch {
      // fall through
    }

    const watchFn =
      typeof status.watch === 'function'
        ? status.watch.bind(status)
        : typeof status.watchBrief === 'function'
          ? status.watchBrief.bind(status)
          : null;
    if (!watchFn) return null;

    return await new Promise((resolve) => {
      let settled = false;
      let dispose = null;
      const done = (snap) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof dispose === 'function') {
          const fn = dispose;
          dispose = null;
          try {
            fn();
          } catch {
            // ignore
          }
        }
        resolve(snap);
      };
      const timer = setTimeout(() => done(null), HYDRATE_WATCH_TIMEOUT_MS);
      if (typeof timer?.unref === 'function') timer.unref();
      try {
        const maybeDispose = watchFn(ref, (update) => {
          if (isFailureUpdate(update)) {
            done(null);
            return;
          }
          const snap = unwrapSnapshot(update);
          if (snap) done(snap);
        });
        if (settled) {
          if (typeof maybeDispose === 'function') {
            try {
              maybeDispose();
            } catch {
              // ignore
            }
          }
          return;
        }
        dispose = maybeDispose;
        // Check again synchronously in case watch populated latest immediately
        if (!settled && typeof status.latest === 'function') {
          const latest = unwrapSnapshot(status.latest(ref));
          if (latest) done(latest);
        }
      } catch {
        done(null);
      }
    });
  }

  async _checkReadiness(forge, hostHint, signal) {
    if (!forge) {
      return {
        forgeState: 'disabled',
        forgeHint: '官方「变更请求与工作树」插件未启用；点击链接将通过浏览器打开 GitLab MR。',
      };
    }
    if (!hostHint) {
      return { forgeState: 'ready', forgeHint: '' };
    }
    if (typeof forge.readiness !== 'function') {
      return { forgeState: 'ready', forgeHint: '' };
    }
    const { signal: callSignal, cleanup } = createCallAbort(signal, FORGE_CALL_TIMEOUT_MS);
    try {
      const r = await forge.readiness({ forge: 'gitlab', host: hostHint }, callSignal);
      if (!r || typeof r !== 'object') {
        return {
          forgeState: 'degraded',
          forgeHint: '检测 GitLab CLI 状态失败，已降级展示基础 MR 链接。',
        };
      }
      const st = String(r.state || '').toLowerCase();
      if (st === 'ready' || st === 'ok') {
        return { forgeState: 'ready', forgeHint: '' };
      }
      if (st === 'unauthenticated' || st === 'needs-auth' || st === 'unauthorized') {
        const cmd = typeof r.signIn?.command === 'string' && r.signIn.command ? `（可执行：${r.signIn.command}）` : '';
        return {
          forgeState: 'unauthenticated',
          forgeHint: `GitLab CLI (glab) 尚未登录或未纳管自建域名${cmd}；若本机 glab < 1.122.0，请在「插件 → 变更请求与工作树 → forge-gitlab」的 hosts 中添加 ${hostHint}。`,
        };
      }
      if (st === 'tool-missing' || st === 'missing') {
        return {
          forgeState: 'tool-missing',
          forgeHint: '本机未检测到 glab CLI，官方 GitLab 变更请求插件无法拉取实时 MR 状态；仍可通过浏览器打开 MR 链接。',
        };
      }
      if (st === 'unavailable') {
        const detail = typeof r.message === 'string' && r.message.trim() ? `：${r.message.trim()}` : '';
        return {
          forgeState: 'degraded',
          forgeHint: `GitLab 域名 ${hostHint} 当前未就绪${detail}；请在「插件 → 变更请求与工作树 → forge-gitlab」的 hosts 设置中添加 ${hostHint}（glab < 1.122.0 需手动配置）。`,
        };
      }
      return {
        forgeState: 'degraded',
        forgeHint: `GitLab 变更请求插件当前状态为 ${st || 'unknown'}；若使用自建 GitLab，请确认 forge-gitlab 已配置对应 hosts。`,
      };
    } catch {
      return {
        forgeState: 'degraded',
        forgeHint: '无法读取 GitLab 变更请求插件就绪状态，已降级展示基础链接。',
      };
    } finally {
      cleanup();
    }
  }

  /**
   * Resolves linked GitLab MRs across 3 sources (explicit URLs in description/journals,
   * session-tracked MRs in `ctx.forgeSession`, and branch custom-field lookup via `ctx.forge.findByHead`).
   * Never throws on Forge/glab outages so Redmine issue views always succeed.
   */
  async resolveLinkedMergeRequests({ issueDetail, session = null, workspaceRoot = null, signal = undefined }) {
    const issueId = Number(issueDetail?.id || 0);
    const branchName = String(issueDetail?.customFields?.branch || '').trim();
    const forge = this.getForge();
    const forgeSession = this.getForgeSession();

    const byUrl = new Map();
    const registerCandidate = ({
      url,
      iid = 0,
      host = '',
      ref = null,
      source,
      trackedInSession = false,
      snapshot = null,
    }) => {
      const norm = normalizeGitlabMrUrl(url);
      let canonicalUrl = norm?.url || String(url || '').trim();
      let resolvedRef = ref;
      if (forge && typeof forge.changeRequestFromUrl === 'function' && !resolvedRef && canonicalUrl) {
        try {
          resolvedRef = forge.changeRequestFromUrl(canonicalUrl) || null;
        } catch {
          resolvedRef = null;
        }
      }
      if (forge && resolvedRef && typeof forge.changeRequestUrl === 'function') {
        try {
          const fromForge = forge.changeRequestUrl(resolvedRef);
          if (typeof fromForge === 'string' && fromForge) canonicalUrl = fromForge;
        } catch {
          // keep norm url
        }
      }
      if (!canonicalUrl) return;
      const existing = byUrl.get(canonicalUrl);
      if (existing) {
        if (source && !existing.sources.includes(source)) existing.sources.push(source);
        if (trackedInSession) existing.trackedInSession = true;
        if (!existing.ref && resolvedRef) existing.ref = resolvedRef;
        if (!existing.snapshot && snapshot) existing.snapshot = snapshot;
        if (!existing.iid && (iid || norm?.iid)) existing.iid = iid || norm?.iid || 0;
        if (!existing.host && (host || norm?.host)) existing.host = host || norm?.host || '';
        return;
      }
      byUrl.set(canonicalUrl, {
        url: canonicalUrl,
        iid: iid || extractRefNumber(resolvedRef, norm?.iid || 0),
        host: host || resolvedRef?.repository?.host || norm?.host || '',
        ref: resolvedRef,
        sources: source ? [source] : [],
        trackedInSession: Boolean(trackedInSession),
        snapshot: snapshot || null,
      });
    };

    // Source 1: Explicit GitLab MR URLs in description and journal comments
    const descLinks = extractGitlabMrUrls(issueDetail?.rawDescriptionTextile || '');
    for (const link of descLinks) {
      registerCandidate({ url: link.url, iid: link.iid, host: link.host, source: 'url' });
    }
    const journals = Array.isArray(issueDetail?.journals) ? issueDetail.journals : [];
    for (const j of journals) {
      for (const link of extractGitlabMrUrls(j?.rawNotesTextile || '')) {
        registerCandidate({ url: link.url, iid: link.iid, host: link.host, source: 'url' });
      }
    }

    // Source 2: Session-bound MRs from `ctx.forgeSession.changeRequests(session)`
    const trackedUrlSet = new Set();
    if (forgeSession && session && typeof forgeSession.changeRequests === 'function') {
      try {
        const boundList = forgeSession.changeRequests(session);
        if (Array.isArray(boundList)) {
          for (const entry of boundList) {
            const entryUrl = String(entry?.url || '').trim();
            if (!entryUrl) continue;
            const norm = normalizeGitlabMrUrl(entryUrl);
            const canonical = norm?.url || entryUrl;
            trackedUrlSet.add(canonical);
            const snap = unwrapSnapshot(entry);
            const titleText = String(snap?.title || entry?.title || '');
            const headBranch = String(snap?.headBranch || entry?.headBranch || '').trim();
            const mentionedIds = extractRedmineIssueIdsFromText(`${titleText} ${headBranch}`);
            const matchesIssue =
              (issueId > 0 && mentionedIds.includes(issueId)) ||
              (Boolean(branchName) && headBranch === branchName) ||
              byUrl.has(canonical);
            if (matchesIssue) {
              registerCandidate({
                url: canonical,
                iid: extractRefNumber(entry?.ref || snap?.ref, norm?.iid || 0),
                host: entry?.ref?.repository?.host || norm?.host || '',
                ref: entry?.ref || snap?.ref || null,
                source: 'session',
                trackedInSession: true,
                snapshot: snap,
              });
            }
          }
        }
      } catch {
        // Non-fatal if session is not registered with forgeSession
      }
    }

    // Resolve repository from workspace git remote or fallback config to detect hostHint & query findByHead
    let repo = null;
    let hostHint = [...byUrl.values()].find((x) => x.host)?.host || '';
    if (forge && typeof forge.repositoryFromRemote === 'function') {
      const remoteUrl = (await this.readOriginRemoteFn(workspaceRoot)) || String(this.getDefaultGitlabRepoUrl() || '').trim();
      if (remoteUrl) {
        try {
          repo = forge.repositoryFromRemote(remoteUrl) || null;
          if (!hostHint && repo?.host) hostHint = String(repo.host).toLowerCase();
        } catch {
          repo = null;
        }
      }
    }

    const { forgeState, forgeHint } = await this._checkReadiness(forge, hostHint, signal);

    // Source 3: Branch lookup via `ctx.forge.findByHead(repo, branchName)` when forge is ready
    if (
      forge &&
      forgeState === 'ready' &&
      repo &&
      branchName &&
      !PROTECTED_BRANCHES.has(branchName.toLowerCase()) &&
      typeof forge.findByHead === 'function'
    ) {
      const refs = await this._findByHeadCached(forge, repo, branchName, signal);
      for (const item of refs) {
        const ref = item?.ref || item;
        let url = typeof item?.url === 'string' ? item.url : '';
        if (!url && ref && typeof forge.changeRequestUrl === 'function') {
          try {
            url = forge.changeRequestUrl(ref) || '';
          } catch {
            url = '';
          }
        }
        if (url) {
          const norm = normalizeGitlabMrUrl(url);
          const canonical = norm?.url || url;
          registerCandidate({
            url: canonical,
            iid: extractRefNumber(ref, norm?.iid || 0),
            host: ref?.repository?.host || norm?.host || repo.host || '',
            ref,
            source: 'branch',
            trackedInSession: trackedUrlSet.has(canonical),
          });
        }
      }
    }

    // Mark trackedInSession for URL candidates discovered before session scan
    for (const item of byUrl.values()) {
      if (trackedUrlSet.has(item.url)) {
        item.trackedInSession = true;
      }
    }

    // Sort: session-tracked first, then branch-matched, then explicit URL, descending iid
    const sourceRank = (sources) =>
      sources.includes('session') ? 0 : sources.includes('branch') ? 1 : 2;
    const ordered = [...byUrl.values()].sort((a, b) => {
      const rDiff = sourceRank(a.sources) - sourceRank(b.sources);
      if (rDiff !== 0) return rDiff;
      return (b.iid || 0) - (a.iid || 0);
    });

    // Hydrate live snapshots concurrently for up to MAX_HYDRATE_ITEMS when forge is ready
    const hydratedSnapshots = await Promise.all(
      ordered.map(async (rec, i) => {
        let snap = rec.snapshot;
        const needsHydration = !snap || snap.checksRollup === undefined || snap.reviewDecision === undefined;
        if (needsHydration && forge && forgeState === 'ready' && rec.ref && i < MAX_HYDRATE_ITEMS) {
          const hydrated = await this._hydrateSnapshot(forge, rec.ref);
          if (hydrated) {
            snap = snap ? { ...snap, ...hydrated } : hydrated;
          }
        }
        return snap;
      })
    );

    const items = ordered.map((rec, i) => {
      const snap = hydratedSnapshots[i];
      return {
        url: rec.url,
        iid: rec.iid || extractRefNumber(snap?.ref, 0),
        title: String(snap?.title || (rec.iid ? `!${rec.iid}` : rec.url)),
        state: typeof snap?.state === 'string' ? snap.state : null,
        draft: Boolean(snap?.draft),
        headBranch: String(snap?.headBranch || (rec.sources.includes('branch') ? branchName : '')),
        baseBranch: String(snap?.baseBranch || ''),
        mergeability: typeof snap?.mergeability === 'string' ? snap.mergeability : null,
        mergeReady: Boolean(snap?.mergeReady),
        checksRollup: typeof snap?.checksRollup === 'string' ? snap.checksRollup : null,
        reviewDecision: typeof snap?.reviewDecision === 'string' ? snap.reviewDecision : null,
        unresolvedThreads: Number.isFinite(Number(snap?.unresolvedThreads)) ? Number(snap.unresolvedThreads) : 0,
        updatedAt: typeof snap?.updatedAt === 'string' ? snap.updatedAt : null,
        sources: rec.sources,
        trackedInSession: rec.trackedInSession,
        canOpenInForge: Boolean(forge && forgeState !== 'disabled'),
        host: rec.host,
      };
    });

    return {
      issueId,
      branch: branchName,
      forgeState: items.length === 0 && forgeState === 'ready' ? 'none' : forgeState,
      forgeHint,
      items,
    };
  }

  async trackMergeRequestInSession({ session, url }) {
    const norm = normalizeGitlabMrUrl(url);
    if (!norm) {
      throw new DomainValidationError('GitLab MR 地址格式非法（必须为不含凭据的 http(s)://.../-/merge_requests/<id>）', {
        statusCode: 400,
        code: 'INVALID_MR_URL',
      });
    }
    const forgeSession = this.getForgeSession();
    if (!forgeSession || typeof forgeSession.track !== 'function') {
      throw new DomainValidationError('当前 DSH 环境未启用官方「变更请求与工作树」会话服务', {
        statusCode: 503,
        code: 'FORGE_UNAVAILABLE',
      });
    }
    if (!session) {
      throw new DomainValidationError('未找到活跃的 DSH 会话，无法关联 MR', {
        statusCode: 404,
        code: 'SESSION_NOT_FOUND',
      });
    }
    try {
      await forgeSession.track(session, norm.url);
    } catch (err) {
      throw new DomainValidationError(`关联 MR 至当前会话失败：${err?.message || String(err)}`, {
        statusCode: 422,
        code: 'FORGE_TRACK_FAILED',
      });
    }
    return { tracked: true, url: norm.url, iid: norm.iid };
  }
}
