/**
 * 2-Step Safe Closeout Action Pack panel for `RedmineIssueDrawer` (`src/client/drawer-closeout-panel.js` — v0.2.6).
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';

const LEDGER_STATUS_LABELS = Object.freeze({
  in_progress: '执行中',
  step1_uncertain: '工时提交状态待确认（请续跑核对）',
  step1_failed: '工时登记未成功（可修改后重试）',
  step1_done_step2_pending: '工时已登记，待更新单据状态',
  step1_done_step2_uncertain: '单据更新状态待确认（请续跑核对）',
  step1_done_step2_failed: '工时已登记，单据更新未成功（可修正后续跑）',
  step2_uncertain: '单据更新状态待确认（请续跑核对）',
  step2_failed: '单据更新未成功（可修正后重试）',
  completed: '结单已完成',
  abandoned: '已放弃',
  abandoned_pending_compensation: '已放弃（步骤 1 工时仍保留，待处理）',
  abandoned_compensated: '已放弃并已删除步骤 1 工时',
});

function formatLedgerStatusLabel(status) {
  return LEDGER_STATUS_LABELS[String(status || '')] || '结单记录';
}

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
    const [missingFieldValues, setMissingFieldValues] = React.useState({});
    const [activeLedger, setActiveLedger] = React.useState(null);
    const [warnings, setWarnings] = React.useState([]);
    const [errorInfo, setErrorInfo] = React.useState(null);
    const [confirmCompensate, setConfirmCompensate] = React.useState(false);

    const mountedRef = React.useRef(true);
    const activeIssueIdRef = React.useRef(detail?.id || 0);
    const draftSeqRef = React.useRef(0);
    activeIssueIdRef.current = detail?.id || 0;

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    const loadDraft = React.useCallback(
      async ({ forceFresh = false } = {}) => {
        const reqIssueId = Number(detail?.id || 0);
        if (!reqIssueId) return;
        const seq = ++draftSeqRef.current;
        setLoading(true);
        setErrorInfo(null);
        setWarnings([]);
        setMissingFieldValues({});
        setConfirmCompensate(false);
        try {
          const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
          const res = await api.draftCloseout(reqIssueId, { sessionId: sessionId || null });
          if (!mountedRef.current || activeIssueIdRef.current !== reqIssueId || draftSeqRef.current !== seq) return;
          setDraft(res);
          const existingActive =
            !forceFresh && Array.isArray(res.activeLedgerEntries) && res.activeLedgerEntries.length > 0
              ? res.activeLedgerEntries[0]
              : null;
          setActiveLedger(existingActive);
          setOperationId(existingActive?.operationId || res.operationId || '');
          setTargetStatusId(
            existingActive?.submitted?.issueUpdate?.targetStatusId ||
              res.suggested?.targetStatusId ||
              res.issue?.status?.id ||
              0
          );
          setBranchVal(res.suggested?.branch || '');
          setCommentMd(existingActive?.submitted?.issueUpdate?.commentMd ?? res.suggested?.commentMd ?? '');
          const te = existingActive?.submitted?.timeEntry || res.suggested?.timeEntry;
          setHours(te && Number(te.hours) > 0 ? String(te.hours) : '0');
          setSpentOn(te?.spentOn || '');
          setActivityId(Number(te?.activityId || res.issue?.projectActivities?.[0]?.id || 0));
          setTimeComments(te?.comments || `结单工时 #${reqIssueId}`);
        } catch (err) {
          if (!mountedRef.current || activeIssueIdRef.current !== reqIssueId || draftSeqRef.current !== seq) return;
          setErrorInfo({ code: err?.payload?.code || 'DRAFT_FAILED', message: err?.message || '生成结单提案失败' });
        } finally {
          if (mountedRef.current && activeIssueIdRef.current === reqIssueId && draftSeqRef.current === seq) {
            setLoading(false);
          }
        }
      },
      [detail?.id, sessionId]
    );

    React.useEffect(() => {
      void loadDraft();
    }, [loadDraft]);

    const handleExecute = async () => {
      const reqIssueId = Number(detail?.id || 0);
      if (
        !reqIssueId ||
        submitting ||
        activeLedger?.status === 'completed' ||
        activeLedger?.status === 'abandoned_pending_compensation'
      ) {
        return;
      }
      setSubmitting(true);
      setErrorInfo(null);
      setWarnings([]);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const parsedHours = Number(hours || 0);
        const step1Locked = Boolean(
          Number(activeLedger?.step1?.timeEntryId || 0) > 0 || activeLedger?.step1?.status === 'uncertain'
        );
        const includeHours = timeTrackingEnabled && !step1Locked && Number.isFinite(parsedHours) && parsedHours > 0;
        const customFields = {};
        for (const [k, v] of Object.entries(missingFieldValues || {})) {
          const trimmed = String(v ?? '').trim();
          if (trimmed) customFields[k] = trimmed;
        }
        const res = await api.executeCloseout(reqIssueId, {
          operationId,
          confirmed: true,
          sessionId: sessionId || undefined,
          expectedUpdatedOnUtc: activeLedger ? '' : detail.updatedOnUtc || '',
          timeEntry: step1Locked
            ? undefined
            : includeHours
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
            ...(Object.keys(customFields).length > 0 ? { customFields } : {}),
            commentMd,
            appendAiNote: false,
          },
        });
        if (!mountedRef.current || activeIssueIdRef.current !== reqIssueId) return;
        setActiveLedger(res.ledger || null);
        if (Array.isArray(res.warnings) && res.warnings.length > 0) {
          setWarnings(res.warnings);
        }
        if (res.status === 'completed') {
          setMissingFieldValues({});
          onNotify?.(
            res.ledger?.step1?.timeEntryId
              ? `结单完成（工时 #${res.ledger.step1.timeEntryId} + 单据已更新）`
              : '结单完成（单据状态与说明已更新）'
          );
          onCompleted?.(res.issue);
        } else if (res.error) {
          setErrorInfo(res.error);
        }
      } catch (err) {
        if (!mountedRef.current || activeIssueIdRef.current !== reqIssueId) return;
        setErrorInfo({
          code: err?.payload?.code || 'EXECUTE_FAILED',
          message: err?.message || '执行结单失败',
          missingFields: Array.isArray(err?.payload?.missingFields) ? err.payload.missingFields : [],
        });
      } finally {
        if (mountedRef.current && activeIssueIdRef.current === reqIssueId) setSubmitting(false);
      }
    };

    const handleAbandon = async (doDelete) => {
      const reqIssueId = Number(detail?.id || 0);
      if (!activeLedger?.operationId || submitting || !reqIssueId) return;
      setSubmitting(true);
      setErrorInfo(null);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.abandonCloseout(activeLedger.operationId, {
          issueId: reqIssueId,
          compensateDeleteTimeEntry: Boolean(doDelete),
          confirmCompensationDelete: Boolean(doDelete && confirmCompensate),
        });
        if (!mountedRef.current || activeIssueIdRef.current !== reqIssueId) return;
        setActiveLedger(res.ledger || null);
        onNotify?.(res.message || '已更新结单账本状态');
        if (res.error) setErrorInfo(res.error);
        if (res.status === 'abandoned' || res.status === 'abandoned_compensated') {
          setConfirmCompensate(false);
          void loadDraft();
        }
      } catch (err) {
        if (!mountedRef.current || activeIssueIdRef.current !== reqIssueId) return;
        setErrorInfo({ code: err?.payload?.code || 'ABANDON_FAILED', message: err?.message || '放弃结单失败' });
      } finally {
        if (mountedRef.current && activeIssueIdRef.current === reqIssueId) setSubmitting(false);
      }
    };

    const allowedStatuses = draft?.issue?.allowedStatuses || detail?.allowedStatuses || [];
    const activities = draft?.issue?.projectActivities || detail?.projectActivities || [];
    const orphanTeId = Number(activeLedger?.step1?.timeEntryId || 0);
    const step1Uncertain = activeLedger?.step1?.status === 'uncertain';
    const step1Locked = Boolean(orphanTeId > 0 || step1Uncertain);
    const isCompleted = activeLedger?.status === 'completed';
    const isAbandonedPendingComp = activeLedger?.status === 'abandoned_pending_compensation';
    const formLocked = Boolean(isCompleted || isAbandonedPendingComp);
    const hasPendingResume = Boolean(
      activeLedger && activeLedger.status !== 'completed' && !String(activeLedger.status || '').startsWith('abandoned')
    );
    const missingFields = Array.isArray(errorInfo?.missingFields) ? errorInfo.missingFields : [];
    const editableMissingFields = missingFields.filter(
      (f) => Number(f?.cfId) > 0 || /^cf_\d+$/i.test(String(f?.key || ''))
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
          h(
            'div',
            { style: { fontWeight: 600 } },
            `结单进度：${formatLedgerStatusLabel(activeLedger.status)}`
          ),
          h('div', { className: 'rm-code' }, `操作编号：${activeLedger.operationId}`),
          orphanTeId > 0 &&
            h(
              'div',
              { className: 'rm-mr-hint' },
              isAbandonedPendingComp
                ? `本次结单已放弃，但步骤 1 已登记工时 #${orphanTeId}。您可在下方确认删除该工时，或点击「新建结单提案」重新发起结单。`
                : `步骤 1 已登记工时 #${orphanTeId}（续跑将自动跳过步骤 1，避免重复记账）`
            ),
          isCompleted &&
            h(
              'div',
              { className: 'rm-mr-hint' },
              '本次结单已生效。如需继续流转状态或补充说明，请点击下方「新建结单提案」发起新操作。'
            ),
          step1Uncertain &&
            h(
              'div',
              { className: 'rm-mr-hint' },
              '步骤 1 工时状态待确认，续跑时将先向服务端核对是否已写入，期间不可修改工时参数。'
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
          missingFields.length > 0 &&
            `（缺少字段：${missingFields.map((f) => f.label || f.key).join('、')}）`
        ),
      editableMissingFields.length > 0 &&
        h(
          'div',
          { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: { fontWeight: 600 } }, '补填流转必填字段后即可重新提交'),
          editableMissingFields.map((field) => {
            const fieldKey = field.key || `cf_${field.cfId}`;
            const curVal = missingFieldValues[fieldKey] ?? '';
            const opts = Array.isArray(field.options) ? field.options : [];
            return h(
              'div',
              { key: fieldKey, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
              h('label', { className: 'rm-mr-hint' }, field.label || fieldKey),
              opts.length > 0
                ? h(
                    'div',
                    { className: 'rm-group', style: { flexWrap: 'wrap' } },
                    opts.map((opt) =>
                      h(
                        'button',
                        {
                          key: String(opt),
                          type: 'button',
                          className: `rm-btn${curVal === String(opt) ? ' rm-btn-active' : ''}`,
                          disabled: submitting,
                          onClick: () =>
                            setMissingFieldValues((prev) => ({ ...prev, [fieldKey]: String(opt) })),
                        },
                        String(opt)
                      )
                    )
                  )
                : h('input', {
                    type: 'text',
                    className: 'rm-input',
                    placeholder: `填写 ${field.label || fieldKey}`,
                    value: curVal,
                    disabled: submitting,
                    onChange: (e) =>
                      setMissingFieldValues((prev) => ({ ...prev, [fieldKey]: e.target.value })),
                  })
            );
          })
        ),
      h(
        'div',
        { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { fontWeight: 600 } }, '步骤 2：目标状态、分支与结单说明（单次更新）'),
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
                disabled: submitting || formLocked,
                onClick: () => setTargetStatusId(st.id),
              },
              st.displayLabelZh || st.name
            )
          )
        ),
        h('input', {
          type: 'text',
          className: 'rm-input',
          placeholder: '关联分支（可选，按已配置的分支字段写入）',
          value: branchVal,
          disabled: submitting || formLocked,
          onChange: (e) => setBranchVal(e.target.value),
        }),
        h('textarea', {
          className: 'rm-textarea',
          placeholder: '结单修改说明（支持 Markdown，按实例格式规则提交）',
          value: commentMd,
          disabled: submitting || formLocked,
          onChange: (e) => setCommentMd(e.target.value),
        })
      ),
      timeTrackingEnabled &&
        !step1Locked &&
        !formLocked &&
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
            disabled: submitting || loading || formLocked,
            onClick: handleExecute,
          },
          submitting ? '执行中...' : hasPendingResume ? '幂等续跑结单' : '预览确认并执行结单'
        ),
        formLocked &&
          h(
            'button',
            {
              type: 'button',
              className: 'rm-btn',
              disabled: submitting || loading,
              onClick: () => void loadDraft({ forceFresh: true }),
            },
            '新建结单提案'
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
