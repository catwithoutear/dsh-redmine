/**
 * Cross-panel navigation actions between Redmine workbench, settings, drawer, and Forge MR views.
 */
import {
  DRAWER_KIND,
  FORGE_REVIEW_PREFIX,
  SETTINGS_NS,
  isSafeClientHttpUrl,
} from './constants.js';

export function createForgeNavigationActions({ ctx, sidebarRightRef, sessionIssueStore }) {
  const openSettingsSection = (opts = {}) => {
    const focus = typeof opts === 'string' && opts ? opts : typeof opts?.focus === 'string' && opts.focus ? opts.focus : 'general';
    // Safely probe optional `settings` service via `ctx.get('settings')` (never raw `ctx.settings` in Cordis v4)
    let settingsSvc = null;
    try {
      settingsSvc = typeof ctx?.get === 'function' ? ctx.get('settings') : null;
    } catch {
      settingsSvc = null;
    }
    if (typeof settingsSvc?.open === 'function') {
      settingsSvc.open(SETTINGS_NS);
      return;
    }
    if (typeof ctx?.layout?.openSettings === 'function') {
      ctx.layout.openSettings(SETTINGS_NS);
      return;
    }
    // DSH 0.3.x: SettingsRoot dialog state is private to ui-settings-general;
    // open our embedded SettingsPanel inside the Redmine workbench main panel instead.
    sessionIssueStore?.requestOpenSettings?.(focus);
    if (typeof ctx?.layout?.selectPanel === 'function') {
      ctx.layout.selectPanel('dsh-redmine');
    }
  };

  const openForgeMr = (mrUrl, { preferNewPane = false, canOpenInForge = true } = {}) => {
    if (!isSafeClientHttpUrl(mrUrl)) return;
    const sr = sidebarRightRef.service || (typeof ctx?.get === 'function' ? ctx.get('sidebarRight') : ctx?.sidebarRight);
    const tabs = sidebarRightRef.tabs || (typeof ctx?.get === 'function' ? ctx.get('sidebarRightTabs') : ctx?.sidebarRightTabs);
    const addr = `${FORGE_REVIEW_PREFIX}${encodeURIComponent(mrUrl)}`;
    const canResolveInTabs =
      typeof tabs?.candidates === 'function' ? tabs.candidates(addr).length > 0 : true;
    const openExternal = () => {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        window.open(mrUrl, '_blank', 'noopener,noreferrer');
      }
    };
    if (canOpenInForge && canResolveInTabs && sr && typeof sr.openResource === 'function') {
      const openOpts = preferNewPane ? { preferNewPane: true } : { destination: 'sidebar' };
      const tryOpenNow = () => {
        try {
          sr.openResource(addr, openOpts);
          return true;
        } catch {
          return false;
        }
      };
      const hasMountedSession =
        typeof sr.mounted?.getSnapshot === 'function' ? Boolean(sr.mounted.getSnapshot()) : true;
      if (hasMountedSession && tryOpenNow()) return;

      // If triggered from Main Workbench (`main:dsh-redmine`), switch back to the conversation surface first
      if (!hasMountedSession && typeof ctx?.layout?.selectPanel === 'function') {
        ctx.layout.selectPanel(null);
        let attempts = 0;
        const retryOpen = () => {
          attempts += 1;
          if (typeof sr.mounted?.getSnapshot === 'function' && sr.mounted.getSnapshot()) {
            if (!tryOpenNow()) openExternal();
            return;
          }
          if (attempts < 10 && typeof setTimeout === 'function') {
            setTimeout(retryOpen, 40);
            return;
          }
          if (!tryOpenNow()) openExternal();
        };
        if (typeof setTimeout === 'function') {
          setTimeout(retryOpen, 30);
          return;
        }
      }
    }
    openExternal();
  };

  const openForgeChanges = (sessionId, mrUrl) => {
    if (!isSafeClientHttpUrl(mrUrl)) return;
    const fc = typeof ctx?.get === 'function' ? ctx.get('forgeChanges') : ctx?.forgeChanges;
    if (sessionId && fc && typeof fc.open === 'function') {
      try {
        fc.open({ sessionId, source: { kind: 'change', url: mrUrl } });
        return;
      } catch {
        // fall back to review view
      }
    }
    openForgeMr(mrUrl, { preferNewPane: false, canOpenInForge: true });
  };

  const openIssueDrawer = ({ sessionId = null, issueId = null, clearOverride = false, preferNewPane = false } = {}) => {
    if (sessionId) {
      if (clearOverride) {
        sessionIssueStore.clearOverrideIssue(sessionId);
      } else if (issueId) {
        sessionIssueStore.setOverrideIssue(sessionId, issueId);
      }
    }
    const sr = sidebarRightRef.service || (typeof ctx?.get === 'function' ? ctx.get('sidebarRight') : ctx?.sidebarRight);
    if (sr && typeof sr.openTab === 'function') {
      try {
        sr.openTab(DRAWER_KIND, preferNewPane ? { preferNewPane: true } : {});
        return;
      } catch {
        // fall back to main panel
      }
    }
    if (issueId) sessionIssueStore.requestOpenInWorkbench(issueId);
    if (typeof ctx?.layout?.selectPanel === 'function') {
      ctx.layout.selectPanel('dsh-redmine');
    }
  };

  const openInWorkbench = (_sessionId, issueId) => {
    if (issueId) {
      sessionIssueStore.requestOpenInWorkbench(issueId);
    }
    if (typeof ctx?.layout?.selectPanel === 'function') {
      ctx.layout.selectPanel('dsh-redmine');
    }
  };

  return {
    openSettingsSection,
    openForgeMr,
    openForgeChanges,
    openIssueDrawer,
    openInWorkbench,
  };
}
