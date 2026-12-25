/**
 * Reactive bridge between DSH `settingsScope` (`0.3.x`) / legacy `configForms` and client React surfaces.
 */

export function createConfigBridge() {
  const empty = Object.freeze({ status: 'unavailable', value: {}, writable: false });
  let snapshot = empty;
  let saveRevision = 0;
  let form = null;
  let activePriority = -1;
  let unsubForm = null;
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
    getForm: () => form,
    async applyOps(ops) {
      if (!form || !Array.isArray(ops) || ops.length === 0) return false;
      if (typeof form.mutate === 'function') {
        const wireOps = ops.map((item) =>
          item.op === 'unset'
            ? { op: 'unset', path: item.path }
            : { op: 'set', path: item.path, value: item.value }
        );
        await form.mutate(wireOps);
        return true;
      }
      for (const item of ops) {
        const field = Array.isArray(item?.path) ? item.path[0] : '';
        if (!field) continue;
        if (item.op === 'unset') {
          if (typeof form.unset === 'function') {
            await form.unset(field).catch(() => form.set(field, item.fallback ?? ''));
          } else {
            await form.set(field, item.fallback ?? '');
          }
        } else if (item.op === 'set') {
          await form.set(field, item.value);
        }
      }
      return true;
    },
    connect(nextForm, { priority = 1 } = {}) {
      if (!nextForm) {
        return () => {};
      }
      if (form && priority < activePriority) {
        return () => {};
      }
      if (unsubForm) {
        unsubForm();
        unsubForm = null;
      }
      form = nextForm;
      activePriority = priority;
      const sync = () => {
        try {
          const snap = form.getSnapshot();
          snapshot = snap && typeof snap === 'object' ? snap : empty;
        } catch {
          snapshot = empty;
        }
        emit();
      };
      sync();
      if (typeof form.subscribe === 'function') {
        unsubForm = form.subscribe(sync);
      }
      return () => {
        if (form !== nextForm) return;
        if (unsubForm) {
          unsubForm();
          unsubForm = null;
        }
        form = null;
        activePriority = -1;
        snapshot = empty;
        emit();
      };
    },
  };
}
