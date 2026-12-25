/**
 * Per-session Redmine bound-issue projection & workbench target store.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';

export function createSessionIssueStore() {
  const emptyEntry = Object.freeze({ projection: null, overrideIssueId: null, loaded: false });
  const entries = new Map();
  const inFlight = new Map();
  const listeners = new Set();
  let workbenchTargetIssueId = null;
  let pendingSettingsFocus = null;

  const emit = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // ignore listener failure
      }
    }
  };
  const refresh = async (sessionId) => {
    if (!sessionId) return null;
    if (inFlight.has(sessionId)) return await inFlight.get(sessionId);
    const p = (async () => {
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.getSessionBinding(sessionId);
        const proj = res?.projection || null;
        const latest = entries.get(sessionId) || emptyEntry;
        entries.set(sessionId, Object.freeze({ ...latest, projection: proj, loaded: true }));
        emit();
        return proj;
      } catch {
        return null;
      } finally {
        inFlight.delete(sessionId);
      }
    })();
    inFlight.set(sessionId, p);
    return await p;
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
      if (!sessionId) return;
      const cur = entries.get(sessionId) || emptyEntry;
      entries.set(sessionId, Object.freeze({ ...cur, projection: projection || null, loaded: true }));
      emit();
    },
    syncBoundIssueStatus(sessionId, issueId, statusName) {
      if (!sessionId || !issueId || !statusName) return;
      const cur = entries.get(sessionId);
      if (!cur?.projection?.boundIssue || Number(cur.projection.boundIssue.id) !== Number(issueId)) return;
      const nextProj = {
        ...cur.projection,
        boundIssue: { ...cur.projection.boundIssue, statusName },
      };
      entries.set(sessionId, Object.freeze({ ...cur, projection: nextProj }));
      emit();
    },
    setOverrideIssue(sessionId, issueId) {
      const id = Number(issueId);
      if (!sessionId || !Number.isInteger(id) || id <= 0) return;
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
      if (!Number.isInteger(id) || id <= 0) return;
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
      pendingSettingsFocus = String(focusSection || 'general');
      emit();
    },
    getPendingSettingsFocus: () => pendingSettingsFocus,
    clearPendingSettingsFocus() {
      if (pendingSettingsFocus === null) return;
      pendingSettingsFocus = null;
      emit();
    },
    refresh,
    async ensureLoaded(sessionId) {
      if (!sessionId) return null;
      const cur = entries.get(sessionId);
      if (cur?.loaded) return cur.projection;
      return await refresh(sessionId);
    },
  };
}
