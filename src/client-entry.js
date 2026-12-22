/**
 * DSH 0.3.x Client Entry (`src/client-entry.js`).
 * Bundled with `web/styles/tokens.css`, `web/core/*`, and `web/views/*` into `client.js`
 * by `scripts/build-client.mjs` (zero third-party runtime/build dependencies).
 *
 * Globals provided by the `window.__ModuleLoader__.load` wrapper in `client.js`:
 * - `React`, `TOKENS_CSS`, `RedmineWorkbenchApiClient`, `RedmineWorkbenchView`, `RedmineCompanionBar`
 */

const NS = 'dsh-redmine';
const SETTINGS_NS = 'dsh-redmine';

const CLIENT_EXTRA_CSS = `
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

const DICTS = {
  zh: {
    title: 'Redmine',
    fullTitle: 'Redmine 工作台',
    settingsTitle: 'Redmine 工作台',
    settingsDesc: '配置 Scutech Redmine 连接地址、API 密钥、默认项目与每日工时定额。所有配置项均为实时生效，无需重启 DSH。',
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
    helpBaseUrl: '留空时回退 REDMINE_BASE_URL 环境变量或默认 https://redmine.scutech.com/redmine/（自动保留 /redmine/ 子路径）。',
    fieldApiKey: 'Redmine API 密钥 (apiKey)',
    helpApiKey: '仅驻留服务端内存，绝不向前端或日志明文回显。留空时回退读取 REDMINE_API_KEY 环境变量。',
    fieldProjectId: '默认项目 ID (defaultProjectId)',
    fieldProjectKey: '默认项目标识 (defaultProjectKey)',
    fieldQaId: '默认测试负责人 ID (defaultQaAssigneeId)',
    helpQaId: '填 0 或留空表示不指定默认测试负责人。',
    fieldKroki: '私有 Kroki 地址 (krokiBaseUrl)',
    helpKroki: '可选，用于服务端渲染 PlantUML / Graphviz 图表；留空则禁用一切外部图表请求。',
    fieldInsecureTls: '跳过上游 TLS 证书校验（仅隔离自签名环境使用）',
    fieldThemeTitle: '界面主题 (theme)',
    helpTheme: '默认跟随 DeepSeek Harness 宿主主题；选择浅色或深色将立即覆盖工作台主题，无需刷新单据列表。',
    themeAuto: '跟随宿主（自动）',
    themeLight: '浅色主题',
    themeDark: '深色主题',
    savedTheme: '界面主题已保存并即时生效。',
    fieldQuotaTitle: '每日工时定额（小时，Asia/Shanghai 口径）',
    fieldMonThu: '周一至周四',
    fieldFri: '周五',
    fieldWeekend: '周末',
  },
  en: {
    title: 'Redmine',
    fullTitle: 'Redmine Workbench',
    settingsTitle: 'Redmine Workbench',
    settingsDesc: 'Configure Scutech Redmine URL, API key, default project, and daily timesheet quotas. Changes take effect live without restarting DSH.',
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
    helpBaseUrl: 'Leave blank to use REDMINE_BASE_URL or default https://redmine.scutech.com/redmine/.',
    fieldApiKey: 'Redmine API Key (apiKey)',
    helpApiKey: 'Stored server-side only and never echoed. Leave blank to fall back to REDMINE_API_KEY.',
    fieldProjectId: 'Default Project ID (defaultProjectId)',
    fieldProjectKey: 'Default Project Key (defaultProjectKey)',
    fieldQaId: 'Default QA Assignee ID (defaultQaAssigneeId)',
    helpQaId: 'Use 0 or blank to leave unassigned.',
    fieldKroki: 'Private Kroki Base URL (krokiBaseUrl)',
    helpKroki: 'Optional self-hosted Kroki endpoint; leave blank to disable diagram requests.',
    fieldInsecureTls: 'Skip upstream TLS verification (isolated self-signed labs only)',
    fieldThemeTitle: 'Workbench Theme (theme)',
    helpTheme: 'Follows DeepSeek Harness host theme by default; explicit light or dark applies immediately without reloading issues.',
    themeAuto: 'Follow Host (Auto)',
    themeLight: 'Light',
    themeDark: 'Dark',
    savedTheme: 'Theme saved and applied live.',
    fieldQuotaTitle: 'Daily Timesheet Quota (hours, Asia/Shanghai)',
    fieldMonThu: 'Mon-Thu',
    fieldFri: 'Friday',
    fieldWeekend: 'Weekend',
  },
};

function detectHostTheme() {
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

function normalizeClientThemeMode(raw) {
  const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return val === 'light' || val === 'dark' ? val : 'auto';
}

function resolveEffectiveTheme(mode) {
  const normalized = normalizeClientThemeMode(mode);
  return normalized === 'auto' ? detectHostTheme() : normalized;
}

function parseNonNegativeNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function createConfigBridge() {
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

function makeClientPlugin(React) {
  const h = React.createElement;

  function RedmineIcon({ size = 18 }) {
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
      h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 3 }),
      h('line', { x1: 3, y1: 9, x2: 21, y2: 9 }),
      h('line', { x1: 9, y1: 9, x2: 9, y2: 20 }),
      h('line', { x1: 15, y1: 9, x2: 15, y2: 20 })
    );
  }

  function StyleSheet() {
    return h('style', null, `${TOKENS_CSS}\n${CLIENT_EXTRA_CSS}`);
  }

  function EmbeddedWorkbench({ ctx, sessionId, mainActive, configBridge, onOpenSettings }) {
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
        v.allowInsecureTls || false,
        v.krokiBaseUrl || '',
      ]);
    }, [configSnap, saveRevision]);

    React.useEffect(() => {
      if (!workbenchRef.current) return undefined;
      const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
      const mountThemeMode = latestThemeRef.current;
      const workbench = new RedmineWorkbenchView({
        mountEl: workbenchRef.current,
        apiClient,
        sessionId: sessionId || null,
        themeMode: mountThemeMode,
        initialTheme: resolveEffectiveTheme(mountThemeMode),
        themeOverride: mountThemeMode !== 'auto',
        themeManagedExternally: true,
        onOpenSettings,
      });
      wbInstanceRef.current = workbench;

      let companion = null;
      if (sessionId && companionRef.current) {
        companion = new RedmineCompanionBar({
          mountEl: companionRef.current,
          apiClient,
          sessionId,
          onStageTimesheetEntry: (entry) => workbench.stageTimesheetEntry(entry),
          onOpenIssueInWorkbench: (issueId) => workbench.openIssueDetail(issueId),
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
    }, [sessionId, onOpenSettings]);

    // Auto-reload mounted workbench immediately after user saves settings (no reload/restart required)
    const lastConfigKeyRef = React.useRef(configVersionKey);
    React.useEffect(() => {
      if (lastConfigKeyRef.current === configVersionKey) return;
      lastConfigKeyRef.current = configVersionKey;
      const wb = wbInstanceRef.current;
      if (wb) {
        wb.loadBootstrapAndIssues().catch((err) => {
          wb.state.bannerMessage = err?.message || '重新加载 Redmine 数据失败';
          wb.render();
        });
      }
    }, [configVersionKey]);

    React.useEffect(() => {
      if (wbInstanceRef.current && typeof wbInstanceRef.current.setTheme === 'function') {
        wbInstanceRef.current.setTheme(configuredTheme);
      }
    }, [configuredTheme]);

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
      h(StyleSheet),
      h('div', { ref: companionRef, style: { flexShrink: 0 } }),
      h('div', {
        ref: workbenchRef,
        style: { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' },
      })
    );
  }

  function SettingsPanel({ ctx, configBridge, t, onClose }) {
    const snap = React.useSyncExternalStore(configBridge.subscribe, configBridge.getSnapshot);
    const val = snap?.value && typeof snap.value === 'object' ? snap.value : {};
    const form = configBridge.getForm();
    const writable = Boolean(form && snap?.status !== 'unavailable' && snap?.writable !== false);

    const [baseUrl, setBaseUrl] = React.useState(() => String(val.baseUrl ?? ''));
    const [apiKeyInput, setApiKeyInput] = React.useState('');
    const [hasStoredKey, setHasStoredKey] = React.useState(() => Boolean(val.apiKey));
    const [projectId, setProjectId] = React.useState(() => String(val.defaultProjectId ?? 13));
    const [projectKey, setProjectKey] = React.useState(() => String(val.defaultProjectKey ?? 'dbackup2'));
    const [qaId, setQaId] = React.useState(() => String(val.defaultQaAssigneeId ?? 0));
    const [krokiBaseUrl, setKrokiBaseUrl] = React.useState(() => String(val.krokiBaseUrl ?? ''));
    const [allowInsecureTls, setAllowInsecureTls] = React.useState(() => Boolean(val.allowInsecureTls));
    const [themeMode, setThemeMode] = React.useState(() => normalizeClientThemeMode(val.theme));
    const [monToThu, setMonToThu] = React.useState(() => String(val.dailyQuota?.monToThuHours ?? 8));
    const [friday, setFriday] = React.useState(() => String(val.dailyQuota?.fridayHours ?? 6));
    const [weekend, setWeekend] = React.useState(() => String(val.dailyQuota?.weekendHours ?? 0));

    const [saving, setSaving] = React.useState(false);
    const [saveMsg, setSaveMsg] = React.useState('');
    const [connStatus, setConnStatus] = React.useState('');
    const [testing, setTesting] = React.useState(false);

    React.useEffect(() => {
      setBaseUrl(String(val.baseUrl ?? ''));
      setHasStoredKey(Boolean(val.apiKey));
      setProjectId(String(val.defaultProjectId ?? 13));
      setProjectKey(String(val.defaultProjectKey ?? 'dbackup2'));
      setQaId(String(val.defaultQaAssigneeId ?? 0));
      setKrokiBaseUrl(String(val.krokiBaseUrl ?? ''));
      setAllowInsecureTls(Boolean(val.allowInsecureTls));
      setThemeMode(normalizeClientThemeMode(val.theme));
      setMonToThu(String(val.dailyQuota?.monToThuHours ?? 8));
      setFriday(String(val.dailyQuota?.fridayHours ?? 6));
      setWeekend(String(val.dailyQuota?.weekendHours ?? 0));
    }, [
      val.baseUrl,
      val.apiKey,
      val.defaultProjectId,
      val.defaultProjectKey,
      val.defaultQaAssigneeId,
      val.krokiBaseUrl,
      val.allowInsecureTls,
      val.theme,
      val.dailyQuota?.monToThuHours,
      val.dailyQuota?.fridayHours,
      val.dailyQuota?.weekendHours,
    ]);

    const runConnectionCheck = React.useCallback(async () => {
      setTesting(true);
      setConnStatus(t('testingConn'));
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const boot = await apiClient.getBootstrap();
        if (boot.configured === false) {
          setConnStatus(boot.configMessage || '尚未配置 Redmine API 密钥。');
        } else {
          const userLabel = boot.currentUser?.name || boot.currentUser?.login || `ID ${boot.currentUser?.id || ''}`;
          const srcLabel = boot.configSource === 'env' ? '环境变量' : '插件设置';
          setConnStatus(
            `连接正常：当前用户 ${userLabel}，活跃版本 ${boot.openVersions?.length ?? 0} 个，配置来源：${srcLabel}（${boot.baseUrl || ''}）`
          );
        }
      } catch (err) {
        setConnStatus(`连接检测失败：${err?.message || String(err)}`);
      } finally {
        setTesting(false);
      }
    }, [t]);

    React.useEffect(() => {
      runConnectionCheck();
    }, [runConnectionCheck]);

    const handleSave = async (event) => {
      if (event) event.preventDefault();
      if (!writable || !form) return;
      setSaving(true);
      setSaveMsg('');
      try {
        const pidNum = Math.max(1, parseInt(projectId, 10) || 13);
        const qaNum = Math.max(0, parseInt(qaId, 10) || 0);
        const mth = parseNonNegativeNumber(monToThu, 8);
        const fri = parseNonNegativeNumber(friday, 6);
        const wk = parseNonNegativeNumber(weekend, 0);
        const normBaseUrl = baseUrl.trim();
        const normProjectKey = projectKey.trim() || 'dbackup2';
        const normKroki = krokiBaseUrl.trim();
        const normTheme = normalizeClientThemeMode(themeMode);

        const prevBaseUrl = String(val.baseUrl ?? '').trim();
        const prevPid = Math.max(1, parseInt(String(val.defaultProjectId ?? 13), 10) || 13);
        const prevProjectKey = String(val.defaultProjectKey ?? 'dbackup2').trim() || 'dbackup2';
        const prevQa = Math.max(0, parseInt(String(val.defaultQaAssigneeId ?? 0), 10) || 0);
        const prevInsecure = Boolean(val.allowInsecureTls);
        const prevKroki = String(val.krokiBaseUrl ?? '').trim();
        const prevMth = parseNonNegativeNumber(val.dailyQuota?.monToThuHours ?? 8, 8);
        const prevFri = parseNonNegativeNumber(val.dailyQuota?.fridayHours ?? 6, 6);
        const prevWk = parseNonNegativeNumber(val.dailyQuota?.weekendHours ?? 0, 0);

        const nonThemeChanged =
          normBaseUrl !== prevBaseUrl ||
          Boolean(apiKeyInput.trim()) ||
          pidNum !== prevPid ||
          normProjectKey !== prevProjectKey ||
          qaNum !== prevQa ||
          Boolean(allowInsecureTls) !== prevInsecure ||
          normKroki !== prevKroki ||
          mth !== prevMth ||
          fri !== prevFri ||
          wk !== prevWk;

        await form.set('theme', normTheme);
        if (nonThemeChanged) {
          await form.set('baseUrl', normBaseUrl);
          if (apiKeyInput.trim()) {
            await form.set('apiKey', apiKeyInput.trim());
            setApiKeyInput('');
            setHasStoredKey(true);
          }
          await form.set('defaultProjectId', pidNum);
          await form.set('defaultProjectKey', normProjectKey);
          await form.set('defaultQaAssigneeId', qaNum);
          await form.set('allowInsecureTls', Boolean(allowInsecureTls));
          await form.set('krokiBaseUrl', normKroki);
          await form.set('dailyQuota', {
            monToThuHours: mth,
            fridayHours: fri,
            weekendHours: wk,
            quotaOverrides: val.dailyQuota?.quotaOverrides || {},
          });
          setSaveMsg(t('saved'));
          configBridge.notifySaved();
          await runConnectionCheck();
        } else {
          setSaveMsg(t('savedTheme'));
        }
      } catch (err) {
        setSaveMsg(`${t('saveFailed')} ${err?.message || ''}`.trim());
      } finally {
        setSaving(false);
      }
    };

    const handleClearKey = async () => {
      if (!writable || !form) return;
      setSaving(true);
      try {
        await form.set('apiKey', '');
        setApiKeyInput('');
        setHasStoredKey(false);
        setSaveMsg('已清空插件内保存的 API 密钥（如环境变量存在则自动回退）。');
        configBridge.notifySaved();
        await runConnectionCheck();
      } catch (err) {
        setSaveMsg(`${t('saveFailed')} ${err?.message || ''}`.trim());
      } finally {
        setSaving(false);
      }
    };

    const openWorkbench = () => {
      if (typeof onClose === 'function') onClose();
      if (typeof ctx?.layout?.selectPanel === 'function') {
        ctx.layout.selectPanel('dsh-redmine');
      }
    };

    const effectiveSettingsTheme = resolveEffectiveTheme(themeMode);
    const isSettingsThemeOverride = themeMode !== 'auto';

    return h(
      'div',
      {
        className: 'rm-settings-wrap',
        'data-theme': effectiveSettingsTheme,
        'data-theme-override': isSettingsThemeOverride ? 'true' : undefined,
        'data-dsh-redmine-settings': '1',
      },
      h(StyleSheet),
      h(
        'div',
        { className: 'rm-settings-card' },
        h(
          'div',
          { className: 'rm-settings-row', style: { justifyContent: 'space-between' } },
          h(
            'div',
            null,
            h('h2', { className: 'rm-settings-title' }, t('settingsTitle')),
            h('p', { className: 'rm-settings-subtitle' }, t('settingsDesc'))
          ),
          h(
            'button',
            { type: 'button', className: 'rm-btn rm-btn-primary', onClick: openWorkbench },
            t('openWorkbench')
          )
        ),
        connStatus && h('div', { className: 'rm-settings-status', role: 'status' }, connStatus),
        !writable && h('div', { className: 'rm-settings-status', role: 'status' }, t('formUnavailable'))
      ),
      h(
        'form',
        { className: 'rm-settings-card', onSubmit: handleSave },
        h(
          'div',
          { className: 'rm-settings-field' },
          h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-baseurl' }, t('fieldBaseUrl')),
          h('input', {
            id: 'rm-cfg-baseurl',
            type: 'url',
            className: 'rm-input',
            value: baseUrl,
            disabled: !writable || saving,
            placeholder: 'https://redmine.scutech.com/redmine/',
            onChange: (e) => setBaseUrl(e.target.value),
          }),
          h('span', { className: 'rm-settings-help' }, t('helpBaseUrl'))
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-apikey' }, t('fieldApiKey')),
          h(
            'div',
            { className: 'rm-settings-row' },
            h('input', {
              id: 'rm-cfg-apikey',
              type: 'password',
              className: 'rm-input',
              style: { flex: '1 1 260px' },
              value: apiKeyInput,
              disabled: !writable || saving,
              autoComplete: 'off',
              placeholder: hasStoredKey ? '已保存密钥（留空保持不变，输入新值可覆盖）' : '输入个人 Redmine API Access Key',
              onChange: (e) => setApiKeyInput(e.target.value),
            }),
            hasStoredKey &&
              h(
                'button',
                { type: 'button', className: 'rm-btn', disabled: !writable || saving, onClick: handleClearKey },
                t('clearApiKey')
              )
          ),
          h('span', { className: 'rm-settings-help' }, t('helpApiKey'))
        ),
        h(
          'div',
          { className: 'rm-settings-grid' },
          h(
            'div',
            { className: 'rm-settings-field' },
            h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-pid' }, t('fieldProjectId')),
            h('input', {
              id: 'rm-cfg-pid',
              type: 'number',
              min: 1,
              className: 'rm-input',
              value: projectId,
              disabled: !writable || saving,
              onChange: (e) => setProjectId(e.target.value),
            })
          ),
          h(
            'div',
            { className: 'rm-settings-field' },
            h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-pkey' }, t('fieldProjectKey')),
            h('input', {
              id: 'rm-cfg-pkey',
              type: 'text',
              className: 'rm-input',
              value: projectKey,
              disabled: !writable || saving,
              onChange: (e) => setProjectKey(e.target.value),
            })
          ),
          h(
            'div',
            { className: 'rm-settings-field' },
            h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-qaid' }, t('fieldQaId')),
            h('input', {
              id: 'rm-cfg-qaid',
              type: 'number',
              min: 0,
              className: 'rm-input',
              value: qaId,
              disabled: !writable || saving,
              onChange: (e) => setQaId(e.target.value),
            }),
            h('span', { className: 'rm-settings-help' }, t('helpQaId'))
          )
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-kroki' }, t('fieldKroki')),
          h('input', {
            id: 'rm-cfg-kroki',
            type: 'url',
            className: 'rm-input',
            value: krokiBaseUrl,
            disabled: !writable || saving,
            placeholder: '留空禁用外部图表渲染',
            onChange: (e) => setKrokiBaseUrl(e.target.value),
          }),
          h('span', { className: 'rm-settings-help' }, t('helpKroki'))
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('span', { className: 'rm-settings-label' }, t('fieldThemeTitle')),
          h(
            'div',
            { className: 'rm-settings-row', role: 'group', 'aria-label': t('fieldThemeTitle') },
            [
              ['auto', t('themeAuto')],
              ['light', t('themeLight')],
              ['dark', t('themeDark')],
            ].map(([modeKey, label]) =>
              h(
                'button',
                {
                  key: modeKey,
                  type: 'button',
                  className: `rm-btn${themeMode === modeKey ? ' rm-btn-active' : ''}`,
                  'aria-pressed': String(themeMode === modeKey),
                  disabled: !writable || saving,
                  onClick: () => setThemeMode(modeKey),
                },
                label
              )
            )
          ),
          h('span', { className: 'rm-settings-help' }, t('helpTheme'))
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('span', { className: 'rm-settings-label' }, t('fieldQuotaTitle')),
          h(
            'div',
            { className: 'rm-settings-grid' },
            h(
              'div',
              { className: 'rm-settings-field' },
              h('label', { className: 'rm-settings-help', htmlFor: 'rm-cfg-q-mth' }, t('fieldMonThu')),
              h('input', {
                id: 'rm-cfg-q-mth',
                type: 'number',
                step: '0.5',
                min: 0,
                max: 24,
                className: 'rm-input',
                value: monToThu,
                disabled: !writable || saving,
                onChange: (e) => setMonToThu(e.target.value),
              })
            ),
            h(
              'div',
              { className: 'rm-settings-field' },
              h('label', { className: 'rm-settings-help', htmlFor: 'rm-cfg-q-fri' }, t('fieldFri')),
              h('input', {
                id: 'rm-cfg-q-fri',
                type: 'number',
                step: '0.5',
                min: 0,
                max: 24,
                className: 'rm-input',
                value: friday,
                disabled: !writable || saving,
                onChange: (e) => setFriday(e.target.value),
              })
            ),
            h(
              'div',
              { className: 'rm-settings-field' },
              h('label', { className: 'rm-settings-help', htmlFor: 'rm-cfg-q-wk' }, t('fieldWeekend')),
              h('input', {
                id: 'rm-cfg-q-wk',
                type: 'number',
                step: '0.5',
                min: 0,
                max: 24,
                className: 'rm-input',
                value: weekend,
                disabled: !writable || saving,
                onChange: (e) => setWeekend(e.target.value),
              })
            )
          )
        ),
        h(
          'label',
          { className: 'rm-settings-row', style: { cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: allowInsecureTls,
            disabled: !writable || saving,
            onChange: (e) => setAllowInsecureTls(e.target.checked),
          }),
          h('span', { className: 'rm-settings-label' }, t('fieldInsecureTls'))
        ),
        h(
          'div',
          { className: 'rm-settings-row' },
          h(
            'button',
            { type: 'submit', className: 'rm-btn rm-btn-primary', disabled: !writable || saving },
            saving ? t('saving') : t('save')
          ),
          h(
            'button',
            { type: 'button', className: 'rm-btn', disabled: testing, onClick: runConnectionCheck },
            testing ? t('testingConn') : t('testConn')
          )
        ),
        saveMsg && h('div', { className: 'rm-settings-status', role: 'status' }, saveMsg)
      )
    );
  }

  return {
    inject: ['slots', 'locale', 'layout'],
    apply(ctx) {
      ctx.effect(() => {
        const dispose = ctx.locale.register(NS, DICTS);
        return typeof dispose === 'function' ? dispose : undefined;
      });
      const t = ctx.locale.bind(NS);
      const configBridge = createConfigBridge();
      ctx.inject(['configForms'], (child) => {
        child.effect(() => configBridge.connect(child.configForms.get(SETTINGS_NS)));
      });

      const openSettingsSection = () => {
        if (typeof ctx?.settings?.open === 'function') {
          ctx.settings.open(SETTINGS_NS);
          return;
        }
        if (typeof ctx?.layout?.openSettings === 'function') {
          ctx.layout.openSettings(SETTINGS_NS);
          return;
        }
        if (typeof ctx?.layout?.selectPanel === 'function') {
          ctx.layout.selectPanel('settings');
        }
      };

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
          onOpenSettings: openSettingsSection,
        });
      }

      function Conversation(props) {
        return h(EmbeddedWorkbench, {
          ctx,
          sessionId: props?.sessionId || null,
          mainActive: false,
          configBridge,
          onOpenSettings: openSettingsSection,
        });
      }

      const entries = [
        [{ name: 'settings.section', id: 'dsh-redmine', order: 70, label: () => t('settingsTitle') }, Settings],
        [{ name: 'sidebar.panellist', id: 'dsh-redmine', order: 70, label: () => t('title') }, Sidebar],
        [{ name: 'main', key: 'dsh-redmine' }, Main],
        [{ name: 'conversation.view', id: 'dsh-redmine', order: 60, label: () => t('title') }, Conversation],
      ];

      for (const [options, component] of entries) {
        ctx.slots.inject(options.name, () => ctx.slots.register(options, component));
      }
    },
  };
}
