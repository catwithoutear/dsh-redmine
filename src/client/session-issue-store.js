/**
 * Per-session Redmine bound-issue projection & workbench target store.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';

function isOlderRev(curProj, nextProj) {
  const curRev = Number(curProj?.rev || 0);
  const nextRev = Number(nextProj?.rev || 0);
  return nextRev > 0 && curRev > 0 && nextRev < curRev;
}

export function createSessionIssueStore() {
  const emptyEntry = Object.freeze({ projection: null, overrideIssueId: null, loaded: false });
  const entries = new Map();
  const inFlight = new Map();
  const listeners = new Set();
  let workbenchTargetIssueId = null;
  let pendingSettingsRequest = null;
  let settingsFocusNonce = 0;

  const emit = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // ignore listener failure
      }
    }
  };

  const applyProjection = (sessionId, projection, { force = false } = {}) => {
    if (!sessionId) return null;
    const cur = entries.get(sessionId) || emptyEntry;
    if (!force && projection && isOlderRev(cur.projection, projection)) {
      return cur.projection;
    }
    const nextProj = projection || null;
    entries.set(sessionId, Object.freeze({ ...cur, projection: nextProj, loaded: true }));
    emit();
    return nextProj;
  };

  const refresh = async (sessionId) => {
    if (!sessionId) return null;
    if (inFlight.has(sessionId)) return await inFlight.get(sessionId);
    const p = (async () => {
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.getSessionBinding(sessionId);
        const proj = res?.projection || null;
        return applyProjection(sessionId, proj);
      } catch {
        return null;
      } finally {
        inFlight.delete(sessionId);
      }
    })();
    inFlight.set(sessionId, p);
    return await p;
  };

  const mutateBinding = async (sessionId, patch, { retryOnConflict = true } = {}) => {
    const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
    let curProj = entries.get(sessionId)?.projection || null;
    if (!curProj || curProj.rev === undefined) {
      curProj = await refresh(sessionId);
    }
    const attempt = (rev) =>
      api.updateSessionBinding(sessionId, {
        ...patch,
        ...(rev !== undefined ? { expectedRev: rev } : {}),
      });
    try {
      const res = await attempt(curProj?.rev);
      if (res?.projection) applyProjection(sessionId, res.projection, { force: true });
      return res;
    } catch (err) {
      if (err?.status === 409 && err?.payload?.projection) {
        applyProjection(sessionId, err.payload.projection, { force: true });
        if (retryOnConflict) {
          const retryRes = await attempt(err.payload.projection.rev);
          if (retryRes?.projection) applyProjection(sessionId, retryRes.projection, { force: true });
          return retryRes;
        }
      }
      throw err;
    }
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getEntry(sessionId) {
      if (!sessionId) return emptyEntry;
      return entries.get(sessionId) || emptyEntry;
    },
    setProjection(sessionId, projection) {
      applyProjection(sessionId, projection);
    },
    syncBoundIssueStatus(sessionId, issueId, statusLabel) {
      if (!sessionId || !issueId || !statusLabel) return;
      const cur = entries.get(sessionId);
      if (!cur?.projection?.boundIssue || Number(cur.projection.boundIssue.id) !== Number(issueId)) return;
      const nextProj = {
        ...cur.projection,
        boundIssue: {
          ...cur.projection.boundIssue,
          statusName: statusLabel,
          statusLabelZh: statusLabel,
        },
      };
      entries.set(sessionId, Object.freeze({ ...cur, projection: nextProj }));
      emit();
    },
    setOverrideIssue(sessionId, issueId) {
      const id = Number(issueId);
      if (!sessionId || !Number.isSafeInteger(id) || id <= 0) return;
      const cur = entries.get(sessionId) || emptyEntry;
      entries.set(sessionId, Object.freeze({ ...cur, overrideIssueId: id }));
      emit();
    },
    clearOverrideIssue(sessionId) {
      if (!sessionId) return;
      const cur = entries.get(sessionId);
      if (!cur || cur.overrideIssueId === null) return;
      entries.set(sessionId, Object.freeze({ ...cur, overrideIssueId: null }));
      emit();
    },
    requestOpenInWorkbench(issueId) {
      const id = Number(issueId);
      if (!Number.isSafeInteger(id) || id <= 0) return;
      pendingSettingsRequest = null;
      workbenchTargetIssueId = id;
      emit();
    },
    getWorkbenchTargetIssueId: () => workbenchTargetIssueId,
    clearWorkbenchTargetIssueId() {
      if (workbenchTargetIssueId === null) return;
      workbenchTargetIssueId = null;
      emit();
    },
    requestOpenSettings(focusSection = 'general') {
      const focus = typeof focusSection === 'string' && focusSection ? focusSection : 'general';
      workbenchTargetIssueId = null;
      pendingSettingsRequest = Object.freeze({ focus, nonce: ++settingsFocusNonce });
      emit();
    },
    getPendingSettingsRequest: () => pendingSettingsRequest,
    getPendingSettingsFocus: () => pendingSettingsRequest?.focus || null,
    clearPendingSettingsFocus() {
      if (pendingSettingsRequest === null) return;
      pendingSettingsRequest = null;
      emit();
    },
    refresh,
    mutateBinding,
    async ensureLoaded(sessionId) {
      if (!sessionId) return null;
      const cur = entries.get(sessionId);
      if (cur?.loaded) return cur.projection;
      return await refresh(sessionId);
    },
  };
}
