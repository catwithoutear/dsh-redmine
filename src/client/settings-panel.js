/**
 * DSH Settings section panel for `dsh-redmine` configuration & connection checks.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';
import { hasPersistedSettingsMismatch } from './config-bridge.js';
import {
  detectHostTheme,
  normalizeAutoRefreshMinutes,
  normalizeClientThemeMode,
  parseNonNegativeNumber,
  subscribeHostTheme,
} from './constants.js';

export function makeSettingsPanel(React, { StyleSheet, SettingsProfileCard, SettingsContextCard, SettingsUpdateCard } = {}) {
  const h = React.createElement;
  const SafeStyleSheet = StyleSheet || (() => null);

  function SettingsPanel({ ctx, configBridge, t, onClose, initialFocus = '', focusNonce = 0 }) {
    const snap = React.useSyncExternalStore(configBridge.subscribe, configBridge.getSnapshot);
    const val = snap?.value && typeof snap.value === 'object' ? snap.value : {};
    const form = configBridge.getForm();
    const loadingConfig = Boolean(form && snap?.status === 'loading');
    const writable = Boolean(form && snap?.status !== 'unavailable' && snap?.status !== 'loading' && snap?.writable !== false);

    const [baseUrl, setBaseUrl] = React.useState(() => String(val.baseUrl ?? ''));
    const [apiKeyInput, setApiKeyInput] = React.useState('');
    const [hasStoredKey, setHasStoredKey] = React.useState(() => Boolean(val.apiKey));
    const [projectId, setProjectId] = React.useState(() => String(val.defaultProjectId ?? 0));
    const [projectKey, setProjectKey] = React.useState(() => String(val.defaultProjectKey ?? ''));
    const [qaId, setQaId] = React.useState(() => String(val.defaultQaAssigneeId ?? 0));
    const [krokiBaseUrl, setKrokiBaseUrl] = React.useState(() => String(val.krokiBaseUrl ?? ''));
    const [defaultGitlabRepoUrl, setDefaultGitlabRepoUrl] = React.useState(() => String(val.defaultGitlabRepoUrl ?? ''));
    const [textFormatting, setTextFormatting] = React.useState(() => String(val.textFormatting || 'auto'));
    const [timezone, setTimezone] = React.useState(() => String(val.timezone ?? ''));
    const [allowInsecureTls, setAllowInsecureTls] = React.useState(() => Boolean(val.allowInsecureTls));
    const [themeMode, setThemeMode] = React.useState(() => normalizeClientThemeMode(val.theme));
    const [autoRefreshMinutes, setAutoRefreshMinutes] = React.useState(() =>
      normalizeAutoRefreshMinutes(val.autoRefreshMinutes)
    );
    const [desktopNotifications, setDesktopNotifications] = React.useState(() => Boolean(val.desktopNotifications));
    const [monToThu, setMonToThu] = React.useState(() => String(val.dailyQuota?.monToThuHours ?? 8));
    const [friday, setFriday] = React.useState(() => String(val.dailyQuota?.fridayHours ?? 8));
    const [weekend, setWeekend] = React.useState(() => String(val.dailyQuota?.weekendHours ?? 0));

    const [credStorage, setCredStorage] = React.useState({
      available: false,
      writable: false,
      hasStoredRecord: false,
      recordKey: 'dsh-redmine/default',
    });
    const [pluginVersion, setPluginVersion] = React.useState('');

    const mountedRef = React.useRef(true);
    const connSeqRef = React.useRef(0);
    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const [saving, setSaving] = React.useState(false);
    const [saveMsg, setSaveMsg] = React.useState('');
    const [connStatus, setConnStatus] = React.useState('');
    const [testing, setTesting] = React.useState(false);
    const [onboardingHint, setOnboardingHint] = React.useState(null);
    const [availableProjects, setAvailableProjects] = React.useState([]);
    const [loadingProjects, setLoadingProjects] = React.useState(false);

    const loadCredentialStatus = React.useCallback(async () => {
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const status = await apiClient.getCredentialsStatus();
        if (!mountedRef.current) return status;
        if (status?.pluginVersion) setPluginVersion(String(status.pluginVersion));
        if (status?.credentialStorage) {
          setCredStorage(status.credentialStorage);
          setHasStoredKey(Boolean(status.credentialStorage.hasStoredRecord || status.configSource === 'settings' || val.apiKey));
        }
        return status;
      } catch {
        return null;
      }
    }, [val.apiKey]);

    React.useEffect(() => {
      setBaseUrl(String(val.baseUrl ?? ''));
      setProjectId(String(val.defaultProjectId ?? 0));
      setProjectKey(String(val.defaultProjectKey ?? ''));
      setQaId(String(val.defaultQaAssigneeId ?? 0));
      setKrokiBaseUrl(String(val.krokiBaseUrl ?? ''));
      setDefaultGitlabRepoUrl(String(val.defaultGitlabRepoUrl ?? ''));
      setTextFormatting(String(val.textFormatting || 'auto'));
      setTimezone(String(val.timezone ?? ''));
      setAllowInsecureTls(Boolean(val.allowInsecureTls));
      setThemeMode(normalizeClientThemeMode(val.theme));
      setAutoRefreshMinutes(normalizeAutoRefreshMinutes(val.autoRefreshMinutes));
      setDesktopNotifications(Boolean(val.desktopNotifications));
      setMonToThu(String(val.dailyQuota?.monToThuHours ?? 8));
      setFriday(String(val.dailyQuota?.fridayHours ?? 8));
      setWeekend(String(val.dailyQuota?.weekendHours ?? 0));
    }, [
      val.baseUrl,
      val.defaultProjectId,
      val.defaultProjectKey,
      val.defaultQaAssigneeId,
      val.krokiBaseUrl,
      val.defaultGitlabRepoUrl,
      val.textFormatting,
      val.timezone,
      val.allowInsecureTls,
      val.theme,
      val.autoRefreshMinutes,
      val.desktopNotifications,
      val.dailyQuota?.monToThuHours,
      val.dailyQuota?.fridayHours,
      val.dailyQuota?.weekendHours,
    ]);

    const runConnectionCheck = React.useCallback(async () => {
      const seq = ++connSeqRef.current;
      setTesting(true);
      setConnStatus(t('testingConn'));
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const boot = await apiClient.getBootstrap();
        if (!mountedRef.current || seq !== connSeqRef.current) return;
        if (boot?.pluginVersion) setPluginVersion(String(boot.pluginVersion));
        if (boot?.credentialStorage) {
          setCredStorage(boot.credentialStorage);
          setHasStoredKey(Boolean(boot.credentialStorage.hasStoredRecord || boot.configSource === 'settings'));
        } else {
          setHasStoredKey(Boolean(val.apiKey || boot?.configSource === 'settings'));
        }
        if (boot?.onboarding) setOnboardingHint(boot.onboarding);
        if (Array.isArray(boot?.availableProjects) && boot.availableProjects.length > 0) {
          setAvailableProjects(boot.availableProjects);
        }
        if (boot.configured === false) {
          setConnStatus(boot.configMessage || '尚未配置 Redmine API 密钥。');
        } else {
          const userLabel = boot.currentUser?.name || boot.currentUser?.login || `ID ${boot.currentUser?.id || ''}`;
          const srcMap = {
            credentials: 'DSH 凭据存储 (~/.dsh/.credentials.yaml)',
            'credentials-ref': 'DSH 凭据引用',
            env: '环境变量',
            settings: '旧版插件配置',
          };
          const srcLabel = srcMap[boot.configSource] || '插件设置';
          const projPart = boot.projectConfigured === false
            ? '尚未选择默认项目'
            : `活跃版本 ${boot.openVersions?.length ?? 0} 个`;
          setConnStatus(
            `连接正常：当前用户 ${userLabel}，${projPart}，凭据来源：${srcLabel}（${boot.baseUrl || ''}）`
          );
        }
      } catch (err) {
        if (!mountedRef.current || seq !== connSeqRef.current) return;
        setConnStatus(`连接检测失败：${err?.message || String(err)}`);
      } finally {
        if (mountedRef.current && seq === connSeqRef.current) setTesting(false);
      }
    }, [t, val.apiKey]);

    React.useEffect(() => {
      void loadCredentialStatus();
      void runConnectionCheck();
    }, [loadCredentialStatus, runConnectionCheck]);

    const handleSave = async (event) => {
      if (event) event.preventDefault();
      if (!writable && !credStorage.writable) return;
      setSaving(true);
      setSaveMsg('');
      try {
        const pidNum = Math.max(0, parseInt(projectId, 10) || 0);
        const qaNum = Math.max(0, parseInt(qaId, 10) || 0);
        const mth = parseNonNegativeNumber(monToThu, 8);
        const fri = parseNonNegativeNumber(friday, 8);
        const wk = parseNonNegativeNumber(weekend, 0);
        const normBaseUrl = baseUrl.trim();
        const normProjectKey = projectKey.trim();
        const normKroki = krokiBaseUrl.trim();
        const normGitlabRepo = defaultGitlabRepoUrl.trim();
        const normTextFormatting = textFormatting === 'textile' || textFormatting === 'markdown' ? textFormatting : 'auto';
        const normTimezone = timezone.trim();
        const normTheme = normalizeClientThemeMode(themeMode);
        const normRefresh = normalizeAutoRefreshMinutes(autoRefreshMinutes);
        const normNotif = Boolean(desktopNotifications);

        const prevBaseUrl = String(val.baseUrl ?? '').trim();
        const prevPid = Math.max(0, parseInt(String(val.defaultProjectId ?? 0), 10) || 0);
        const prevProjectKey = String(val.defaultProjectKey ?? '').trim();
        const prevQa = Math.max(0, parseInt(String(val.defaultQaAssigneeId ?? 0), 10) || 0);
        const prevInsecure = Boolean(val.allowInsecureTls);
        const prevKroki = String(val.krokiBaseUrl ?? '').trim();
        const prevGitlabRepo = String(val.defaultGitlabRepoUrl ?? '').trim();
        const prevTextFormatting = String(val.textFormatting || 'auto');
        const prevTimezone = String(val.timezone ?? '').trim();
        const prevMth = parseNonNegativeNumber(val.dailyQuota?.monToThuHours ?? 8, 8);
        const prevFri = parseNonNegativeNumber(val.dailyQuota?.fridayHours ?? 8, 8);
        const prevWk = parseNonNegativeNumber(val.dailyQuota?.weekendHours ?? 0, 0);

        const hasNewApiKey = Boolean(apiKeyInput.trim());
        const nonUiChanged =
          normBaseUrl !== prevBaseUrl ||
          hasNewApiKey ||
          pidNum !== prevPid ||
          normProjectKey !== prevProjectKey ||
          qaNum !== prevQa ||
          Boolean(allowInsecureTls) !== prevInsecure ||
          normKroki !== prevKroki ||
          normGitlabRepo !== prevGitlabRepo ||
          normTextFormatting !== prevTextFormatting ||
          normTimezone !== prevTimezone ||
          mth !== prevMth ||
          fri !== prevFri ||
          wk !== prevWk;

        const pendingOps = [];
        if (writable && form) {
          pendingOps.push(
            { op: 'set', path: ['theme'], value: normTheme },
            { op: 'set', path: ['autoRefreshMinutes'], value: normRefresh },
            { op: 'set', path: ['desktopNotifications'], value: normNotif }
          );
        }

        let savedToHostCreds = false;
        let savedKeyToFallbackConfig = false;
        let nextQuotaObj = null;
        if (nonUiChanged) {
          if (hasNewApiKey) {
            const trimmedKey = apiKeyInput.trim();
            const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
            try {
              const credRes = await apiClient.saveCredentials(trimmedKey);
              savedToHostCreds = true;
              if (credRes?.credentialStorage) {
                setCredStorage(credRes.credentialStorage);
              }
              setApiKeyInput('');
              setHasStoredKey(true);
              if (writable && form) {
                pendingOps.push({ op: 'unset', path: ['apiKey'] });
              }
            } catch (credErr) {
              if (credErr?.status === 503 && credErr?.payload?.code === 'CREDENTIALS_UNAVAILABLE' && writable && form) {
                savedKeyToFallbackConfig = true;
                pendingOps.push({ op: 'set', path: ['apiKey'], value: trimmedKey });
              } else {
                throw credErr;
              }
            }
          }
          if (writable && form) {
            const rawWeekStart = val.dailyQuota?.weekStartDay;
            const preservedWeekStart =
              typeof rawWeekStart !== 'boolean' &&
              rawWeekStart !== null &&
              rawWeekStart !== undefined &&
              String(rawWeekStart).trim() !== '' &&
              Number.isInteger(Number(rawWeekStart)) &&
              Number(rawWeekStart) >= 0 &&
              Number(rawWeekStart) <= 6
                ? Number(rawWeekStart)
                : 1;
            nextQuotaObj = {
              monToThuHours: mth,
              fridayHours: fri,
              weekendHours: wk,
              weekStartDay: preservedWeekStart,
              quotaOverrides: val.dailyQuota?.quotaOverrides || {},
            };
            pendingOps.push(
              { op: 'set', path: ['schemaVersion'], value: 2 },
              { op: 'set', path: ['baseUrl'], value: normBaseUrl },
              { op: 'set', path: ['defaultProjectId'], value: pidNum },
              { op: 'set', path: ['defaultProjectKey'], value: normProjectKey },
              { op: 'set', path: ['defaultQaAssigneeId'], value: qaNum },
              { op: 'set', path: ['allowInsecureTls'], value: Boolean(allowInsecureTls) },
              { op: 'set', path: ['krokiBaseUrl'], value: normKroki },
              { op: 'set', path: ['defaultGitlabRepoUrl'], value: normGitlabRepo },
              { op: 'set', path: ['textFormatting'], value: normTextFormatting },
              { op: 'set', path: ['timezone'], value: normTimezone },
              { op: 'set', path: ['dailyQuota'], value: nextQuotaObj }
            );
          }
        }

        if (writable && form && pendingOps.length > 0) {
          const applied = await configBridge.applyOps(pendingOps);
          const mismatch = hasPersistedSettingsMismatch(configBridge.getSnapshot?.()?.value, {
            nonUiChanged,
            theme: normTheme,
            autoRefreshMinutes: normRefresh,
            desktopNotifications: normNotif,
            baseUrl: normBaseUrl,
            defaultProjectId: pidNum,
            defaultProjectKey: normProjectKey,
            defaultQaAssigneeId: qaNum,
            allowInsecureTls: Boolean(allowInsecureTls),
            krokiBaseUrl: normKroki,
            defaultGitlabRepoUrl: normGitlabRepo,
            textFormatting: normTextFormatting,
            timezone: normTimezone,
            dailyQuota: nextQuotaObj,
          });
          if (applied === false || mismatch) {
            throw new Error('宿主配置校验拒绝了本次修改，请检查 URL/时区/字段格式后重试。');
          }
          if (savedKeyToFallbackConfig) {
            setApiKeyInput('');
            setHasStoredKey(true);
          }
        } else if (savedToHostCreds) {
          setApiKeyInput('');
          setHasStoredKey(true);
        }

        if (nonUiChanged) {
          setSaveMsg(t('saved'));
          configBridge.notifySaved();
          await loadCredentialStatus();
          await runConnectionCheck();
        } else {
          setSaveMsg(t('savedPrefs'));
        }
      } catch (err) {
        setSaveMsg(`${t('saveFailed')} ${err?.message || ''}`.trim());
      } finally {
        setSaving(false);
      }
    };

    const handleClearKey = async () => {
      if (!writable && !credStorage.writable) return;
      setSaving(true);
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        try {
          const credRes = await apiClient.clearCredentials();
          if (credRes?.credentialStorage) {
            setCredStorage(credRes.credentialStorage);
          }
        } catch (credErr) {
          if (!(credErr?.status === 503 && credErr?.payload?.code === 'CREDENTIALS_UNAVAILABLE')) {
            throw credErr;
          }
        }
        if (writable && form) {
          await configBridge.applyOps([{ op: 'unset', path: ['apiKey'], fallback: '' }]);
        }
        setApiKeyInput('');
        setHasStoredKey(false);
        setSaveMsg('已清空保存的 API 密钥（如环境变量存在则自动回退）。');
        configBridge.notifySaved();
        await loadCredentialStatus();
        await runConnectionCheck();
      } catch (err) {
        setSaveMsg(`${t('saveFailed')} ${err?.message || ''}`.trim());
      } finally {
        setSaving(false);
      }
    };

    const handleLoadProjects = async () => {
      setLoadingProjects(true);
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await apiClient.listProjects({ refresh: true });
        if (mountedRef.current) {
          setAvailableProjects(Array.isArray(res?.projects) ? res.projects : []);
        }
      } catch (err) {
        if (mountedRef.current) setSaveMsg(`拉取项目列表失败：${err?.message || String(err)}`);
      } finally {
        if (mountedRef.current) setLoadingProjects(false);
      }
    };

    const handleToggleDesktopNotif = async (checked) => {
      if (checked && typeof Notification !== 'undefined' && Notification.permission === 'default') {
        try {
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') {
            setDesktopNotifications(false);
            setSaveMsg('系统通知权限未授予，已保持仅应用内角标提醒。');
            return;
          }
        } catch {
          setDesktopNotifications(false);
          return;
        }
      }
      setDesktopNotifications(Boolean(checked));
    };

    const openWorkbench = () => {
      if (typeof onClose === 'function') onClose();
      if (typeof ctx?.layout?.selectPanel === 'function') {
        ctx.layout.selectPanel('dsh-redmine');
      }
    };

    const hostTheme = React.useSyncExternalStore(subscribeHostTheme, detectHostTheme);
    const effectiveSettingsTheme = themeMode === 'auto' ? hostTheme : themeMode;
    const isSettingsThemeOverride = themeMode !== 'auto';

    return h(
      'div',
      {
        className: 'rm-settings-wrap',
        'data-theme': effectiveSettingsTheme,
        'data-theme-override': isSettingsThemeOverride ? 'true' : undefined,
        'data-dsh-redmine-settings': '1',
      },
      h(SafeStyleSheet),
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
          h('button', { type: 'button', className: 'rm-btn rm-btn-primary', onClick: openWorkbench }, t('openWorkbench'))
        ),
        connStatus && h('div', { className: 'rm-settings-status', role: 'status' }, connStatus),
        onboardingHint?.showProfileUpgradeBanner &&
          h(
            'div',
            { className: 'rm-settings-status', role: 'status' },
            '升级与扩展提示：当前正使用内置标准 Redmine 模式。如需启用团队自定义字段、分支检查或公共工时预设，可运行 ',
            h('code', { className: 'rm-code' }, onboardingHint.probeHintCommand || 'node scripts/probe-redmine-instance.mjs --emit-profile'),
            ' 并在下方 Profile 卡片导入。'
          ),
        loadingConfig && h('div', { className: 'rm-settings-status', role: 'status' }, '正在同步宿主配置...'),
        !writable && !loadingConfig && h('div', { className: 'rm-settings-status', role: 'status' }, t('formUnavailable'))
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
            placeholder: 'https://redmine.example.com/',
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
              disabled: (!writable && !credStorage.writable) || saving,
              autoComplete: 'off',
              placeholder: hasStoredKey ? '已保存密钥（留空保持不变，输入新值可覆盖）' : '输入个人 Redmine API Access Key',
              onChange: (e) => setApiKeyInput(e.target.value),
            }),
            hasStoredKey &&
              h(
                'button',
                { type: 'button', className: 'rm-btn', disabled: (!writable && !credStorage.writable) || saving, onClick: handleClearKey },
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
              min: 0,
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
          h(
            'div',
            { className: 'rm-settings-row' },
            h(
              'button',
              { type: 'button', className: 'rm-btn', disabled: loadingProjects || saving, onClick: handleLoadProjects },
              loadingProjects ? '拉取项目列表中...' : '从 Redmine 拉取可选项目'
            ),
            availableProjects.length > 0 &&
              h('span', { className: 'rm-settings-help' }, `已发现 ${availableProjects.length} 个可见项目，点击即可填入项目 ID 与标识：`)
          ),
          availableProjects.length > 0 &&
            h(
              'div',
              { className: 'rm-settings-row' },
              availableProjects.slice(0, 12).map((proj) =>
                h(
                  'button',
                  {
                    key: proj.id,
                    type: 'button',
                    className: `rm-btn${String(proj.id) === String(projectId) ? ' rm-btn-active' : ''}`,
                    disabled: !writable || saving,
                    onClick: () => {
                      setProjectId(String(proj.id));
                      setProjectKey(String(proj.identifier || ''));
                    },
                  },
                  `${proj.name} (#${proj.id})`
                )
              )
            )
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('span', { className: 'rm-settings-label' }, t('fieldTextFormatting')),
          h(
            'div',
            { className: 'rm-settings-row', role: 'group', 'aria-label': t('fieldTextFormatting') },
            [
              ['auto', '自动识别（写纯文本）'],
              ['textile', 'Textile'],
              ['markdown', 'Markdown (CommonMark)'],
            ].map(([fmtKey, label]) =>
              h(
                'button',
                {
                  key: fmtKey,
                  type: 'button',
                  className: `rm-btn${textFormatting === fmtKey ? ' rm-btn-active' : ''}`,
                  'aria-pressed': String(textFormatting === fmtKey),
                  disabled: !writable || saving,
                  onClick: () => setTextFormatting(fmtKey),
                },
                label
              )
            )
          ),
          h('span', { className: 'rm-settings-help' }, t('helpTextFormatting'))
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-tz' }, t('fieldTimezone')),
          h(
            'div',
            { className: 'rm-settings-row' },
            h('input', {
              id: 'rm-cfg-tz',
              type: 'text',
              className: 'rm-input',
              style: { flex: '1 1 200px' },
              value: timezone,
              disabled: !writable || saving,
              placeholder: '留空使用系统时区（如 Asia/Shanghai / UTC）',
              onChange: (e) => setTimezone(e.target.value),
            }),
            ['', 'Asia/Shanghai', 'UTC', 'America/Los_Angeles'].map((tzOpt) =>
              h(
                'button',
                {
                  key: tzOpt || 'sys',
                  type: 'button',
                  className: `rm-btn${timezone === tzOpt ? ' rm-btn-active' : ''}`,
                  disabled: !writable || saving,
                  onClick: () => setTimezone(tzOpt),
                },
                tzOpt || '系统默认'
              )
            )
          ),
          h('span', { className: 'rm-settings-help' }, t('helpTimezone'))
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
          h('label', { className: 'rm-settings-label', htmlFor: 'rm-cfg-gitlab-repo' }, t('fieldGitlabRepo')),
          h('input', {
            id: 'rm-cfg-gitlab-repo',
            type: 'text',
            className: 'rm-input',
            value: defaultGitlabRepoUrl,
            disabled: !writable || saving,
            placeholder: 'https://gitlab.example.com/group/project',
            onChange: (e) => setDefaultGitlabRepoUrl(e.target.value),
          }),
          h('span', { className: 'rm-settings-help' }, t('helpGitlabRepo'))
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
          h('span', { className: 'rm-settings-label' }, t('fieldAutoRefreshTitle')),
          h(
            'div',
            { className: 'rm-settings-row', role: 'group', 'aria-label': t('fieldAutoRefreshTitle') },
            [
              [0, t('refreshOff')],
              [1, '1 分钟'],
              [5, '5 分钟'],
              [10, '10 分钟'],
              [15, '15 分钟'],
            ].map(([mins, label]) =>
              h(
                'button',
                {
                  key: mins,
                  type: 'button',
                  className: `rm-btn${autoRefreshMinutes === mins ? ' rm-btn-active' : ''}`,
                  'aria-pressed': String(autoRefreshMinutes === mins),
                  disabled: !writable || saving,
                  onClick: () => setAutoRefreshMinutes(mins),
                },
                label
              )
            )
          ),
          h('span', { className: 'rm-settings-help' }, t('helpAutoRefresh')),
          h(
            'label',
            { className: 'rm-settings-row', style: { cursor: 'pointer', marginTop: '4px' } },
            h('input', {
              type: 'checkbox',
              checked: desktopNotifications,
              disabled: !writable || saving || autoRefreshMinutes === 0,
              onChange: (e) => handleToggleDesktopNotif(e.target.checked),
            }),
            h('span', { className: 'rm-settings-help' }, t('fieldDesktopNotif'))
          )
        ),
        h(
          'div',
          { className: 'rm-settings-field' },
          h('span', { className: 'rm-settings-label' }, t('fieldQuotaTitle')),
          h(
            'div',
            { className: 'rm-settings-grid' },
            [
              ['rm-cfg-q-mth', t('fieldMonThu'), monToThu, setMonToThu],
              ['rm-cfg-q-fri', t('fieldFri'), friday, setFriday],
              ['rm-cfg-q-wk', t('fieldWeekend'), weekend, setWeekend],
            ].map(([inputId, labelText, fieldVal, setter]) =>
              h(
                'div',
                { key: inputId, className: 'rm-settings-field' },
                h('label', { className: 'rm-settings-help', htmlFor: inputId }, labelText),
                h('input', {
                  id: inputId,
                  type: 'number',
                  step: '0.5',
                  min: 0,
                  max: 24,
                  className: 'rm-input',
                  value: fieldVal,
                  disabled: !writable || saving,
                  onChange: (e) => setter(e.target.value),
                })
              )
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
            { type: 'submit', className: 'rm-btn rm-btn-primary', disabled: (!writable && !credStorage.writable) || saving },
            saving ? t('saving') : t('save')
          ),
          h(
            'button',
            { type: 'button', className: 'rm-btn', disabled: testing, onClick: runConnectionCheck },
            testing ? t('testingConn') : t('testConn')
          )
        ),
        saveMsg && h('div', { className: 'rm-settings-status', role: 'status' }, saveMsg)
      ),
      SettingsProfileCard
        ? h(SettingsProfileCard, { configBridge, writable, loadingConfig, t, initialFocus, focusNonce, onProfileChanged: runConnectionCheck })
        : null,
      SettingsContextCard ? h(SettingsContextCard, { configBridge, writable }) : null,
      SettingsUpdateCard ? h(SettingsUpdateCard, { pluginVersion, onVersionUpdated: setPluginVersion, t }) : null
    );
  }

  return SettingsPanel;
}
