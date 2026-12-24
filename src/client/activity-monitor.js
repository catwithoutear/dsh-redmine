/**
 * Background Redmine issue activity poller, unread badge store, and desktop notification dispatcher.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';
import { normalizeAutoRefreshMinutes } from './constants.js';

export function createActivityMonitor({ configBridge, onSelectPanel }) {
  let state = Object.freeze({ unreadItems: [], unreadCount: 0 });
  const listeners = new Set();
  const seenByIssue = new Map();
  let baselineDone = false;
  let cursorIso = '';
  let timerId = null;
  let activeAbort = null;
  let inFlight = false;
  let lastAttemptAt = 0;
  let lastIntervalMs = 0;
  let backoffMs = 0;
  let started = false;
  let unsubConfig = null;
  let onVisChange = null;

  const emit = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // ignore listener failure
      }
    }
  };

  const setUnread = (items) => {
    state = Object.freeze({ unreadItems: items, unreadCount: items.length });
    emit();
  };

  const getIntervalMs = () => {
    const mins = normalizeAutoRefreshMinutes(configBridge?.getSnapshot?.()?.value?.autoRefreshMinutes);
    return mins > 0 ? mins * 60_000 : 0;
  };

  const isDesktopNotifEnabled = () => Boolean(configBridge?.getSnapshot?.()?.value?.desktopNotifications);

  const clearTimer = () => {
    if (timerId !== null) {
      if (typeof clearTimeout === 'function') clearTimeout(timerId);
      timerId = null;
    }
  };

  const abortInFlight = () => {
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        // ignore abort error
      }
      activeAbort = null;
    }
  };

  const scheduleNext = (customDelayMs = null) => {
    clearTimer();
    if (!started || typeof setTimeout !== 'function') return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const baseMs = getIntervalMs();
    if (baseMs <= 0) return;
    const delay =
      typeof customDelayMs === 'number' && Number.isFinite(customDelayMs)
        ? Math.max(0, customDelayMs)
        : backoffMs > 0
          ? Math.min(30 * 60_000, backoffMs)
          : baseMs;
    timerId = setTimeout(() => {
      timerId = null;
      void pollOnce();
    }, delay);
  };

  const pollOnce = async () => {
    if (!started || inFlight) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const baseMs = getIntervalMs();
    if (baseMs <= 0) return;
    inFlight = true;
    lastAttemptAt = Date.now();
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    activeAbort = controller;
    try {
      const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
      const digest = await api.getActivityDigest({ since: cursorIso, signal: controller?.signal });
      if (!started) return;
      backoffMs = 0;
      const items = Array.isArray(digest?.items) ? digest.items : [];
      if (digest?.serverTimeIso) {
        cursorIso = digest.serverTimeIso;
      }
      if (!baselineDone) {
        baselineDone = true;
        for (const it of items) {
          seenByIssue.set(Number(it.id), String(it.updatedOnUtc || ''));
        }
        return;
      }

      const fresh = [];
      for (const it of items) {
        const id = Number(it.id);
        const prevTs = seenByIssue.get(id) || '';
        const nextTs = String(it.updatedOnUtc || '');
        if (!prevTs || nextTs > prevTs) {
          fresh.push(it);
        }
      }

      if (fresh.length > 0) {
        const mergedMap = new Map(state.unreadItems.map((x) => [Number(x.id), x]));
        for (const it of fresh) {
          mergedMap.set(Number(it.id), it);
        }
        const merged = [...mergedMap.values()].sort(
          (a, b) => Date.parse(b.updatedOnUtc || 0) - Date.parse(a.updatedOnUtc || 0)
        );
        setUnread(merged);

        if (
          isDesktopNotifEnabled() &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          try {
            const first = fresh[0];
            const body =
              fresh.length === 1
                ? `#${first.id} ${first.subject}`
                : `#${first.id} ${first.subject} 等 ${fresh.length} 条工单有新动态`;
            const note = new Notification('Redmine 工作台有新动态', { body });
            note.onclick = () => {
              try {
                window.focus?.();
                onSelectPanel?.();
              } catch {
                // ignore
              }
            };
          } catch {
            // ignore notification errors in unsupported hosts
          }
        }
      }
    } catch (err) {
      if (!started || err?.name === 'AbortError') return;
      const base = Math.max(60_000, getIntervalMs() || 60_000);
      backoffMs = backoffMs > 0 ? Math.min(30 * 60_000, backoffMs * 2) : base * 2;
    } finally {
      if (activeAbort === controller) {
        activeAbort = null;
      }
      inFlight = false;
      if (started) {
        scheduleNext();
      }
    }
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot: () => state,
    markIssueRead(issueId) {
      const id = Number(issueId);
      const target = state.unreadItems.find((x) => Number(x.id) === id);
      if (target?.updatedOnUtc) {
        seenByIssue.set(id, String(target.updatedOnUtc));
      }
      const next = state.unreadItems.filter((x) => Number(x.id) !== id);
      if (next.length !== state.unreadItems.length) {
        setUnread(next);
      }
    },
    markAllRead() {
      for (const it of state.unreadItems) {
        if (it?.updatedOnUtc) {
          seenByIssue.set(Number(it.id), String(it.updatedOnUtc));
        }
      }
      if (state.unreadItems.length > 0) {
        setUnread([]);
      }
    },
    recordOwnMutation(issueId, updatedOnUtc) {
      const id = Number(issueId);
      if (Number.isInteger(id) && id > 0 && updatedOnUtc) {
        seenByIssue.set(id, String(updatedOnUtc));
        const next = state.unreadItems.filter((x) => Number(x.id) !== id);
        if (next.length !== state.unreadItems.length) {
          setUnread(next);
        }
      }
    },
    start() {
      if (started) return;
      started = true;
      lastIntervalMs = getIntervalMs();
      if (configBridge && typeof configBridge.subscribe === 'function') {
        unsubConfig = configBridge.subscribe(() => {
          const nextMs = getIntervalMs();
          if (nextMs !== lastIntervalMs) {
            lastIntervalMs = nextMs;
            backoffMs = 0;
            clearTimer();
            if (nextMs <= 0) {
              abortInFlight();
            } else if (!inFlight) {
              scheduleNext();
            }
          }
        });
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        onVisChange = () => {
          if (document.hidden) {
            clearTimer();
            return;
          }
          const intervalMs = getIntervalMs();
          if (intervalMs <= 0) return;
          const requiredWait = backoffMs > 0 ? Math.min(30 * 60_000, backoffMs) : Math.max(60_000, intervalMs);
          const elapsed = Date.now() - lastAttemptAt;
          if (elapsed >= requiredWait) {
            const jitter = Math.floor(Math.random() * 2000);
            scheduleNext(jitter);
          } else {
            scheduleNext(requiredWait - elapsed);
          }
        };
        document.addEventListener('visibilitychange', onVisChange);
      }
      if (typeof setTimeout === 'function' && lastIntervalMs > 0 && (typeof document === 'undefined' || !document.hidden)) {
        timerId = setTimeout(() => {
          timerId = null;
          void pollOnce();
        }, 3000);
      }
    },
    dispose() {
      started = false;
      clearTimer();
      abortInFlight();
      if (unsubConfig) {
        unsubConfig();
        unsubConfig = null;
      }
      if (onVisChange && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisChange);
        onVisChange = null;
      }
    },
  };
}
