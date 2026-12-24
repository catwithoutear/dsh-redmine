/**
 * Plugin version, update check, hot-upgrade, and git switch card in DSH Settings.
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';

export function makeSettingsUpdateCard(React) {
  const h = React.createElement;

  function SettingsUpdateCard({ pluginVersion, onVersionUpdated, t }) {
    const [updateInfo, setUpdateInfo] = React.useState(null);
    const [checkingUpdate, setCheckingUpdate] = React.useState(false);
    const [applyingUpdate, setApplyingUpdate] = React.useState(false);
    const [updateMsg, setUpdateMsg] = React.useState('');

    const mountedRef = React.useRef(true);
    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const handleCheckUpdate = async () => {
      setCheckingUpdate(true);
      setUpdateMsg('');
      try {
        const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const info = await apiClient.checkPluginUpdate();
        setUpdateInfo(info);
        if (!info.updateAvailable) {
          setUpdateMsg(`当前已是最新版本 v${info.currentVersion}。`);
        } else {
          setUpdateMsg(`发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}）。`);
        }
      } catch (err) {
        setUpdateMsg(`检查更新失败：${err?.message || String(err)}`);
      } finally {
        setCheckingUpdate(false);
      }
    };

    const handleApplyUpdate = async () => {
      if (!updateInfo?.latestVersion) return;
      setApplyingUpdate(true);
      setUpdateMsg(t('updateApplying'));
      const targetVersion = updateInfo.latestVersion;
      const markUpgraded = (msg) => {
        if (!mountedRef.current) return;
        onVersionUpdated?.(targetVersion);
        setUpdateInfo((prev) =>
          prev
            ? {
                ...prev,
                currentVersion: targetVersion,
                updateAvailable: false,
                canSelfUpdate: false,
              }
            : null
        );
        setUpdateMsg(msg);
      };
      try {
        let shouldPollReload = false;
        try {
          const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
          const res = await apiClient.applyPluginUpdate({ expectedVersion: targetVersion });
          if (!mountedRef.current) return;
          if (res.restartRequired) {
            markUpgraded(`升级至 v${targetVersion} 已完成，需要重启 DSH 后生效。`);
            return;
          }
          if (!res.updated) {
            setUpdateMsg(res.error?.message || '升级未成功，已保留旧版本。');
            return;
          }
          markUpgraded(`已成功热升级至 v${targetVersion}，请刷新页面以加载最新界面。`);
          return;
        } catch (err) {
          if (!mountedRef.current) return;
          // Only poll HMR reload when the request aborted/dropped or route briefly returned 404
          if (!err?.status || err.status === 404) {
            shouldPollReload = true;
          } else {
            setUpdateMsg(`升级失败：${err?.message || String(err)}`);
            return;
          }
        }
        if (shouldPollReload) {
          const apiClient = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
          for (let attempt = 0; attempt < 12; attempt += 1) {
            await new Promise((r) => setTimeout(r, 1500));
            if (!mountedRef.current) return;
            try {
              const status = await apiClient.getCredentialsStatus();
              if (!mountedRef.current) return;
              if (status?.pluginVersion === targetVersion) {
                markUpgraded(`已成功热升级至 v${targetVersion}，请刷新页面以加载最新界面。`);
                return;
              }
            } catch {
              // keep polling during reload window
            }
          }
          if (mountedRef.current) {
            setUpdateMsg(`升级请求已发送，请刷新页面确认版本 v${targetVersion}。`);
          }
        }
      } finally {
        if (mountedRef.current) {
          setApplyingUpdate(false);
        }
      }
    };

    const handleCopySwitchSpec = async () => {
      if (!updateInfo?.switchSpec) return;
      try {
        await navigator.clipboard?.writeText(updateInfo.switchSpec);
        setUpdateMsg(t('updateCopied'));
      } catch {
        setUpdateMsg(`Git 安装地址：${updateInfo.switchSpec}`);
      }
    };

    return h(
      'div',
      { className: 'rm-settings-card' },
      h(
        'div',
        { className: 'rm-settings-row', style: { justifyContent: 'space-between' } },
        h(
          'div',
          null,
          h('h3', { style: { margin: 0, fontSize: '15px' } }, t('updateSectionTitle')),
          h(
            'span',
            { className: 'rm-settings-help' },
            pluginVersion ? `当前已安装版本：v${pluginVersion}` : '读取版本中...'
          )
        ),
        h(
          'div',
          { className: 'rm-settings-row' },
          h(
            'button',
            {
              type: 'button',
              className: 'rm-btn',
              disabled: checkingUpdate || applyingUpdate,
              onClick: handleCheckUpdate,
            },
            checkingUpdate ? t('updateChecking') : t('updateCheck')
          ),
          updateInfo?.canSelfUpdate &&
            h(
              'button',
              {
                type: 'button',
                className: 'rm-btn rm-btn-primary',
                disabled: applyingUpdate,
                onClick: handleApplyUpdate,
              },
              applyingUpdate ? t('updateApplying') : `${t('updateApply')} (v${updateInfo.latestVersion})`
            ),
          updateInfo?.updateAvailable &&
            !updateInfo?.canSelfUpdate &&
            updateInfo?.switchSpec &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', onClick: handleCopySwitchSpec },
              t('updateCopySwitch')
            )
        )
      ),
      updateMsg && h('div', { className: 'rm-settings-status', role: 'status' }, updateMsg),
      updateInfo?.release?.notes &&
        h(
          'pre',
          {
            className: 'rm-code',
            style: {
              margin: 0,
              padding: '10px 12px',
              borderRadius: '6px',
              background: 'var(--rm-bg-canvas)',
              border: '1px solid var(--rm-border-subtle)',
              whiteSpace: 'pre-wrap',
              maxHeight: '180px',
              overflowY: 'auto',
            },
          },
          updateInfo.release.notes
        )
    );
  }

  return SettingsUpdateCard;
}
