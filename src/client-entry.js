/**
 * DSH 0.3.x Client Entry (`src/client-entry.js`).
 * Bundled with `web/styles/tokens.css`, `web/core/*`, `web/views/*`, and `src/client/*` into `client.js`
 * by `scripts/build-client.mjs` (zero third-party runtime/build dependencies).
 */
import {
  BADGE_GLOBAL_CSS,
  CLIENT_EXTRA_CSS,
  DICTS,
  DRAWER_ID,
  DRAWER_KIND,
  NS,
  SETTINGS_NS,
} from './client/constants.js';
import { makeClientUiPrimitives } from './client/ui-primitives.js';
import { createSessionIssueStore } from './client/session-issue-store.js';
import { createConfigBridge } from './client/config-bridge.js';
import { createActivityMonitor } from './client/activity-monitor.js';
import { createForgeNavigationActions } from './client/forge-actions.js';
import { makeEmbeddedWorkbench } from './client/embedded-workbench.js';
import { makeSettingsProfileCard } from './client/settings-profile-card.js';
import { makeSettingsContextCard } from './client/settings-context-card.js';
import { makeSettingsUpdateCard } from './client/settings-update-card.js';
import { makeSettingsPanel } from './client/settings-panel.js';
import { makeDrawerSections } from './client/drawer-sections.js';
import { makeDrawerCloseoutPanel } from './client/drawer-closeout-panel.js';
import { makeRightSidebarDrawer } from './client/right-sidebar-drawer.js';

