/**
 * Reactive bridge between DSH `configForms` and client React surfaces.
 */

export function createConfigBridge() {
  const empty = Object.freeze({ status: 'unavailable', value: {}, writable: false });
  let snapshot = empty;
  let saveRevision = 0;
  let form = null;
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
    connect(nextForm) {
      if (unsubForm) {
        unsubForm();
        unsubForm = null;
      }
      form = nextForm || null;
      if (!form) {
        snapshot = empty;
        emit();
        return () => {};
      }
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
        if (unsubForm) {
          unsubForm();
          unsubForm = null;
        }
        form = null;
        snapshot = empty;
        emit();
      };
    },
  };
}
