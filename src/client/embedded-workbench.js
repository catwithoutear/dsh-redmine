/**
 * Embedded React host wrapper for `RedmineWorkbenchView` + `RedmineCompanionBar`.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';
import { RedmineCompanionBar } from '../../web/views/companion-bar.js';
import { RedmineWorkbenchView } from '../../web/views/workbench.js';
import { detectHostTheme, normalizeClientThemeMode, resolveEffectiveTheme, subscribeHostTheme } from './constants.js';

export function makeEmbeddedWorkbench(React, { StyleSheet } = {}) {
  const h = React.createElement;
  const SafeStyleSheet = StyleSheet || (() => null);

  function EmbeddedWorkbench({
    ctx,
    sessionId,
    mainActive,
    configBridge,
    activityMonitor,
    onOpenSettings,
    onOpenForgeMr,
    sessionIssueStore,
    SettingsPanel,
    t,
  }) {
    const frameRef = React.useRef(null);
    const companionRef = React.useRef(null);
    const companionInstanceRef = React.useRef(null);
    const workbenchRef = React.useRef(null);
    const wbInstanceRef = React.useRef(null);
    const localFocusNonceRef = React.useRef(0);
    const [settingsView, setSettingsView] = React.useState(null);
    const configSnap = React.useSyncExternalStore(
      configBridge ? configBridge.subscribe : () => () => {},
      configBridge ? configBridge.getSnapshot : () => null
    );
    const saveRevision = React.useSyncExternalStore(
      configBridge ? configBridge.subscribe : () => () => {},
      configBridge ? configBridge.getSaveRevision : () => 0
    );
    const activitySnap = React.useSyncExternalStore(
      activityMonitor ? activityMonitor.subscribe : () => () => {},
      activityMonitor ? activityMonitor.getSnapshot : () => ({ unreadItems: [], unreadCount: 0 })
    );
    const sessionStoreEntry = React.useSyncExternalStore(
      sessionIssueStore ? sessionIssueStore.subscribe : () => () => {},
      () => (sessionIssueStore && sessionId ? sessionIssueStore.getEntry(sessionId) : null)
    );
    const pendingSettingsRequest = React.useSyncExternalStore(
      sessionIssueStore ? sessionIssueStore.subscribe : () => () => {},
      () =>
        sessionIssueStore
          ? typeof sessionIssueStore.getPendingSettingsRequest === 'function'
            ? sessionIssueStore.getPendingSettingsRequest()
            : sessionIssueStore.getPendingSettingsFocus()
              ? { focus: sessionIssueStore.getPendingSettingsFocus(), nonce: 0 }
              : null
          : null
    );
    const hostTheme = React.useSyncExternalStore(subscribeHostTheme, detectHostTheme);
    const configuredTheme = normalizeClientThemeMode(configSnap?.value?.theme);
    const effectiveTheme = configuredTheme === 'auto' ? hostTheme : configuredTheme;
    const isThemeOverride = configuredTheme !== 'auto';
    const latestThemeRef = React.useRef(configuredTheme);
    latestThemeRef.current = configuredTheme;

    const handleOpenSettings = React.useCallback(
      (opts = {}) => {
        const focus =
          typeof opts === 'string' && opts
            ? opts
            : typeof opts?.focus === 'string' && opts.focus
              ? opts.focus
              : 'general';
        if (SettingsPanel) {
          localFocusNonceRef.current += 1;
          setSettingsView({ focus, nonce: localFocusNonceRef.current });
          return;
        }
        onOpenSettings?.({ focus });
      },
      [SettingsPanel, onOpenSettings]
    );

    const configVersionKey = React.useMemo(() => {
      const v = configSnap?.value;
      if (!v || typeof v !== 'object') return `rev:${saveRevision}`;
      return JSON.stringify([
        saveRevision,
        v.baseUrl || '',
        Boolean(v.apiKey),
        v.defaultProjectId || 0,
        v.defaultProjectKey || '',
        v.textFormatting || 'auto',
        v.timezone || '',
        v.profile ? JSON.stringify(v.profile) : '',
        v.allowInsecureTls || false,
        v.krokiBaseUrl || '',
      ]);
    }, [configSnap, saveRevision]);

    React.useEffect(() => {
      if (!workbenchRef.current) return undefined;
      const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
      const mountThemeMode = latestThemeRef.current;
      let companion = null;
      const workbench = new RedmineWorkbenchView({
        mountEl: workbenchRef.current,
        apiClient,
        sessionId: sessionId || null,
        themeMode: mountThemeMode,
        initialTheme: resolveEffectiveTheme(mountThemeMode),
        themeOverride: mountThemeMode !== 'auto',
        themeManagedExternally: true,
        onOpenSettings: handleOpenSettings,
        onBootstrapLoaded: (boot) => {
          // Only sync CompanionBar timeTracking from workbench bootstrap when unbound or matching the bound issue's project
          if (companion && boot?.capabilities && typeof boot.capabilities.timeTracking === 'boolean') {
            const boundPid = Number(companion.projection?.projectId || companion.projection?.boundIssue?.projectId || 0);
            if (!boundPid || Number(boot.project?.id) === boundPid) {
              companion.setTimeTrackingEnabled(boot.capabilities.timeTracking);
            }
          }
        },
        onSelectProject: async ({ id, identifier }) => {
          const form = configBridge?.getForm?.();
          const curSnap = configBridge?.getSnapshot?.();
          if (
            !form ||
            curSnap?.writable === false ||
            curSnap?.status === 'unavailable' ||
            curSnap?.status === 'loading'
          ) {
            throw new Error('当前宿主未提供可写配置表单，请手动在设置页填写项目 ID');
          }
          const applied = await configBridge.applyOps([
            { op: 'set', path: ['schemaVersion'], value: 2 },
            { op: 'set', path: ['defaultProjectId'], value: Number(id) },
            { op: 'set', path: ['defaultProjectKey'], value: String(identifier || '') },
          ]);
          const savedVal = configBridge.getSnapshot?.()?.value;
          if (
            applied === false ||
            !savedVal ||
            typeof savedVal !== 'object' ||
            Number(savedVal.defaultProjectId ?? 0) !== Number(id)
          ) {
            throw new Error('保存默认项目未生效：宿主配置拒绝了本次写入，请检查权限后重试');
          }
          configBridge.notifySaved();
        },
        onOpenForgeMr,
        onOwnIssueMutation: (issueId, updatedOnUtc) => activityMonitor?.recordOwnMutation(issueId, updatedOnUtc),
        onMarkActivityRead: () => activityMonitor?.markAllRead(),
        onMarkActivityIssueRead: (issueId) => activityMonitor?.markIssueRead(issueId),
      });
      wbInstanceRef.current = workbench;
      if (activityMonitor) {
        workbench.setActivityItems(activityMonitor.getSnapshot().unreadItems);
      }

      if (sessionId && companionRef.current) {
        companion = new RedmineCompanionBar({
          mountEl: companionRef.current,
          apiClient,
          sessionId,
          onStageTimesheetEntry: (entry) => workbench.stageTimesheetEntry(entry),
          onOpenIssueInWorkbench: (issueId) => workbench.openIssueDetail(issueId),
          onProjectionChange: (proj) => {
            sessionIssueStore?.setProjection(sessionId, proj);
            if (!companion) return;
            if (proj?.boundIssue && typeof proj.boundIssue.timeTracking === 'boolean') {
              companion.setTimeTrackingEnabled(proj.boundIssue.timeTracking);
            } else if (!proj?.boundIssue && typeof workbench.state.bootstrap?.capabilities?.timeTracking === 'boolean') {
              companion.setTimeTrackingEnabled(workbench.state.bootstrap.capabilities.timeTracking);
            }
          },
          onNotify: (msg) => {
            workbench.state.bannerMessage = msg;
            workbench.render();
          },
        });
        companionInstanceRef.current = companion;
        companion.init().catch(() => {});
      } else if (companionRef.current) {
        companionInstanceRef.current = null;
        companionRef.current.innerHTML = '';
      }

      workbench.init().catch((err) => {
        workbench.state.bannerMessage = err?.message || 'Redmine 工作台初始化失败';
        workbench.render();
      });

      return () => {
        wbInstanceRef.current = null;
        companionInstanceRef.current = null;
        if (companion) companion.dispose();
        workbench.dispose();
      };
    }, [sessionId, handleOpenSettings, onOpenForgeMr, sessionIssueStore]);

    // Sync external binding/timer/status mutations (e.g. from right-sidebar drawer) back into CompanionBar
    React.useEffect(() => {
      const proj = sessionStoreEntry?.projection;
      const comp = companionInstanceRef.current;
      if (proj && comp && typeof comp.syncExternalProjection === 'function') {
        comp.syncExternalProjection(proj, {
          fallbackTimeTracking: wbInstanceRef.current?.state?.bootstrap?.capabilities?.timeTracking,
        });
      }
    }, [sessionStoreEntry?.projection]);

    // Open embedded SettingsPanel when requested from right-sidebar drawer
    React.useEffect(() => {
      if (mainActive && pendingSettingsRequest && SettingsPanel) {
        localFocusNonceRef.current += 1;
        setSettingsView({
          focus: pendingSettingsRequest.focus || 'general',
          nonce: pendingSettingsRequest.nonce || localFocusNonceRef.current,
        });
        sessionIssueStore?.clearPendingSettingsFocus?.();
      }
    }, [mainActive, pendingSettingsRequest, SettingsPanel, sessionIssueStore]);

    // Dismiss embedded settings overlay only on a true -> false mainActive transition
    // (never in Conversation view where mainActive is always false).
    const prevMainActiveRef = React.useRef(mainActive);
    React.useEffect(() => {
      if (prevMainActiveRef.current === true && mainActive === false && settingsView) {
        setSettingsView(null);
      }
      prevMainActiveRef.current = mainActive;
    }, [mainActive, settingsView]);

    const workbenchTargetIssue = React.useSyncExternalStore(
      sessionIssueStore ? sessionIssueStore.subscribe : () => () => {},
      () => (sessionIssueStore ? sessionIssueStore.getWorkbenchTargetIssueId() : null)
    );
    React.useEffect(() => {
      if (mainActive && workbenchTargetIssue && wbInstanceRef.current) {
        setSettingsView(null);
        void wbInstanceRef.current.openIssueDetail(workbenchTargetIssue);
        sessionIssueStore?.clearWorkbenchTargetIssueId();
      }
    }, [mainActive, workbenchTargetIssue, sessionIssueStore]);

    // Auto-reload mounted workbench immediately after user saves settings (no reload/restart required).
    // Reset activeProjectId whenever baseUrl or defaultProjectId changes so old-instance project IDs never leak.
    const lastConfigKeyRef = React.useRef(configVersionKey);
    const lastProjectAnchorRef = React.useRef(
      JSON.stringify([configSnap?.value?.baseUrl || '', configSnap?.value?.defaultProjectId || 0, configSnap?.value?.defaultProjectKey || ''])
    );
    React.useEffect(() => {
      if (lastConfigKeyRef.current === configVersionKey) return;
      lastConfigKeyRef.current = configVersionKey;
      const nextAnchor = JSON.stringify([
        configSnap?.value?.baseUrl || '',
        configSnap?.value?.defaultProjectId || 0,
        configSnap?.value?.defaultProjectKey || '',
      ]);
      const anchorChanged = nextAnchor !== lastProjectAnchorRef.current;
      lastProjectAnchorRef.current = nextAnchor;
      const wb = wbInstanceRef.current;
      if (wb) {
        if (anchorChanged && typeof wb.resetActiveProject === 'function') {
          wb.resetActiveProject();
        }
        wb.loadBootstrapAndIssues().catch((err) => {
          wb.state.bannerMessage = err?.message || '重新加载 Redmine 数据失败';
          wb.render();
        });
      }
    }, [configVersionKey, configSnap]);

    React.useEffect(() => {
      if (wbInstanceRef.current && typeof wbInstanceRef.current.setTheme === 'function') {
        wbInstanceRef.current.setTheme(configuredTheme);
      }
    }, [configuredTheme, effectiveTheme]);

    React.useEffect(() => {
      if (wbInstanceRef.current && typeof wbInstanceRef.current.setActivityItems === 'function') {
        wbInstanceRef.current.setActivityItems(activitySnap?.unreadItems || []);
      }
    }, [activitySnap]);

    React.useEffect(() => {
      if (!mainActive && !settingsView) return undefined;
      const isFrameVisible = () => {
        const el = frameRef.current;
        if (!el) return false;
        if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
        return true;
      };
      const hasExternalModal = () => {
        if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return false;
        const el = frameRef.current;
        for (const dlg of document.querySelectorAll('[role="dialog"][aria-modal="true"]')) {
          if (!el || !el.contains(dlg)) return true;
        }
        return false;
      };
      const onKey = (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        const target = event.target;
        if (target?.isContentEditable || ['INPUT', 'TEXTAREA'].includes(target?.tagName)) return;
        if (!isFrameVisible() || hasExternalModal()) return;
        if (settingsView) {
          event.preventDefault();
          if (typeof event.stopPropagation === 'function') event.stopPropagation();
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
          setSettingsView(null);
          return;
        }
        const root = workbenchRef.current;
        if (root && root.querySelector('[data-role="active-modal"], [data-role="detail-panel"], [role="listbox"]')) {
          return;
        }
        if (typeof ctx?.layout?.selectPanel === 'function') {
          ctx.layout.selectPanel(null);
        }
      };
      // Capture on `window` while settingsView is open so it executes strictly before `document` capture
      // listeners like hidden OverlayStackController regardless of registration order.
      if (settingsView) {
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
      }
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [ctx, mainActive, settingsView]);

    return h(
      'div',
      {
        ref: frameRef,
        className: 'rm-dsh-host-frame',
        'data-theme': effectiveTheme,
        'data-theme-override': isThemeOverride ? 'true' : undefined,
        'data-dsh-redmine-panel': '1',
      },
      h(SafeStyleSheet),
      settingsView && SettingsPanel
        ? h(
            'div',
            {
              'data-role': 'embedded-settings-overlay',
              style: {
                flex: '1 1 auto',
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                overflow: 'hidden',
              },
            },
            h(
              'div',
              {
                className: 'rm-toolbar',
                style: { flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 16px' },
              },
              h(
                'button',
                {
                  type: 'button',
                  className: 'rm-btn',
                  'data-action': 'close-embedded-settings',
                  onClick: () => setSettingsView(null),
                },
                '返回 Redmine 工作台'
              ),
              h('strong', { style: { fontSize: '14px' } }, 'Redmine 设置与自定义 Profile')
            ),
            h(
              'div',
              { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' } },
              h(SettingsPanel, {
                ctx,
                configBridge,
                t: t || ((k) => k),
                initialFocus: settingsView.focus,
                focusNonce: settingsView.nonce || 0,
                onClose: () => setSettingsView(null),
              })
            )
          )
        : null,
      h('div', {
        ref: companionRef,
        style: { flexShrink: 0, display: settingsView ? 'none' : undefined },
      }),
      h('div', {
        ref: workbenchRef,
        style: {
          flex: '1 1 auto',
          minHeight: 0,
          display: settingsView ? 'none' : 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        },
      })
    );
  }

  return EmbeddedWorkbench;
}