export function makeClientPlugin(React) {
  const h = React.createElement;
  const tokensCss = typeof TOKENS_CSS === 'string' ? TOKENS_CSS : '';
  const { RedmineIcon, StyleSheet } = makeClientUiPrimitives(React, tokensCss);
  const EmbeddedWorkbench = makeEmbeddedWorkbench(React, { StyleSheet });
  const SettingsProfileCard = makeSettingsProfileCard(React);
  const SettingsContextCard = makeSettingsContextCard(React);
  const SettingsUpdateCard = makeSettingsUpdateCard(React);
  const SettingsPanel = makeSettingsPanel(React, {
    StyleSheet,
    SettingsProfileCard,
    SettingsContextCard,
    SettingsUpdateCard,
  });
  const DrawerSections = makeDrawerSections(React);
  const DrawerCloseoutPanel = makeDrawerCloseoutPanel(React);
  const RedmineIssueDrawer = makeRightSidebarDrawer(React, { StyleSheet, DrawerSections, DrawerCloseoutPanel });

  return {
    inject: ['slots', 'locale', 'layout'],
    apply(ctx) {
      ctx.effect(() => {
        const dispose = ctx.locale.register(NS, DICTS);
        return typeof dispose === 'function' ? dispose : undefined;
      });
      ctx.effect(() => {
        if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
          return undefined;
        }
        const styleEl = document.createElement('style');
        styleEl.setAttribute('data-dsh-redmine-badge', '1');
        styleEl.textContent = BADGE_GLOBAL_CSS;
        document.head.appendChild(styleEl);
        const mainStyleEl = document.createElement('style');
        mainStyleEl.setAttribute('data-dsh-redmine-styles', '1');
        mainStyleEl.textContent = `${tokensCss}\n${CLIENT_EXTRA_CSS}`;
        document.head.appendChild(mainStyleEl);
        return () => {
          styleEl.remove?.();
          mainStyleEl.remove?.();
        };
      });
      const t = ctx.locale.bind(NS);
      const configBridge = createConfigBridge();
      const sessionIssueStore = createSessionIssueStore();
      const sidebarRightRef = { service: null, tabs: null };

      ctx.inject(['settingsScope'], (child) => {
        child.effect(() => {
          const scope = child.settingsScope.bind({
            namespace: SETTINGS_NS,
            decode: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}),
          });
          const disconnect = configBridge.connect(scope, { priority: 2 });
          return () => {
            disconnect();
            if (typeof scope?.dispose === 'function') {
              void scope.dispose();
            }
          };
        });
      });

      ctx.inject(['configForms'], (child) => {
        child.effect(() => configBridge.connect(child.configForms.get(SETTINGS_NS), { priority: 1 }));
      });

      ctx.inject(['sidebarRight', 'sidebarRightTabs'], (srChild) => {
        sidebarRightRef.service = srChild.sidebarRight || null;
        sidebarRightRef.tabs = srChild.sidebarRightTabs || null;
        srChild.effect(() => {
          const disposeTab =
            typeof srChild.sidebarRightTabs?.register === 'function'
              ? srChild.sidebarRightTabs.register({
                  id: DRAWER_ID,
                  kind: DRAWER_KIND,
                  keepMounted: true,
                  title: () => t('drawerTabTitle'),
                  guide: [
                    {
                      id: 'bound-issue',
                      order: 65,
                      title: () => t('drawerGuideTitle'),
                      description: () => t('drawerGuideDesc'),
                      icon: RedmineIcon,
                    },
                  ],
                })
              : undefined;
          return () => {
            if (typeof disposeTab === 'function') disposeTab();
            if (sidebarRightRef.service === srChild.sidebarRight) {
              sidebarRightRef.service = null;
              sidebarRightRef.tabs = null;
            }
          };
        });
      });

      const activityMonitor = createActivityMonitor({
        configBridge,
        onSelectPanel: () => {
          if (typeof ctx?.layout?.selectPanel === 'function') {
            ctx.layout.selectPanel('dsh-redmine');
          }
        },
      });
      ctx.effect(() => {
        activityMonitor.start();
        return () => activityMonitor.dispose();
      });

      const {
        openSettingsSection,
        openForgeMr,
        openForgeChanges,
        openIssueDrawer,
        openInWorkbench,
      } = createForgeNavigationActions({ ctx, sidebarRightRef, sessionIssueStore });

      function Settings(props) {
        return h(SettingsPanel, {
          ctx,
          configBridge,
          t,
          onClose: typeof props?.close === 'function' ? props.close : undefined,
        });
      }

      function Sidebar(props) {
        return h(RedmineIcon, { size: props?.size || 18 });
      }

      function SidebarBadge() {
        const snap = React.useSyncExternalStore(activityMonitor.subscribe, activityMonitor.getSnapshot);
        if (!snap || snap.unreadCount <= 0) return null;
        const label = snap.unreadCount > 99 ? '99+' : String(snap.unreadCount);
        return h('span', { className: 'rm-nav-badge', 'aria-hidden': 'true' }, label);
      }

      function DrawerTab(props) {
        return h(RedmineIssueDrawer, {
          ctx,
          sessionId: props?.sessionId || null,
          configBridge,
          activityMonitor,
          sessionIssueStore,
          onOpenForgeMr: openForgeMr,
          onOpenForgeChanges: openForgeChanges,
          onOpenInWorkbench: openInWorkbench,
          onOpenSettings: openSettingsSection,
        });
      }

      function DrawerTabTitle(props) {
        const sid = props?.sessionId || null;
        const entry = React.useSyncExternalStore(
          sessionIssueStore.subscribe,
          () => sessionIssueStore.getEntry(sid)
        );
        const bound = entry?.projection?.boundIssue;
        if (entry?.overrideIssueId && entry.overrideIssueId !== bound?.id) {
          return h('span', null, `#${entry.overrideIssueId}`);
        }
        if (bound?.id) {
          return h('span', null, `#${bound.id} ${bound.statusName || ''}`.trim());
        }
        return h('span', null, t('drawerTabTitle'));
      }

      function SessionHeaderPill(props) {
        const sid = props?.sessionId || null;
        const entry = React.useSyncExternalStore(
          sessionIssueStore.subscribe,
          () => sessionIssueStore.getEntry(sid)
        );
        React.useEffect(() => {
          if (sid) void sessionIssueStore.ensureLoaded(sid);
        }, [sid]);
        const bound = entry?.projection?.boundIssue;
        const running = Boolean(entry?.projection?.timer?.running);
        const label = bound?.id
          ? `#${bound.id}${bound.statusName ? ` ${bound.statusName}` : ''}${running ? ' [计时中]' : ''}`
          : '关联工单';
        return h(
          'button',
          {
            type: 'button',
            className: 'rm-header-pill',
            'data-active': bound?.id ? 'true' : 'false',
            title: bound?.subject || '打开 Redmine 关联工单抽屉',
            onClick: () => openIssueDrawer({ sessionId: sid, clearOverride: true }),
          },
          h(RedmineIcon, { size: 14 }),
          h('span', null, label)
        );
      }

      function ForgeCardRedmineAction(props) {
        const sid = props?.sessionId || null;
        const entry = React.useSyncExternalStore(
          sessionIssueStore.subscribe,
          () => sessionIssueStore.getEntry(sid)
        );
        React.useEffect(() => {
          if (sid) void sessionIssueStore.ensureLoaded(sid);
        }, [sid]);
        const boundId = entry?.projection?.boundIssue?.id || null;
        if (!boundId) return null;
        return h(
          'button',
          {
            type: 'button',
            className: 'rm-header-pill',
            title: `在右侧栏查看当前会话绑定的 Redmine 工单 #${boundId}（按住 Shift 分屏打开）`,
            onClick: (e) =>
              openIssueDrawer({
                sessionId: sid,
                clearOverride: true,
                preferNewPane: Boolean(e?.shiftKey || e?.altKey),
              }),
          },
          h(RedmineIcon, { size: 13 }),
          h('span', null, `#${boundId}`)
        );
      }

      function Main(props) {
        const sessionId =
          typeof props?.useSessions === 'function'
            ? props.useSessions(
                (snapshot) =>
                  Object.values(snapshot?.byId || {}).find((row) => (row?.retainedBy?.mainView ?? 0) > 0)?.id
              )
            : null;
        const activePanel =
          typeof props?.usePanelInfo === 'function' ? props.usePanelInfo((info) => info?.activePanelId) : 'dsh-redmine';
        return h(EmbeddedWorkbench, {
          ctx,
          sessionId,
          mainActive: activePanel === 'dsh-redmine',
          configBridge,
          activityMonitor,
          sessionIssueStore,
          SettingsPanel,
          t,
          onOpenSettings: openSettingsSection,
          onOpenForgeMr: openForgeMr,
        });
      }

      function Conversation(props) {
        return h(EmbeddedWorkbench, {
          ctx,
          sessionId: props?.sessionId || null,
          mainActive: false,
          configBridge,
          activityMonitor,
          sessionIssueStore,
          SettingsPanel,
          t,
          onOpenSettings: openSettingsSection,
          onOpenForgeMr: openForgeMr,
        });
      }

      const entries = [
        [{ name: 'settings.section', id: 'dsh-redmine', order: 70, label: () => t('settingsTitle') }, Settings],
        [{ name: 'sidebar.panellist', id: 'dsh-redmine', order: 70, label: () => t('title') }, Sidebar],
        [{ name: 'sidebar.panellist.trailing', id: 'dsh-redmine', order: 70 }, SidebarBadge],
        [{ name: 'main', key: 'dsh-redmine' }, Main],
        [{ name: 'conversation.view', id: 'dsh-redmine', order: 60, label: () => t('title') }, Conversation],
        [{ name: 'sidebar.right.pane.tab', key: DRAWER_ID }, DrawerTab],
        [{ name: 'sidebar.right.pane.tab.title', key: DRAWER_ID }, DrawerTabTitle],
        [{ name: 'conversation.session.header.utilities', id: 'dsh-redmine-drawer-trigger', order: 45 }, SessionHeaderPill],
        [{ name: 'forge.change-request.card.actions', id: 'dsh-redmine-open-issue', order: 40 }, ForgeCardRedmineAction],
      ];

      for (const [options, component] of entries) {
        ctx.slots.inject(options.name, () => ctx.slots.register(options, component));
      }
    },
  };
}
