/**
 * Shared client constants, global/extra CSS, i18n dictionaries, and pure helpers (`src/client/constants.js`).
 */

export const NS = 'dsh-redmine';
export const SETTINGS_NS = 'dsh-redmine';
export const DRAWER_ID = 'dsh-redmine/issue-drawer';
export const DRAWER_KIND = 'dsh-redmine-issue';
export const FORGE_REVIEW_PREFIX = 'dsh-resource://forge-review/';

export const BADGE_GLOBAL_CSS = `
.rm-nav-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  background: var(--rm-accent-primary, var(--dsh-accent-primary, hsl(210 92% 66%)));
  color: var(--rm-text-on-accent, var(--dsh-text-on-accent, hsl(222 30% 8%)));
}
.rm-header-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 9px;
  border-radius: 999px;
  border: 1px solid var(--rm-border-input, var(--dsh-border-subtle, hsl(220 14% 32%)));
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.rm-header-pill:hover {
  background: var(--rm-bg-hover, var(--dsh-bg-hover, hsl(220 14% 24% / 0.35)));
}
.rm-header-pill[data-active="true"] {
  border-color: var(--rm-accent-primary, var(--dsh-accent-primary, hsl(210 92% 66%)));
}
`;

export const CLIENT_EXTRA_CSS = `
.rm-dsh-host-frame {
  display: flex;
  flex-direction: column;
  height: 100%;
  max-height: 100vh;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  background: var(--rm-bg-canvas);
  color: var(--rm-text-primary);
}
.rm-dsh-host-frame .rm-root {
  height: 100%;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}
.rm-settings-wrap {
  max-width: 720px;
  padding: 16px 20px 32px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--rm-text-primary);
}
.rm-settings-card {
  border: 1px solid var(--rm-border-subtle);
  border-radius: 10px;
  padding: 16px;
  background: var(--rm-bg-surface);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.rm-settings-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
}
.rm-settings-subtitle {
  margin: 0;
  font-size: 13px;
  color: var(--rm-text-secondary);
  line-height: 1.5;
}
.rm-settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}
.rm-settings-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.rm-settings-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--rm-text-primary);
}
.rm-settings-help {
  font-size: 12px;
  color: var(--rm-text-muted);
  line-height: 1.4;
}
.rm-settings-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.rm-settings-status {
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--rm-border-subtle);
  background: var(--rm-bg-elevated);
  font-size: 13px;
  line-height: 1.5;
}
`;

