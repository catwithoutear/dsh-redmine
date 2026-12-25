/**
 * DSH Settings card for safe, non-blocking Redmine bound-issue context injection (`v0.2.5`).
 */
const BUDGET_PRESETS = [
  [512, '512 B'],
  [1024, '1024 B'],
  [1536, '1536 B'],
  [2048, '2048 B（默认）'],
];

function clampBudget(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 2048;
  return Math.min(2048, Math.max(512, Math.floor(n)));
}

export function makeSettingsContextCard(React) {
  const h = React.createElement;

  function SettingsContextCard({ configBridge, writable }) {
    const snap = React.useSyncExternalStore(configBridge.subscribe, configBridge.getSnapshot);
    const val = snap?.value && typeof snap.value === 'object' ? snap.value : {};
    const enabled = val.contextInjectionEnabled === undefined ? true : Boolean(val.contextInjectionEnabled);
    const maxBytes = clampBudget(val.contextInjectionMaxBytes);

    const [saving, setSaving] = React.useState(false);
    const [statusMsg, setStatusMsg] = React.useState('');

    const handleToggle = async (nextEnabled) => {
      const form = configBridge.getForm();
      if (!form || !writable) return;
      setSaving(true);
      setStatusMsg('');
      try {
        const applied = await configBridge.applyOps([
          { op: 'set', path: ['contextInjectionEnabled'], value: Boolean(nextEnabled) },
        ]);
        const saved = configBridge.getSnapshot?.()?.value?.contextInjectionEnabled;
        if (applied === false || saved === undefined || Boolean(saved) !== Boolean(nextEnabled)) {
          setStatusMsg('上下文注入开关未生效：宿主配置处于只读或拒绝了本次写入。');
          return;
        }
        configBridge.notifySaved();
        setStatusMsg(nextEnabled ? '已开启绑定工单自动上下文注入（实时生效）。' : '已关闭绑定工单自动上下文注入。');
      } catch (err) {
        setStatusMsg(err?.message || '更新上下文注入开关失败');
      } finally {
        setSaving(false);
      }
    };

    const handleSelectBudget = async (nextBytes) => {
      const form = configBridge.getForm();
      if (!form || !writable) return;
      setSaving(true);
      setStatusMsg('');
      try {
        const clamped = clampBudget(nextBytes);
        const applied = await configBridge.applyOps([
          { op: 'set', path: ['contextInjectionMaxBytes'], value: clamped },
        ]);
        const saved = configBridge.getSnapshot?.()?.value?.contextInjectionMaxBytes;
        if (applied === false || saved === undefined || Number(saved) !== clamped) {
          setStatusMsg('注入字节上限未生效：宿主配置处于只读或拒绝了本次写入。');
          return;
        }
        configBridge.notifySaved();
        setStatusMsg(`上下文注入体积上限已更新为 ${clamped} 字节（UTF-8）。`);
      } catch (err) {
        setStatusMsg(err?.message || '更新注入字节上限失败');
      } finally {
        setSaving(false);
      }
    };

    return h(
      'div',
      { className: 'rm-settings-card' },
      h('h3', { className: 'rm-settings-title', style: { fontSize: '15px' } }, '对话上下文安全注入（Agent）'),
      h(
        'p',
        { className: 'rm-settings-subtitle' },
        '仅从本地会话投影快照同步读取当前绑定工单的精简摘要（不阻塞发起 Redmine 请求、不含完整评论与易变本地笔记），采用 KV-Cache 友好的 append-only 方式仅在工单变化时追加。'
      ),
      h(
        'label',
        { className: 'rm-settings-row', style: { cursor: 'pointer' } },
        h('input', {
          type: 'checkbox',
          checked: enabled,
          disabled: !writable || saving,
          onChange: (e) => handleToggle(e.target.checked),
        }),
        h('span', { className: 'rm-settings-label' }, '启用绑定工单精简上下文自动注入')
      ),
      h(
        'div',
        { className: 'rm-settings-field' },
        h('span', { className: 'rm-settings-label' }, '注入体积上限（UTF-8 字节，硬上限 2048 B）'),
        h(
          'div',
          { className: 'rm-settings-row', role: 'group', 'aria-label': '上下文注入体积上限' },
          BUDGET_PRESETS.map(([bytes, label]) =>
            h(
              'button',
              {
                key: bytes,
                type: 'button',
                className: `rm-btn${maxBytes === bytes ? ' rm-btn-active' : ''}`,
                'aria-pressed': String(maxBytes === bytes),
                disabled: !writable || saving || !enabled,
                onClick: () => handleSelectBudget(bytes),
              },
              label
            )
          )
        ),
        h(
          'span',
          { className: 'rm-settings-help' },
          '安全边界说明：所有外部 Redmine 文本均封装在 <redmine_untrusted_data> 定界符内并按 UTF-8 码点截断；Redmine 写工具具备明确确认与服务端护栏硬防线，而对同会话内其他 DSH 工具（如终端/文件写入），定界符仅作为防提示词注入的软护栏。'
        )
      ),
      statusMsg && h('div', { className: 'rm-settings-status', role: 'status' }, statusMsg)
    );
  }

  return SettingsContextCard;
}
