/**
 * Embedded React host wrapper for `RedmineWorkbenchView` + `RedmineCompanionBar`.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';
import { RedmineCompanionBar } from '../../web/views/companion-bar.js';
import { RedmineWorkbenchView } from '../../web/views/workbench.js';
import { normalizeClientThemeMode, resolveEffectiveTheme } from './constants.js';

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
  }) {
    const companionRef = React.useRef(null);
    const workbenchRef = React.useRef(null);
    const wbInstanceRef = React.useRef(null);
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
    const configuredTheme = normalizeClientThemeMode(configSnap?.value?.theme);
    const effectiveTheme = resolveEffectiveTheme(configuredTheme);
    const isThemeOverride = configuredTheme !== 'auto';
    const latestThemeRef = React.useRef(configuredTheme);
    latestThemeRef.current = configuredTheme;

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
        v.profile?.name || '',
        v.profile?.instanceBaseUrl || '',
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
        onOpenSettings,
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
          if (!form) {
            throw new Error('当前宿主未提供可写配置表单，请手动在设置页填写项目 ID');
          }
          await form.set('schemaVersion', 2);
          await form.set('defaultProjectId', Number(id));
          await form.set('defaultProjectKey', String(identifier || ''));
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
        companion.init().catch(() => {});
      } else if (companionRef.current) {
        companionRef.current.innerHTML = '';
      }

      workbench.init().catch((err) => {
        workbench.state.bannerMessage = err?.message || 'Redmine 工作台初始化失败';
        workbench.render();
      });

      return () => {
        wbInstanceRef.current = null;
        if (companion) companion.dispose();
        workbench.dispose();
      };
    }, [sessionId, onOpenSettings, onOpenForgeMr, sessionIssueStore]);

    const workbenchTargetIssue = React.useSyncExternalStore(
      sessionIssueStore ? sessionIssueStore.subscribe : () => () => {},
      () => (sessionIssueStore ? sessionIssueStore.getWorkbenchTargetIssueId() : null)
    );
    React.useEffect(() => {
      if (mainActive && workbenchTargetIssue && wbInstanceRef.current) {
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
    }, [configuredTheme]);

    React.useEffect(() => {
      if (wbInstanceRef.current && typeof wbInstanceRef.current.setActivityItems === 'function') {
        wbInstanceRef.current.setActivityItems(activitySnap?.unreadItems || []);
      }
    }, [activitySnap]);

    React.useEffect(() => {
      if (!mainActive) return undefined;
      const onKey = (event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        const target = event.target;
        if (target?.isContentEditable || ['INPUT', 'TEXTAREA'].includes(target?.tagName)) return;
        const root = workbenchRef.current;
        if (root && root.querySelector('[data-role="active-modal"], [data-role="detail-panel"], [role="listbox"]')) {
          return;
        }
        if (typeof ctx?.layout?.selectPanel === 'function') {
          ctx.layout.selectPanel(null);
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [ctx, mainActive]);

    return h(
      'div',
      {
        className: 'rm-dsh-host-frame',
        'data-theme': effectiveTheme,
        'data-theme-override': isThemeOverride ? 'true' : undefined,
        'data-dsh-redmine-panel': '1',
      },
      h(SafeStyleSheet),
      h('div', { ref: companionRef, style: { flexShrink: 0 } }),
      h('div', {
        ref: workbenchRef,
        style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
      })
    );
  }

  return EmbeddedWorkbench;
}
