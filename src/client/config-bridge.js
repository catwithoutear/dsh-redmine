/**
 * Reactive bridge between DSH `configForms` (`0.3.0-rc.4`) / `settingsScope` and client React surfaces.
 * Keeps all connected candidate forms and selects the best available candidate (`ready > loading > unavailable`,
 * tie-broken by priority) so an unavailable scope never shadows a working form and disconnects fall back cleanly.
 */

function statusRank(snap) {
  const s = snap?.status;
  if (s === 'unavailable') return 0;
  if (s === 'loading') return 1;
  return 2;
}

export function hasPersistedSettingsMismatch(latestVal, expected) {
  if (!latestVal || typeof latestVal !== 'object' || !expected) return false;
  if (expected.theme !== undefined && String(latestVal.theme ?? 'auto').toLowerCase() !== expected.theme) return true;
  if (expected.autoRefreshMinutes !== undefined && Number(latestVal.autoRefreshMinutes ?? 5) !== expected.autoRefreshMinutes) return true;
  if (expected.desktopNotifications !== undefined && Boolean(latestVal.desktopNotifications) !== expected.desktopNotifications) return true;
  if (!expected.nonUiChanged) return false;
  const checks = [
    [String(latestVal.baseUrl ?? ''), expected.baseUrl],
    [Number(latestVal.defaultProjectId ?? 0), expected.defaultProjectId],
    [String(latestVal.defaultProjectKey ?? ''), expected.defaultProjectKey],
    [Number(latestVal.defaultQaAssigneeId ?? 0), expected.defaultQaAssigneeId],
    [Boolean(latestVal.allowInsecureTls), expected.allowInsecureTls],
    [String(latestVal.krokiBaseUrl ?? ''), expected.krokiBaseUrl],
    [String(latestVal.defaultGitlabRepoUrl ?? ''), expected.defaultGitlabRepoUrl],
    [String(latestVal.textFormatting || 'auto'), expected.textFormatting],
    [String(latestVal.timezone ?? ''), expected.timezone],
  ];
  if (checks.some(([a, b]) => a !== b)) return true;
  if (expected.dailyQuota) {
    const q = latestVal.dailyQuota || {};
    if (
      Number(q.monToThuHours ?? 8) !== expected.dailyQuota.monToThuHours ||
      Number(q.fridayHours ?? 8) !== expected.dailyQuota.fridayHours ||
      Number(q.weekendHours ?? 0) !== expected.dailyQuota.weekendHours
    ) {
      return true;
    }
  }
  return false;
}

export function createConfigBridge() {
  const empty = Object.freeze({ status: 'unavailable', value: {}, writable: false });
  let snapshot = empty;
  let saveRevision = 0;
  let activeCandidate = null;
  let seq = 0;
  const candidates = [];
  const listeners = new Set();

  const emit = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // ignore listener failure
      }
    }
  };

  const readFormSnapshot = (targetForm) => {
    try {
      const snap = targetForm?.getSnapshot?.();
      return snap && typeof snap === 'object' ? snap : empty;
    } catch {
      return empty;
    }
  };

  const selectBest = () => {
    let best = null;
    for (const cand of candidates) {
      if (!best) {
        best = cand;
        continue;
      }
      const rCand = statusRank(cand.snapshot);
      const rBest = statusRank(best.snapshot);
      if (rCand > rBest || (rCand === rBest && (cand.priority > best.priority || (cand.priority === best.priority && cand.order > best.order)))) {
        best = cand;
      }
    }
    activeCandidate = best;
    snapshot = best ? best.snapshot : empty;
    emit();
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot: () => snapshot,
    getSaveRevision: () => saveRevision,
    notifySaved() {
      saveRevision += 1;
      emit();
    },
    getForm: () => activeCandidate?.form || null,
    async applyOps(ops) {
      const form = activeCandidate?.form || null;
      if (!form || !Array.isArray(ops) || ops.length === 0) return false;
      const wireOps = [];
      for (const item of ops) {
        if (!item || (item.op !== 'set' && item.op !== 'unset')) {
          throw new TypeError(`Invalid settings op: ${String(item?.op)}`);
        }
        if (!Array.isArray(item.path) || item.path.length === 0 || item.path.some((p) => typeof p !== 'string' || !p)) {
          throw new TypeError('Settings op path must be a non-empty array of strings');
        }
        wireOps.push(
          item.op === 'unset'
            ? { op: 'unset', path: [...item.path] }
            : { op: 'set', path: [...item.path], value: item.value }
        );
      }
      if (typeof form.mutate === 'function') {
        const res = await form.mutate(wireOps);
        return res !== false;
      }
      for (let i = 0; i < wireOps.length; i += 1) {
        const wire = wireOps[i];
        const raw = ops[i];
        const field = wire.path[0];
        if (wire.op === 'unset') {
          let ok;
          if (typeof form.unset === 'function') {
            ok = await form.unset(field).catch(() => form.set(field, raw.fallback ?? ''));
          } else {
            ok = await form.set(field, raw.fallback ?? '');
          }
          if (ok === false) return false;
        } else {
          const ok = await form.set(field, wire.value);
          if (ok === false) return false;
        }
      }
      return true;
    },
    connect(nextForm, { priority = 1 } = {}) {
      if (!nextForm) {
        return () => {};
      }
      const existingIdx = candidates.findIndex((c) => c.form === nextForm);
      if (existingIdx >= 0) {
        const prev = candidates[existingIdx];
        if (prev.unsub) prev.unsub();
        candidates.splice(existingIdx, 1);
      }
      const cand = {
        form: nextForm,
        priority: Number(priority) || 1,
        order: ++seq,
        snapshot: readFormSnapshot(nextForm),
        unsub: null,
      };
      candidates.push(cand);
      const sync = () => {
        cand.snapshot = readFormSnapshot(nextForm);
        selectBest();
      };
      if (typeof nextForm.subscribe === 'function') {
        cand.unsub = nextForm.subscribe(sync);
      }
      selectBest();
      return () => {
        const idx = candidates.indexOf(cand);
        if (idx < 0) return;
        candidates.splice(idx, 1);
        if (cand.unsub) {
          cand.unsub();
          cand.unsub = null;
        }
        selectBest();
      };
    },
  };
}
