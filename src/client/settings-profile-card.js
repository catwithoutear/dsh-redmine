/**
 * Custom Profile v2 management card inside DSH Redmine Settings.
 * Supports read-only `DSH_REDMINE_PROFILE_PATH` lock + manual reload, drift acknowledgement,
 * local Profile JSON paste/file import/export, and reset to zero-config Standard Redmine.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';

const MAX_PROFILE_FILE_BYTES = 512 * 1024;

function deepMatchesSubset(saved, expected) {
  if (expected === null || expected === undefined || typeof expected !== 'object') {
    return Object.is(saved, expected);
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(saved) || saved.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i += 1) {
      if (!deepMatchesSubset(saved[i], expected[i])) return false;
    }
    return true;
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return false;
  for (const [key, val] of Object.entries(expected)) {
    if (val === undefined) continue;
    if (!deepMatchesSubset(saved[key], val)) return false;
  }
  return true;
}

export function makeSettingsProfileCard(React) {
  const h = React.createElement;

  function SettingsProfileCard({
    configBridge,
    writable,
    loadingConfig = false,
    t,
    initialFocus = '',
    focusNonce = 0,
    onProfileChanged,
  }) {
    const [status, setStatus] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [importText, setImportText] = React.useState('');
    const [showImport, setShowImport] = React.useState(() => initialFocus === 'profile');
    const [msg, setMsg] = React.useState('');

    const cardRef = React.useRef(null);
    const fileInputRef = React.useRef(null);
    const busyRef = React.useRef(false);
    const mountedRef = React.useRef(true);
    const reqSeqRef = React.useRef(0);
    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    React.useEffect(() => {
      if (initialFocus === 'profile') {
        setShowImport(true);
        if (cardRef.current && typeof cardRef.current.scrollIntoView === 'function') {
          cardRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
    }, [initialFocus, focusNonce]);

    const refreshProfileStatus = React.useCallback(async () => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const data = await apiClient.getProfileStatus();
        if (mountedRef.current && seq === reqSeqRef.current) setStatus(data);
        return data;
      } catch (err) {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setMsg(`读取 Profile 状态失败：${err?.message || String(err)}`);
        }
        return null;
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) setLoading(false);
      }
    }, []);

    React.useEffect(() => {
      void refreshProfileStatus();
    }, [refreshProfileStatus]);

    const handleReloadEnv = async () => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setMsg('');
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await apiClient.reloadEnvProfile();
        if (mountedRef.current) {
          setStatus(res);
          setMsg(res.failClosed ? res.blockMessage || '重新加载失败' : '已从环境变量路径重新加载 Profile。');
        }
        onProfileChanged?.();
      } catch (err) {
        if (mountedRef.current) setMsg(`重新加载失败：${err?.message || String(err)}`);
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    };

    const handleAckDrift = async () => {
      const fp = status?.driftFingerprint;
      if (!fp || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setMsg('');
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await apiClient.acknowledgeProfileDrift(fp);
        if (mountedRef.current) {
          setStatus(res);
          setMsg('已确认本会话继续使用当前自定义 Profile。');
        }
        onProfileChanged?.();
      } catch (err) {
        if (mountedRef.current) setMsg(`确认漂移失败：${err?.message || String(err)}`);
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    };

    const persistProfileJson = async (rawText, { lockHeld = false } = {}) => {
      const form = configBridge?.getForm?.();
      if (!writable || !form) {
        setMsg('当前宿主未提供可写配置表单，请确认通过本机回环地址访问或改用环境变量 DSH_REDMINE_PROFILE_PATH 导入。');
        return;
      }
      if (!lockHeld && busyRef.current) return;
      let parsed;
      try {
        parsed = JSON.parse(String(rawText || '').trim());
      } catch (err) {
        setMsg(`Profile JSON 解析失败：${err?.message || String(err)}`);
        return;
      }
      // Accept both bare Profile v2 JSON (`--emit-profile`) and full probe report `{ suggestedProfile: ... }`
      const candidate =
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed.suggestedProfile &&
        typeof parsed.suggestedProfile === 'object'
          ? parsed.suggestedProfile
          : parsed;
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || Number(candidate.schemaVersion) !== 2) {
        setMsg('仅支持 schemaVersion 为 2 的 Profile JSON 对象（或探针输出中的 suggestedProfile），请先运行探针脚本生成。');
        return;
      }
      if (!lockHeld) {
        busyRef.current = true;
        setBusy(true);
      }
      setMsg('');
      try {
        const beforeSnap = configBridge.getSnapshot?.();
        const prevRev = beforeSnap?.revision;
        const applied = await configBridge.applyOps([
          { op: 'set', path: ['schemaVersion'], value: 2 },
          { op: 'set', path: ['profile'], value: candidate },
        ]);
        const savedSnap = configBridge.getSnapshot?.();
        const savedProfile = savedSnap?.value?.profile;
        const revAdvanced =
          typeof prevRev === 'number' && typeof savedSnap?.revision === 'number' && savedSnap.revision > prevRev;
        const contentMatched = Boolean(
          savedProfile && Number(savedProfile.schemaVersion) === 2 && deepMatchesSubset(savedProfile, candidate)
        );
        const persistedInStore =
          applied !== false &&
          Boolean(savedProfile && Number(savedProfile.schemaVersion) === 2) &&
          (typeof prevRev === 'number' && typeof savedSnap?.revision === 'number'
            ? revAdvanced || contentMatched
            : contentMatched);

        if (!persistedInStore) {
          if (mountedRef.current) {
            setMsg('导入未生效：宿主设置校验拒绝了该 Profile JSON，请检查字段类型后重试。');
          }
          return;
        }

        configBridge.notifySaved();
        const next = await refreshProfileStatus();
        if (mountedRef.current) {
          setShowImport(false);
          setImportText('');
          if (next?.failClosed || next?.writeBlocked) {
            setMsg(next.blockMessage || 'Profile 已保存，但校验或防漂移护栏阻断了写操作，请查看下方告警。');
          } else {
            setMsg(`已导入自定义 Profile「${candidate.name || '未命名'}」并即时生效。`);
          }
        }
        onProfileChanged?.();
      } catch (err) {
        if (mountedRef.current) setMsg(`导入 Profile 失败：${err?.message || String(err)}`);
      } finally {
        if (!lockHeld) {
          busyRef.current = false;
          if (mountedRef.current) setBusy(false);
        }
      }
    };

    const handleImportSubmit = async () => {
      await persistProfileJson(importText);
    };

    const handlePickFile = async (e) => {
      const file = e?.target?.files?.[0];
      if (e?.target) e.target.value = '';
      if (!file || busyRef.current) return;
      if (typeof file.size === 'number' && file.size > MAX_PROFILE_FILE_BYTES) {
        setMsg('Profile JSON 文件过大（上限 512 KB），请确认选择了正确的配置文件。');
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setMsg('');
      try {
        const text = await file.text();
        if (!mountedRef.current) return;
        setImportText(text);
        setShowImport(true);
        await persistProfileJson(text, { lockHeld: true });
      } catch (err) {
        if (mountedRef.current) setMsg(`读取 Profile 文件失败：${err?.message || String(err)}`);
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    };

    const handleExport = async () => {
      const payload = JSON.stringify(status?.profile || {}, null, 2);
      try {
        await navigator.clipboard?.writeText(payload);
        if (mountedRef.current) setMsg('已复制当前生效 Profile JSON 到剪贴板。');
      } catch {
        if (mountedRef.current) {
          setImportText(payload);
          setShowImport(true);
          setMsg('剪贴板不可用，已在下方文本框中展开当前 Profile JSON。');
        }
      }
    };

    const handleReset = async () => {
      const form = configBridge?.getForm?.();
      if (!writable || !form || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setMsg('');
      try {
        const applied = await configBridge.applyOps([
          { op: 'set', path: ['schemaVersion'], value: 2 },
          { op: 'unset', path: ['profile'], fallback: null },
        ]);
        const savedProfile = configBridge.getSnapshot?.()?.value?.profile;
        if (applied === false || (savedProfile !== null && savedProfile !== undefined)) {
          if (mountedRef.current) {
            setMsg('重置未生效：宿主设置拒绝了本次写入，请检查权限后重试。');
          }
          return;
        }
        configBridge.notifySaved();
        await refreshProfileStatus();
        if (mountedRef.current) {
          setMsg('已重置为内置零配置标准 Redmine 模式。');
        }
        onProfileChanged?.();
      } catch (err) {
        if (mountedRef.current) setMsg(`重置 Profile 失败：${err?.message || String(err)}`);
      } finally {
        busyRef.current = false;
        if (mountedRef.current) setBusy(false);
      }
    };

    const sourceMap = {
      env: '环境变量文件（只读锁定）',
      custom: '本地导入自定义 Profile',
      'builtin-default': '内置标准 Redmine（零配置）',
    };
    const locked = Boolean(status?.locked);
    const drifted = Array.isArray(status?.driftedFields) ? status.driftedFields : [];
    const unverified = Array.isArray(status?.unverifiedFields) ? status.unverifiedFields : [];

    return h(
      'div',
      { ref: cardRef, className: 'rm-settings-card', 'data-role': 'profile-settings-card' },
      h(
        'div',
        { className: 'rm-settings-row', style: { justifyContent: 'space-between' } },
        h(
          'div',
          null,
          h('h3', { style: { margin: 0, fontSize: '15px' } }, t('profileSectionTitle')),
          h(
            'span',
            { className: 'rm-settings-help' },
            status
              ? `来源：${sourceMap[status.source] || status.source} | 名称：${status.profile?.name || 'Standard Redmine'}${status.profile?.instanceBaseUrl ? ` | 绑定：${status.profile.instanceBaseUrl}` : ''}`
              : loading
                ? '读取 Profile 状态中...'
                : '尚未读取 Profile 状态'
          )
        ),
        h(
          'div',
          { className: 'rm-settings-row' },
          locked &&
            h(
              'button',
              { type: 'button', className: 'rm-btn rm-btn-primary', disabled: busy, onClick: handleReloadEnv },
              t('profileReload')
            ),
          !locked &&
            h(
              'button',
              {
                type: 'button',
                className: 'rm-btn',
                disabled: !writable || busy,
                onClick: () => setShowImport((v) => !v),
              },
              showImport ? '收起导入框' : t('profileImport')
            ),
          !locked &&
            h(
              'button',
              {
                type: 'button',
                className: 'rm-btn',
                disabled: !writable || busy,
                onClick: () => fileInputRef.current?.click(),
              },
              '选择 JSON 文件'
            ),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            accept: '.json,application/json',
            style: { display: 'none' },
            onChange: handlePickFile,
          }),
          h('button', { type: 'button', className: 'rm-btn', disabled: busy || !status, onClick: handleExport }, t('profileExport')),
          !locked &&
            status?.source === 'custom' &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', disabled: !writable || busy, onClick: handleReset },
              t('profileReset')
            )
        )
      ),
      !writable &&
        !loadingConfig &&
        !locked &&
        h(
          'div',
          { className: 'rm-settings-help', role: 'note' },
          '当前页面配置为只读状态（请确认通过本机回环地址访问 DSH，或改用环境变量 DSH_REDMINE_PROFILE_PATH 挂载 Profile 文件）。'
        ),
      locked &&
        status?.envPath &&
        h(
          'div',
          { className: 'rm-settings-help' },
          `当前由环境变量 DSH_REDMINE_PROFILE_PATH 锁定只读路径：${status.envPath}（如需本地导入请先移除该环境变量）。`
        ),
      status?.writeBlocked &&
        h(
          'div',
          { className: 'rm-settings-status', role: 'alert', 'data-tone': 'danger' },
          h('div', null, status.blockMessage || '当前 Profile 防漂移护栏已阻断写入操作。'),
          drifted.length > 0 &&
            h(
              'ul',
              { style: { margin: '6px 0 6px 18px', padding: 0 } },
              drifted.map((d) =>
                h('li', { key: d.id }, `cf_${d.id}：预期「${d.expectedName}」，实测「${d.observedName}」`)
              )
            ),
          !status.failClosed &&
            !status.instanceUrlMismatch &&
            status.driftFingerprint &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', style: { marginTop: '6px' }, disabled: busy, onClick: handleAckDrift },
              t('profileAckDrift')
            )
        ),
      !status?.writeBlocked &&
        unverified.length > 0 &&
        h(
          'div',
          { className: 'rm-settings-help' },
          `提示：当前有 ${unverified.length} 个 Profile 声明字段尚未从单据样本观测到名称（非管理员常见），暂不阻塞读写。`
        ),
      showImport &&
        !locked &&
        h(
          'div',
          { className: 'rm-settings-field' },
          h('textarea', {
            className: 'rm-input',
            rows: 7,
            style: { fontFamily: 'var(--rm-font-mono)', fontSize: '12px' },
            value: importText,
            placeholder: '粘贴由 node scripts/probe-redmine-instance.mjs --emit-profile 生成的 schemaVersion: 2 JSON...',
            onChange: (e) => setImportText(e.target.value),
          }),
          h(
            'div',
            { className: 'rm-settings-row' },
            h(
              'button',
              {
                type: 'button',
                className: 'rm-btn rm-btn-primary',
                disabled: !writable || busy || !importText.trim(),
                onClick: handleImportSubmit,
              },
              '校验并导入'
            )
          )
        ),
      msg && h('div', { className: 'rm-settings-status', role: 'status' }, msg)
    );
  }

  return SettingsProfileCard;
}
