/**
 * 2-Step Safe Closeout Action Pack panel for `RedmineIssueDrawer` (`src/client/drawer-closeout-panel.js` — v0.2.6).
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';

export function makeDrawerCloseoutPanel(React) {
  const h = React.createElement;

  function DrawerCloseoutPanel({ detail, sessionId, timeTrackingEnabled, onCompleted, onNotify }) {
    const [loading, setLoading] = React.useState(false);
    const [submitting, setSubmitting] = React.useState(false);
    const [draft, setDraft] = React.useState(null);
    const [operationId, setOperationId] = React.useState('');
    const [targetStatusId, setTargetStatusId] = React.useState(0);
    const [branchVal, setBranchVal] = React.useState('');
    const [commentMd, setCommentMd] = React.useState('');
    const [hours, setHours] = React.useState('0');
    const [spentOn, setSpentOn] = React.useState('');
    const [activityId, setActivityId] = React.useState(0);
    const [timeComments, setTimeComments] = React.useState('');
    const [activeLedger, setActiveLedger] = React.useState(null);
    const [warnings, setWarnings] = React.useState([]);
    const [errorInfo, setErrorInfo] = React.useState(null);
    const [confirmCompensate, setConfirmCompensate] = React.useState(false);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const loadDraft = React.useCallback(async () => {
      if (!detail?.id) return;
      setLoading(true);
      setErrorInfo(null);
      setWarnings([]);
      setConfirmCompensate(false);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.draftCloseout(detail.id, { sessionId: sessionId || null });
        if (!mountedRef.current) return;
        setDraft(res);
        const existingActive = Array.isArray(res.activeLedgerEntries) && res.activeLedgerEntries.length > 0
          ? res.activeLedgerEntries[0]
          : null;
        setActiveLedger(existingActive);
        setOperationId(existingActive?.operationId || res.operationId || '');
        setTargetStatusId(
          existingActive?.submitted?.issueUpdate?.targetStatusId || res.suggested?.targetStatusId || detail.status?.id || 0
        );
        setBranchVal(res.suggested?.branch || '');
        setCommentMd(existingActive?.submitted?.issueUpdate?.commentMd ?? res.suggested?.commentMd ?? '');
        const te = existingActive?.submitted?.timeEntry || res.suggested?.timeEntry;
        setHours(te && Number(te.hours) > 0 ? String(te.hours) : '0');
        setSpentOn(te?.spentOn || '');
        setActivityId(Number(te?.activityId || res.issue?.projectActivities?.[0]?.id || 0));
        setTimeComments(te?.comments || `结单工时 #${detail.id}`);
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorInfo({ code: err?.payload?.code || 'DRAFT_FAILED', message: err?.message || '生成结单提案失败' });
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    }, [detail?.id, detail?.status?.id, sessionId]);

    React.useEffect(() => {
      void loadDraft();
    }, [loadDraft]);

    const handleExecute = async () => {
      if (!detail?.id || submitting) return;
      setSubmitting(true);
      setErrorInfo(null);
      setWarnings([]);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const parsedHours = Number(hours || 0);
        const includeHours = timeTrackingEnabled && Number.isFinite(parsedHours) && parsedHours > 0;
        const res = await api.executeCloseout(detail.id, {
          operationId,
          confirmed: true,
          sessionId: sessionId || undefined,
          expectedUpdatedOnUtc: activeLedger ? '' : detail.updatedOnUtc || '',
          timeEntry: includeHours
            ? {
                hours: parsedHours,
                spentOn: spentOn || undefined,
                activityId: Number(activityId),
                comments: timeComments,
              }
            : null,
          issueUpdate: {
            statusId: targetStatusId || undefined,
            branch: branchVal.trim() || undefined,
            commentMd,
            appendAiNote: false,
          },
        });
        if (!mountedRef.current) return;
        setActiveLedger(res.ledger || null);
        if (Array.isArray(res.warnings) && res.warnings.length > 0) {
          setWarnings(res.warnings);
        }
        if (res.status === 'completed') {
          onNotify?.(
            res.ledger?.step1?.timeEntryId
              ? `结单完成（工时 #${res.ledger.step1.timeEntryId} + 单据已更新）`
              : '结单完成（单次原子更新已生效）'
          );
          onCompleted?.(res.issue);
        } else if (res.error) {
          setErrorInfo(res.error);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorInfo({
          code: err?.payload?.code || 'EXECUTE_FAILED',
          message: err?.message || '执行结单失败',
          missingFields: err?.payload?.missingFields || [],
        });
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const handleAbandon = async (doDelete) => {
      if (!activeLedger?.operationId || submitting) return;
      setSubmitting(true);
      setErrorInfo(null);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.abandonCloseout(activeLedger.operationId, {
          compensateDeleteTimeEntry: Boolean(doDelete),
          confirmCompensationDelete: Boolean(doDelete && confirmCompensate),
        });
        if (!mountedRef.current) return;
        setActiveLedger(res.ledger || null);
        onNotify?.(res.message || '已更新结单账本状态');
        if (res.error) setErrorInfo(res.error);
        if (res.status === 'abandoned' || res.status === 'abandoned_compensated') {
          setConfirmCompensate(false);
          void loadDraft();
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setErrorInfo({ code: err?.payload?.code || 'ABANDON_FAILED', message: err?.message || '放弃结单失败' });
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const allowedStatuses = draft?.issue?.allowedStatuses || detail?.allowedStatuses || [];
    const activities = draft?.issue?.projectActivities || detail?.projectActivities || [];
    const orphanTeId = Number(activeLedger?.step1?.timeEntryId || 0);
    const hasPendingResume = Boolean(
      activeLedger && activeLedger.status !== 'completed' && !String(activeLedger.status || '').startsWith('abandoned')
    );

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      loading && h('div', { className: 'rm-mr-hint' }, '正在生成结单提案并检查本地持久化账本...'),
      draft?.preflightDisclaimer &&
        h('div', { className: 'rm-mr-hint', role: 'note' }, draft.preflightDisclaimer),
      activeLedger &&
        h(
          'div',
          { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('div', { style: { fontWeight: 600 } }, `持久化结单账本 (${activeLedger.status})`),
          h('div', { className: 'rm-code' }, `operationId: ${activeLedger.operationId}`),
          orphanTeId > 0 &&
            h(
              'div',
              { className: 'rm-mr-hint' },
              `步骤 1 已登记工时 #${orphanTeId}（续跑将自动跳过步骤 1，避免重复记账）`
            )
        ),
      warnings.map((w, idx) =>
        h('div', { key: idx, className: 'rm-banner-bar', 'data-tone': 'review', role: 'status' }, w)
      ),
      errorInfo &&
        h(
          'div',
          { className: 'rm-banner-bar', 'data-tone': 'danger', role: 'alert' },
          errorInfo.message,
          Array.isArray(errorInfo.missingFields) &&
            errorInfo.missingFields.length > 0 &&
            `（缺少字段：${errorInfo.missingFields.map((f) => f.label || f.key).join('、')}）`
        ),
      h(
        'div',
        { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { fontWeight: 600 } }, '步骤 2：目标状态、分支与结单说明（单次原子 PUT）'),
        h(
          'div',
          { className: 'rm-group', style: { flexWrap: 'wrap' } },
          allowedStatuses.map((st) =>
            h(
              'button',
              {
                key: st.id,
                type: 'button',
                className: `rm-btn${Number(targetStatusId) === Number(st.id) ? ' rm-btn-active' : ''}`,
                disabled: submitting,
                onClick: () => setTargetStatusId(st.id),
              },
              st.displayLabelZh || st.name
            )
          )
        ),
        h('input', {
          type: 'text',
          className: 'rm-input',
          placeholder: '关联分支（可选，按 Profile branchFieldId 写入）',
          value: branchVal,
          disabled: submitting,
          onChange: (e) => setBranchVal(e.target.value),
        }),
        h('textarea', {
          className: 'rm-textarea',
          placeholder: '结单修改说明（Markdown，按实例 textFormatting 规则提交）',
          value: commentMd,
          disabled: submitting,
          onChange: (e) => setCommentMd(e.target.value),
        })
      ),
      timeTrackingEnabled &&
        !orphanTeId &&
        h(
          'div',
          { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: { fontWeight: 600 } }, '步骤 1（可选，关单前执行）：附带登记工时（0 表示跳过）'),
          h(
            'div',
            { className: 'rm-group', style: { flexWrap: 'wrap' } },
            h('input', {
              type: 'number',
              step: '0.5',
              min: '0',
              max: '24',
              className: 'rm-input',
              style: { width: '90px' },
              value: hours,
              disabled: submitting,
              onChange: (e) => setHours(e.target.value),
            }),
            h('input', {
              type: 'date',
              className: 'rm-input',
              value: spentOn,
              disabled: submitting,
              onChange: (e) => setSpentOn(e.target.value),
            })
          ),
          activities.length > 0 &&
            h(
              'div',
              { className: 'rm-group', style: { flexWrap: 'wrap' } },
              activities.slice(0, 6).map((act) =>
                h(
                  'button',
                  {
                    key: act.id,
                    type: 'button',
                    className: `rm-btn${Number(activityId) === Number(act.id) ? ' rm-btn-active' : ''}`,
                    disabled: submitting,
                    onClick: () => setActivityId(act.id),
                  },
                  act.name
                )
              )
            ),
          h('input', {
            type: 'text',
            className: 'rm-input',
            placeholder: '工时说明',
            value: timeComments,
            disabled: submitting,
            onChange: (e) => setTimeComments(e.target.value),
          })
        ),
      h(
        'div',
        { className: 'rm-group', style: { flexWrap: 'wrap' } },
        h(
          'button',
          {
            type: 'button',
            className: 'rm-btn rm-btn-primary',
            disabled: submitting || loading,
            onClick: handleExecute,
          },
          submitting ? '执行中...' : hasPendingResume ? '幂等续跑结单' : '预览确认并执行结单'
        ),
        hasPendingResume &&
          h(
            'button',
            { type: 'button', className: 'rm-btn', disabled: submitting, onClick: () => handleAbandon(false) },
            '放弃结单'
          )
      ),
      orphanTeId > 0 &&
        activeLedger?.step1?.status !== 'compensated' &&
        activeLedger?.status !== 'completed' &&
        h(
          'div',
          { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h(
            'label',
            { className: 'rm-group', style: { cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: confirmCompensate,
              disabled: submitting,
              onChange: (e) => setConfirmCompensate(e.target.checked),
            }),
            h('span', { className: 'rm-mr-hint' }, `二次确认：放弃并补偿删除步骤 1 已创建的工时 #${orphanTeId}`)
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'rm-btn',
              disabled: submitting || !confirmCompensate,
              onClick: () => handleAbandon(true),
            },
            `执行补偿删除工时 #${orphanTeId}`
          )
        )
    );
  }

  return DrawerCloseoutPanel;
}