export const DICTS = {
  zh: {
    title: 'Redmine',
    fullTitle: 'Redmine 工作台',
    settingsTitle: 'Redmine 工作台',
    settingsDesc: '配置 Redmine 连接地址、API 密钥、默认项目、正文格式、时区、Profile 与每日工时定额。所有配置项均为实时生效，无需重启 DSH。',
    openWorkbench: '打开工作台',
    backToChat: '返回会话',
    save: '保存配置',
    saving: '保存中...',
    saved: '配置已保存并实时生效。',
    saveFailed: '保存配置失败，请检查权限或重试。',
    testConn: '测试连接',
    testingConn: '正在检测连接...',
    formUnavailable: '当前宿主未提供可写配置表单接口，你仍可通过环境变量 REDMINE_BASE_URL 与 REDMINE_API_KEY 进行配置。',
    clearApiKey: '清空已存密钥',
    fieldBaseUrl: 'Redmine 服务地址 (baseUrl)',
    helpBaseUrl: '填写目标 Redmine 地址（如 https://redmine.example.com/ 或含子路径 https://redmine.example.com/redmine/），留空时回退 REDMINE_BASE_URL 环境变量。',
    fieldApiKey: 'Redmine API 密钥 (apiKey)',
    helpApiKey: '优先保存至本机 DSH 凭据存储（~/.dsh/.credentials.yaml，0600 权限且跨 Desktop/Web 共享），绝不明文回显。留空时回退 REDMINE_API_KEY 环境变量。',
    fieldAutoRefreshTitle: '新动态后台检测周期 (autoRefreshMinutes)',
    helpAutoRefresh: '默认每 5 分钟轻量检测指派/关注/提报单据变更并在侧栏显示角标；窗口隐藏时自动暂停，断网自动退避。',
    refreshOff: '关闭',
    fieldDesktopNotif: '检测到新动态时发送系统桌面通知（单轮多条自动合并为 1 条）',
    savedPrefs: '偏好设置已保存并即时生效。',
    updateSectionTitle: '插件版本与在线更新',
    updateCheck: '检查更新',
    updateChecking: '正在检查更新...',
    updateApply: '立即升级',
    updateApplying: '正在升级并等待热重载...',
    updateCopySwitch: '复制 Git 安装命令',
    updateCopied: '已复制切换命令，可在 DSH 插件发现页添加索引或使用该命令安装。',
    fieldProjectId: '默认项目 ID (defaultProjectId)',
    fieldProjectKey: '默认项目标识 (defaultProjectKey)',
    fieldQaId: '默认测试负责人 ID (defaultQaAssigneeId)',
    helpQaId: '填 0 或留空表示不指定默认测试负责人。',
    fieldKroki: '私有 Kroki 地址 (krokiBaseUrl)',
    helpKroki: '可选，用于服务端渲染 PlantUML / Graphviz 图表；留空则禁用一切外部图表请求。',
    fieldGitlabRepo: '默认 GitLab 仓库地址 (defaultGitlabRepoUrl)',
    helpGitlabRepo: '可选，无 Git 工作区会话下用于按分支字段反查关联 GitLab MR（如 https://gitlab.example.com/group/project）。',
    fieldTextFormatting: '正文格式 (textFormatting)',
    helpTextFormatting: '读路径支持自动识别；写路径（评论与草稿）仅按显式配置格式化，auto 模式下以双格式兼容纯文本输出。',
    fieldTimezone: 'IANA 时区 (timezone)',
    helpTimezone: '留空默认使用系统/浏览器时区；可指定如 Asia/Shanghai、UTC、America/Los_Angeles。',
    profileSectionTitle: '自定义实例 Profile (schemaVersion: 2)',
    profileReload: '重新加载 Profile',
    profileImport: '导入 Profile JSON',
    profileExport: '导出 Profile JSON',
    profileReset: '重置为标准 Redmine',
    profileAckDrift: '确认本会话继续使用',
    drawerTabTitle: 'Redmine 工单',
    drawerGuideTitle: 'Redmine 关联工单',
    drawerGuideDesc: '在对话旁查看绑定单据、关联 GitLab MR、流转状态与登记工时',
    fieldInsecureTls: '跳过上游 TLS 证书校验（仅隔离自签名环境使用）',
    fieldThemeTitle: '界面主题 (theme)',
    helpTheme: '默认跟随 DeepSeek Harness 宿主主题；选择浅色或深色将立即覆盖工作台主题，无需刷新单据列表。',
    themeAuto: '跟随宿主（自动）',
    themeLight: '浅色主题',
    themeDark: '深色主题',
    savedTheme: '界面主题已保存并即时生效。',
    fieldQuotaTitle: '每日工时定额（小时，按已配置时区口径）',
    fieldMonThu: '周一至周四',
    fieldFri: '周五',
    fieldWeekend: '周末',
  },
  en: {
    title: 'Redmine',
    fullTitle: 'Redmine Workbench',
    settingsTitle: 'Redmine Workbench',
    settingsDesc: 'Configure Redmine URL, API key, default project, text formatting, timezone, Profile, and daily timesheet quotas. Changes take effect live without restarting DSH.',
    openWorkbench: 'Open Workbench',
    backToChat: 'Back to conversation',
    save: 'Save settings',
    saving: 'Saving...',
    saved: 'Settings saved and applied live.',
    saveFailed: 'Failed to save settings.',
    testConn: 'Test connection',
    testingConn: 'Testing connection...',
    formUnavailable: 'Host config form is unavailable; configure via REDMINE_BASE_URL and REDMINE_API_KEY environment variables.',
    clearApiKey: 'Clear stored key',
    fieldBaseUrl: 'Redmine Base URL (baseUrl)',
    helpBaseUrl: 'Target Redmine URL (e.g. https://redmine.example.com/); leave blank to use REDMINE_BASE_URL.',
    fieldApiKey: 'Redmine API Key (apiKey)',
    helpApiKey: 'Stored in local DSH credential store (~/.dsh/.credentials.yaml, mode 0600, shared across Desktop/Web) and never echoed. Falls back to REDMINE_API_KEY.',
    fieldAutoRefreshTitle: 'Activity Auto-Refresh Interval (autoRefreshMinutes)',
    helpAutoRefresh: 'Checks assigned/watched/reported updates in background with sidebar badge; pauses when hidden and backs off when offline.',
    refreshOff: 'Off',
    fieldDesktopNotif: 'Send aggregated desktop notification on new updates (requires permission)',
    savedPrefs: 'Preferences saved and applied live.',
    updateSectionTitle: 'Plugin Version & Online Updates',
    updateCheck: 'Check for updates',
    updateChecking: 'Checking...',
    updateApply: 'Upgrade now',
    updateApplying: 'Upgrading and waiting for reload...',
    updateCopySwitch: 'Copy Git install spec',
    updateCopied: 'Copied Git install spec.',
    fieldProjectId: 'Default Project ID (defaultProjectId)',
    fieldProjectKey: 'Default Project Key (defaultProjectKey)',
    fieldQaId: 'Default QA Assignee ID (defaultQaAssigneeId)',
    helpQaId: 'Use 0 or blank to leave unassigned.',
    fieldKroki: 'Private Kroki Base URL (krokiBaseUrl)',
    helpKroki: 'Optional self-hosted Kroki endpoint; leave blank to disable diagram requests.',
    fieldGitlabRepo: 'Default GitLab Repository URL (defaultGitlabRepoUrl)',
    helpGitlabRepo: 'Optional fallback GitLab repo URL to resolve branch custom field when no git workspace is attached.',
    fieldTextFormatting: 'Text Formatting (textFormatting)',
    helpTextFormatting: 'Reads support auto detection; writes format strictly per explicit setting (auto emits safe plain text).',
    fieldTimezone: 'IANA Timezone (timezone)',
    helpTimezone: 'Leave blank to use system/browser timezone; e.g. UTC, Asia/Shanghai, America/Los_Angeles.',
    profileSectionTitle: 'Custom Instance Profile (schemaVersion: 2)',
    profileReload: 'Reload Profile',
    profileImport: 'Import Profile JSON',
    profileExport: 'Export Profile JSON',
    profileReset: 'Reset to Standard Redmine',
    profileAckDrift: 'Acknowledge drift for this session',
    drawerTabTitle: 'Redmine Issue',
    drawerGuideTitle: 'Redmine Issue',
    drawerGuideDesc: 'Inspect bound issue, linked GitLab MRs, transitions, and timesheet beside chat',
    fieldInsecureTls: 'Skip upstream TLS verification (isolated self-signed labs only)',
    fieldThemeTitle: 'Workbench Theme (theme)',
    helpTheme: 'Follows DeepSeek Harness host theme by default; explicit light or dark applies immediately without reloading issues.',
    themeAuto: 'Follow Host (Auto)',
    themeLight: 'Light',
    themeDark: 'Dark',
    savedTheme: 'Theme saved and applied live.',
    fieldQuotaTitle: 'Daily Timesheet Quota (hours, configured timezone)',
    fieldMonThu: 'Mon-Thu',
    fieldFri: 'Friday',
    fieldWeekend: 'Weekend',
  },
};

