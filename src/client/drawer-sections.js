/**
 * Presentational section components for `RedmineIssueDrawer` (`src/client/drawer-sections.js`).
 */
import { formatTimerHms, isSafeClientHttpUrl } from './constants.js';

export function makeDrawerSections(React) {
  const h = React.createElement;

  function DrawerHeader({
    targetIssueId,
    detail,
    sessionId,
    submitting,
    pickerOpen,
    projection,
    boundIssueId,
    overrideIssueId,
    timerBusy,
    elapsedSec,
    onOpenPicker,
    onUnbindIssue,
    onCopyBranch,
    onToggleTimer,
    onClearOverride,
    children,
  }) {
    return h(
      'div',
      { className: 'rm-drawer-header' },
      h(
        'div',
        { className: 'rm-group', style: { justifyContent: 'space-between', width: '100%' } },
        h(
          'div',
          { className: 'rm-group', style: { minWidth: 0 } },
          targetIssueId ? h('span', { className: 'rm-code' }, `#${targetIssueId}`) : h('strong', null, 'Redmine 关联工单'),
          detail?.status &&
            h(
              'span',
              { className: 'rm-badge', 'data-tone': detail.status.columnKey || 'todo' },
              detail.status.displayLabelZh || detail.status.name
            )
        ),
        h(
          'div',
          { className: 'rm-group' },
          sessionId &&
            h(
              'button',
              {
                type: 'button',
                className: 'rm-btn',
                disabled: submitting,
                'aria-expanded': String(pickerOpen),
                onClick: onOpenPicker,
              },
              targetIssueId ? '切换单据' : '绑定单据'
            ),
          sessionId &&
            projection?.boundIssue?.id &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', disabled: submitting, onClick: onUnbindIssue },
              '解绑'
            )
        )
      ),
      detail?.subject && h('div', { style: { fontWeight: 600, lineHeight: 1.4 } }, detail.subject),
      detail &&
        h(
          'div',
          { className: 'rm-group', style: { flexWrap: 'wrap' } },
          detail.customFields?.branch &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', onClick: () => onCopyBranch(detail.customFields.branch) },
              `分支: ${detail.customFields.branch}`
            ),
          sessionId &&
            boundIssueId === detail.id &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', disabled: timerBusy, onClick: onToggleTimer },
              `${projection.timer?.running ? '暂停' : '计时'} ${formatTimerHms(elapsedSec)}`
            ),
          sessionId &&
            overrideIssueId &&
            boundIssueId &&
            overrideIssueId !== boundIssueId &&
            h(
              'button',
              { type: 'button', className: 'rm-btn', onClick: onClearOverride },
              `返回绑定 #${boundIssueId}`
            )
        ),
      children
    );
  }

  function DrawerIssuePicker({
    pickerQuery,
    onPickerQueryChange,
    pickerLoading,
    filteredPicker,
    targetIssueId,
    submitting = false,
    onSelectIssue,
  }) {
    const visiblePicker = filteredPicker.slice(0, 20);
    const directMatch = /^#?(\d+)$/.exec(String(pickerQuery || '').trim());
    const directId = directMatch ? Number(directMatch[1]) : 0;
    const showDirectOption =
      Number.isSafeInteger(directId) && directId > 0 && !visiblePicker.some((iss) => Number(iss.id) === directId);

    return h(
      'div',
      {
        className: 'rm-card',
        role: 'listbox',
        'aria-label': '选择要绑定的 Redmine 单据',
        style: { maxHeight: '220px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' },
      },
      h('input', {
        type: 'search',
        className: 'rm-input',
        placeholder: '输入单号或标题筛选...',
        value: pickerQuery,
        disabled: submitting,
        onChange: (e) => onPickerQueryChange(e.target.value),
      }),
      pickerLoading && h('div', { className: 'rm-mr-hint' }, '加载经办单据中...'),
      !pickerLoading &&
        showDirectOption &&
        h(
          'button',
          {
            key: `direct-${directId}`,
            type: 'button',
            role: 'option',
            'aria-selected': String(directId === targetIssueId),
            className: 'rm-listbox-option',
            disabled: submitting,
            onClick: () => onSelectIssue(directId),
          },
          `直接绑定单据 #${directId}`
        ),
      !pickerLoading &&
        visiblePicker.map((iss) =>
          h(
            'button',
            {
              key: iss.id,
              type: 'button',
              role: 'option',
              'aria-selected': String(iss.id === targetIssueId),
              className: 'rm-listbox-option',
              disabled: submitting,
              onClick: () => onSelectIssue(iss.id),
            },
            h(
              'span',
              { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              `#${iss.id} ${iss.subject}`
            )
          )
        ),
      !pickerLoading &&
        !showDirectOption &&
        visiblePicker.length === 0 &&
        h('div', { className: 'rm-mr-hint' }, '暂无匹配单据，可直接输入数字单号绑定')
    );
  }

  function DrawerLinkedMrsSection({
    linkedMrs,
    mrItems,
    showForgeHint,
    sessionId,
    onOpenForgeMr,
    onOpenForgeChanges,
    onTrackMr,
  }) {
    return h(
      'div',
      { className: 'rm-mr-section' },
      h(
        'div',
        { className: 'rm-mr-section-head' },
        h('span', null, `关联 GitLab MR (${mrItems.length})`),
        linkedMrs?.branch && h('span', { className: 'rm-code' }, linkedMrs.branch)
      ),
      showForgeHint && h('div', { className: 'rm-mr-hint' }, linkedMrs.forgeHint),
      mrItems.map((mr) =>
        h(
          'div',
          { key: mr.url, className: 'rm-mr-card' },
          h(
            'div',
            { className: 'rm-group', style: { flexWrap: 'wrap' } },
            mr.iid ? h('span', { className: 'rm-code' }, `!${mr.iid}`) : null,
            mr.state &&
              h(
                'span',
                { className: 'rm-badge', 'data-tone': mr.draft ? 'todo' : mr.state === 'merged' ? 'done' : 'doing' },
                mr.draft ? 'Draft' : mr.state
              ),
            mr.checksRollup &&
              mr.checksRollup !== 'none' &&
              h(
                'span',
                {
                  className: 'rm-badge',
                  'data-tone':
                    mr.checksRollup === 'success' ? 'done' : mr.checksRollup === 'failure' ? 'danger' : 'review',
                },
                mr.checksRollup === 'success'
                  ? 'Pipeline 通过'
                  : mr.checksRollup === 'failure'
                    ? 'Pipeline 失败'
                    : 'Pipeline 运行中'
              ),
            mr.unresolvedThreads > 0 &&
              h('span', { className: 'rm-badge', 'data-tone': 'danger' }, `${mr.unresolvedThreads} 条未决讨论`)
          ),
          h('div', { className: 'rm-mr-title' }, mr.title || mr.url),
          isSafeClientHttpUrl(mr.url) &&
            h(
              'div',
              { className: 'rm-mr-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'rm-btn rm-btn-primary',
                  onClick: () =>
                    onOpenForgeMr(mr.url, { preferNewPane: false, sessionId, canOpenInForge: mr.canOpenInForge }),
                },
                mr.canOpenInForge ? '打开 MR 评审' : '浏览器打开 MR'
              ),
              mr.canOpenInForge &&
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'rm-btn',
                    onClick: () =>
                      onOpenForgeMr(mr.url, { preferNewPane: true, sessionId, canOpenInForge: mr.canOpenInForge }),
                  },
                  '分屏查看'
                ),
              mr.canOpenInForge &&
                mr.trackedInSession &&
                sessionId &&
                onOpenForgeChanges &&
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'rm-btn',
                    onClick: () => onOpenForgeChanges(sessionId, mr.url),
                  },
                  '代码差异'
                ),
              sessionId &&
                !mr.trackedInSession &&
                linkedMrs?.forgeState === 'ready' &&
                h(
                  'button',
                  { type: 'button', className: 'rm-btn', onClick: () => onTrackMr(mr.url) },
                  '关联到会话'
                )
            )
        )
      )
    );
  }

  function DrawerOverviewTab({ detail, commentText, submitting, onCommentTextChange, onAddComment }) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h('div', {
        className: 'rm-prose',
        dangerouslySetInnerHTML: { __html: detail.renderedDescriptionHtml || '<p>暂无任务描述</p>' },
      }),
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        h('textarea', {
          className: 'rm-textarea',
          placeholder: '追加 Markdown 评论（按实例格式写入 Redmine）...',
          value: commentText,
          disabled: submitting,
          onChange: (e) => onCommentTextChange(e.target.value),
        }),
        h(
          'div',
          null,
          h(
            'button',
            {
              type: 'button',
              className: 'rm-btn rm-btn-primary',
              disabled: submitting || !commentText.trim(),
              onClick: onAddComment,
            },
            '发表评论'
          )
        )
      ),
      Array.isArray(detail.journals) &&
        detail.journals
          .filter((j) => j.renderedNotesHtml)
          .slice(-5)
          .reverse()
          .map((j) =>
            h(
              'div',
              { key: j.id, className: 'rm-card' },
              h('div', { className: 'rm-code' }, `${j.user?.name || ''} / ${j.createdOnUtc || ''}`),
              h('div', { className: 'rm-prose', dangerouslySetInnerHTML: { __html: j.renderedNotesHtml } })
            )
          )
    );
  }

  function DrawerActionsTab({
    detail,
    submitting,
    timeTrackingEnabled = true,
    tsHours,
    tsActivityId,
    tsComments,
    activities,
    onQuickTransition,
    onTsHoursChange,
    onTsActivityChange,
    onTsCommentsChange,
    onCommitQuickTime,
  }) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      h(
        'div',
        { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { fontWeight: 600 } }, '快捷状态流转'),
        h(
          'div',
          { className: 'rm-group', style: { flexWrap: 'wrap' } },
          (detail.allowedStatuses || [])
            .filter((st) => st.id !== detail.status?.id)
            .map((st) =>
              h(
                'button',
                {
                  key: st.id,
                  type: 'button',
                  className: 'rm-btn',
                  disabled: submitting,
                  onClick: () => onQuickTransition(st.id),
                },
                st.displayLabelZh || st.name
              )
            )
        )
      ),
      timeTrackingEnabled &&
        h(
          'div',
          { className: 'rm-card', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h('div', { style: { fontWeight: 600 } }, '快捷登记工时（创建后不可删改）'),
        h(
          'div',
          { className: 'rm-group', style: { flexWrap: 'wrap' } },
          h('input', {
            type: 'number',
            step: '0.5',
            min: '0.1',
            max: '24',
            className: 'rm-input',
            style: { width: '90px' },
            value: tsHours,
            disabled: submitting,
            onChange: (e) => onTsHoursChange(e.target.value),
          }),
          h('span', { className: 'rm-mr-hint' }, '小时')
        ),
        h(
          'div',
          { className: 'rm-group', style: { flexWrap: 'wrap' } },
          activities.slice(0, 6).map((act) =>
            h(
              'button',
              {
                key: act.id,
                type: 'button',
                className: `rm-btn${Number(tsActivityId) === Number(act.id) ? ' rm-btn-active' : ''}`,
                disabled: submitting,
                onClick: () => onTsActivityChange(act.id),
              },
              act.name
            )
          )
        ),
        h('input', {
          type: 'text',
          className: 'rm-input',
          placeholder: '工时说明（可选）',
          value: tsComments,
          disabled: submitting,
          onChange: (e) => onTsCommentsChange(e.target.value),
        }),
        h(
          'div',
          null,
          h(
            'button',
            {
              type: 'button',
              className: 'rm-btn rm-btn-primary',
              disabled: submitting,
              onClick: onCommitQuickTime,
            },
            '提交工时'
          )
        )
      )
    );
  }

  return {
    DrawerHeader,
    DrawerIssuePicker,
    DrawerLinkedMrsSection,
    DrawerOverviewTab,
    DrawerActionsTab,
  };
}