export function detectHostTheme() {
  if (typeof document === 'undefined') return 'dark';
  const root = document.documentElement;
  const attr = (root.getAttribute('data-theme') || root.getAttribute('data-color-scheme') || '').toLowerCase();
  if (attr === 'light') return 'light';
  if (attr === 'dark') return 'dark';
  if (root.classList.contains('light')) return 'light';
  if (root.classList.contains('dark')) return 'dark';
  if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
    return 'light';
  }
  return 'dark';
}

export function normalizeClientThemeMode(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return val === 'light' || val === 'dark' ? val : 'auto';
}

export function resolveEffectiveTheme(mode) {
  const normalized = normalizeClientThemeMode(mode);
  return normalized === 'auto' ? detectHostTheme() : normalized;
}

export function subscribeHostTheme(listener) {
  if (typeof listener !== 'function') return () => {};
  const cleanups = [];
  if (typeof document !== 'undefined' && document.documentElement && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(() => listener());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-color-scheme', 'class'],
    });
    cleanups.push(() => observer.disconnect());
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mql = window.matchMedia('(prefers-color-scheme: light)');
    if (mql && typeof mql.addEventListener === 'function') {
      const onChange = () => listener();
      mql.addEventListener('change', onChange);
      cleanups.push(() => mql.removeEventListener('change', onChange));
    }
  }
  return () => {
    for (const fn of cleanups) fn();
  };
}

export function parseNonNegativeNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function normalizeAutoRefreshMinutes(raw) {
  const n = Number(raw ?? 5);
  return n === 0 || n === 1 || n === 5 || n === 10 || n === 15 ? n : 5;
}

export function isSafeClientHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function formatTimerHms(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec || 0)));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
