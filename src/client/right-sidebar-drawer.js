/**
 * Right-sidebar Redmine issue drawer container (`RedmineIssueDrawer`).
 */
import { RedmineWorkbenchApiClient } from '../../web/core/api-client.js';
import {
  formatTimerHms,
  isSafeClientHttpUrl,
  normalizeClientThemeMode,
  resolveEffectiveTheme,
} from './constants.js';

export function makeRightSidebarDrawer(React, { StyleSheet, DrawerSections } = {}) {
  const h = React.createElement;
  const SafeStyleSheet = StyleSheet || (() => null);

  function RedmineIssueDrawer({
    ctx,
    sessionId,
    configBridge,
    activityMonitor,
    sessionIssueStore,
    onOpenForgeMr,
    onOpenForgeChanges,
    onOpenInWorkbench,
    onOpenSettings,
  }) {
    const {
      DrawerIssuePicker,
      DrawerLinkedMrsSection,
      DrawerOverviewTab,
      DrawerActionsTab,
    } = DrawerSections || {};

    const configSnap = React.useSyncExternalStore(
      configBridge ? configBridge.subscribe : () => () => {},
      configBridge ? configBridge.getSnapshot : () => null
    );
    const saveRevision = React.useSyncExternalStore(
      configBridge ? configBridge.subscribe : () => () => {},
      configBridge ? configBridge.getSaveRevision : () => 0
    );
    const storeEntry = React.useSyncExternalStore(
      sessionIssueStore.subscribe,
      () => sessionIssueStore.getEntry(sessionId)
    );
    const configuredTheme = normalizeClientThemeMode(configSnap?.value?.theme);
    const effectiveTheme = resolveEffectiveTheme(configuredTheme);
    const isThemeOverride = configuredTheme !== 'auto';

    const [detail, setDetail] = React.useState(null);
    const [linkedMrs, setLinkedMrs] = React.useState(null);
    const [loading, setLoading] = React.useState(false);
    const [errorMsg, setErrorMsg] = React.useState('');
    const [noticeMsg, setNoticeMsg] = React.useState('');
    const [drawerTab, setDrawerTab] = React.useState('overview');
    const [pickerOpen, setPickerOpen] = React.useState(false);
    const [pickerQuery, setPickerQuery] = React.useState('');
    const [pickerIssues, setPickerIssues] = React.useState([]);
    const [pickerLoading, setPickerLoading] = React.useState(false);
    const [commentText, setCommentText] = React.useState('');
    const [submitting, setSubmitting] = React.useState(false);
    const [tsHours, setTsHours] = React.useState('1.0');
    const [tsActivityId, setTsActivityId] = React.useState(0);
    const [tsComments, setTsComments] = React.useState('');
    const [activities, setActivities] = React.useState([]);
    const [timeTrackingEnabled, setTimeTrackingEnabled] = React.useState(true);
    const [activeDayYmd, setActiveDayYmd] = React.useState('');
    const [bootstrapMeta, setBootstrapMeta] = React.useState(null);
    const [timerTick, setTimerTick] = React.useState(0);
    const [timerBusy, setTimerBusy] = React.useState(false);
    const mountedRef = React.useRef(true);
    const bootSeqRef = React.useRef(0);
    const bootAbortRef = React.useRef(null);
    const loadSeqRef = React.useRef(0);
    const loadAbortRef = React.useRef(null);
    const activitiesProjectIdRef = React.useRef(null);
    const targetIssueRef = React.useRef(null);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (bootAbortRef.current) {
          try {
            bootAbortRef.current.abort();
          } catch {
            // ignore
          }
          bootAbortRef.current = null;
        }
        if (loadAbortRef.current) {
          try {
            loadAbortRef.current.abort();
          } catch {
            // ignore
          }
          loadAbortRef.current = null;
        }
      };
    }, []);

    const projection = storeEntry?.projection || null;
    const boundIssueId = projection?.boundIssue?.id || null;
    const overrideIssueId = storeEntry?.overrideIssueId || null;
    const targetIssueId = overrideIssueId || boundIssueId || null;
    targetIssueRef.current = targetIssueId;

    // Live 1s timer tick while session timer is running
    React.useEffect(() => {
      if (!projection?.timer?.running) return undefined;
      const id = setInterval(() => setTimerTick((n) => n + 1), 1000);
      return () => clearInterval(id);
    }, [projection?.timer?.running]);

    React.useEffect(() => {
      if (sessionId) {
        void sessionIssueStore.refresh(sessionId);
      }
    }, [sessionId, sessionIssueStore]);

    const refreshBootstrapMeta = React.useCallback(async (explicitProjectId = null) => {
      const seq = ++bootSeqRef.current;
      if (bootAbortRef.current) {
        try {
          bootAbortRef.current.abort();
        } catch {
          // ignore
        }
        bootAbortRef.current = null;
      }
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      bootAbortRef.current = controller;
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const bootRes = await api.getBootstrap({
          project: explicitProjectId || undefined,
          sessionId: !explicitProjectId && sessionId ? sessionId : undefined,
          signal: controller?.signal,
        });
        if (!mountedRef.current || seq !== bootSeqRef.current || !bootRes) return;
        setBootstrapMeta(bootRes);
        if (bootRes.capabilities && typeof bootRes.capabilities.timeTracking === 'boolean') {
          setTimeTrackingEnabled(bootRes.capabilities.timeTracking);
        }
        if (bootRes.activeDaySummary?.spentOn) {
          setActiveDayYmd(bootRes.activeDaySummary.spentOn);
        }
        if (Array.isArray(bootRes.activities)) {
          activitiesProjectIdRef.current = Number(bootRes.project?.id || explicitProjectId || 0) || null;
          setActivities(bootRes.activities);
          setTsActivityId((prev) =>
            bootRes.activities.some((a) => Number(a.id) === Number(prev))
              ? prev
              : bootRes.activities[0]?.id || 0
          );
        }
      } catch {
        // ignore transient or aborted bootstrap refresh errors
      } finally {
        if (bootAbortRef.current === controller) {
          bootAbortRef.current = null;
        }
      }
    }, [sessionId]);

    // Refresh bootstrap metadata and invalidate picker cache whenever session or plugin config changes
    React.useEffect(() => {
      setPickerIssues([]);
      void refreshBootstrapMeta(detail?.projectId || null);
    }, [saveRevision, sessionId, refreshBootstrapMeta]);

    const loadIssueAndMrs = React.useCallback(
      async (issueId) => {
        if (loadAbortRef.current) {
          try {
            loadAbortRef.current.abort();
          } catch {
            // ignore
          }
          loadAbortRef.current = null;
        }
        if (!issueId) {
          setDetail(null);
          setLinkedMrs(null);
          setErrorMsg('');
          setLoading(false);
          return;
        }
        const seq = ++loadSeqRef.current;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        loadAbortRef.current = controller;
        setLoading(true);
        setErrorMsg('');
        setLinkedMrs((prev) => (prev && Number(prev.issueId) === Number(issueId) ? prev : null));
        try {
          const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
          const detailRes = await api.getIssueDetail(issueId, {
            sessionId: sessionId || undefined,
            signal: controller?.signal,
          });
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          const loadedIssue = detailRes?.issue || null;
          setDetail(loadedIssue);
          const issueProjectId = Number(loadedIssue?.projectId || 0) || null;
          // Cancel any stale mount/previous-project bootstrap fetch before applying issue-scoped capabilities
          bootSeqRef.current += 1;
          if (bootAbortRef.current) {
            try {
              bootAbortRef.current.abort();
            } catch {
              // ignore
            }
            bootAbortRef.current = null;
          }
          if (loadedIssue?.projectCapabilities && typeof loadedIssue.projectCapabilities.timeTracking === 'boolean') {
            setTimeTrackingEnabled(loadedIssue.projectCapabilities.timeTracking);
          }
          if (Array.isArray(loadedIssue?.projectActivities)) {
            activitiesProjectIdRef.current = issueProjectId;
            setActivities(loadedIssue.projectActivities);
            setTsActivityId((prev) =>
              loadedIssue.projectActivities.some((a) => Number(a.id) === Number(prev))
                ? prev
                : loadedIssue.projectActivities[0]?.id || 0
            );
          } else if (issueProjectId && activitiesProjectIdRef.current !== issueProjectId) {
            void refreshBootstrapMeta(issueProjectId);
          }
          const mrsRes = await api
            .getIssueLinkedMrs(issueId, {
              sessionId: sessionId || undefined,
              signal: controller?.signal,
            })
            .catch(() => null);
          if (!mountedRef.current || seq !== loadSeqRef.current) return;
          setLinkedMrs(mrsRes || null);
        } catch (err) {
          if (!mountedRef.current || seq !== loadSeqRef.current || err?.name === 'AbortError') return;
          setErrorMsg(err?.message || '加载工单详情失败');
        } finally {
          if (loadAbortRef.current === controller) {
            loadAbortRef.current = null;
          }
          if (mountedRef.current && seq === loadSeqRef.current) {
            setLoading(false);
          }
        }
      },
      [sessionId, refreshBootstrapMeta]
    );

    React.useEffect(() => {
      void loadIssueAndMrs(targetIssueId);
    }, [targetIssueId, loadIssueAndMrs]);

    const openPicker = async () => {
      const next = !pickerOpen;
      setPickerOpen(next);
      if (next && pickerIssues.length === 0) {
        setPickerLoading(true);
        try {
          const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
          const res = await api.listIssues({
            sessionId: sessionId || undefined,
            scope: 'collab',
            includeClosed: false,
          });
          if (mountedRef.current) {
            setPickerIssues(Array.isArray(res?.issues) ? res.issues.slice(0, 60) : []);
          }
        } catch {
          // ignore
        } finally {
          if (mountedRef.current) setPickerLoading(false);
        }
      }
    };

    const handleBindIssue = async (issueId) => {
      if (!sessionId) return;
      setSubmitting(true);
      setNoticeMsg('');
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const curRev = projection?.rev;
        const res = await api.updateSessionBinding(sessionId, {
          action: 'bind_issue',
          issueId,
          ...(curRev !== undefined ? { expectedRev: curRev } : {}),
        });
        if (!mountedRef.current) return;
        sessionIssueStore.clearOverrideIssue(sessionId);
        if (res?.projection) sessionIssueStore.setProjection(sessionId, res.projection);
        setPickerOpen(false);
        setNoticeMsg(`已绑定单据 #${issueId}`);
      } catch (err) {
        if (!mountedRef.current) return;
        if (err?.status === 409) {
          void sessionIssueStore.refresh(sessionId);
          setNoticeMsg('会话绑定状态已被外部更新，已自动刷新，请重试。');
        } else {
          setNoticeMsg(err?.message || '绑定单据失败');
        }
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const handleUnbindIssue = async () => {
      if (!sessionId) return;
      setSubmitting(true);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.updateSessionBinding(sessionId, {
          action: 'unbind_issue',
          ...(projection?.rev !== undefined ? { expectedRev: projection.rev } : {}),
        });
        if (!mountedRef.current) return;
        sessionIssueStore.clearOverrideIssue(sessionId);
        if (res?.projection) sessionIssueStore.setProjection(sessionId, res.projection);
        setDetail(null);
        setLinkedMrs(null);
      } catch (err) {
        if (!mountedRef.current) return;
        if (err?.status === 409) {
          void sessionIssueStore.refresh(sessionId);
          setNoticeMsg('会话绑定状态已变更，已自动刷新，请重试。');
        } else {
          setNoticeMsg(err?.message || '解除绑定失败');
        }
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const handleToggleTimer = async () => {
      if (!sessionId || timerBusy) return;
      const isRunning = Boolean(projection?.timer?.running);
      setTimerBusy(true);
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.updateSessionBinding(sessionId, {
          action: isRunning ? 'pause_timer' : 'start_timer',
          ...(projection?.rev !== undefined ? { expectedRev: projection.rev } : {}),
        });
        if (mountedRef.current && res?.projection) {
          sessionIssueStore.setProjection(sessionId, res.projection);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err?.status === 409) {
          void sessionIssueStore.refresh(sessionId);
          setNoticeMsg('计时状态已同步更新，请重试。');
        } else {
          setNoticeMsg(err?.message || '计时操作失败');
        }
      } finally {
        if (mountedRef.current) setTimerBusy(false);
      }
    };

    const handleQuickTransition = async (statusId) => {
      if (!detail) return;
      const reqIssueId = detail.id;
      setSubmitting(true);
      setNoticeMsg('');
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.updateIssue(reqIssueId, {
          statusId,
          expectedUpdatedOnUtc: detail.updatedOnUtc,
          sessionId: sessionId || undefined,
        });
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        if (res?.issue) {
          setDetail(res.issue);
          const nextStatusLabel = res.issue.status?.displayLabelZh || res.issue.status?.name || '';
          activityMonitor?.recordOwnMutation(res.issue.id, res.issue.updatedOnUtc);
          sessionIssueStore.syncBoundIssueStatus(sessionId, res.issue.id, nextStatusLabel);
          const extra = [];
          if (Array.isArray(res.issue.silentlyDroppedFieldIds) && res.issue.silentlyDroppedFieldIds.length > 0) {
            extra.push(`未生效只读字段：${res.issue.silentlyDroppedFieldIds.map((id) => `#${id}`).join('、')}`);
          }
          if (res.issue.formatWarning) extra.push(res.issue.formatWarning);
          setNoticeMsg(
            `单据 #${res.issue.id} 状态已更新为「${nextStatusLabel}」` + (extra.length > 0 ? `（${extra.join('；')}）` : '')
          );
        }
      } catch (err) {
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        if (err?.status === 422 && Array.isArray(err?.payload?.missingFields)) {
          const labels = err.payload.missingFields.map((f) => f.label || f.key).join('、');
          setNoticeMsg(`该流转需要补充必填字段（${labels}），请点击底部「在完整工作台打开」填写后提交。`);
        } else {
          setNoticeMsg(err?.message || '状态流转失败');
        }
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const handleAddComment = async () => {
      if (!detail || !commentText.trim()) return;
      const reqIssueId = detail.id;
      setSubmitting(true);
      setNoticeMsg('');
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const res = await api.updateIssue(reqIssueId, {
          commentMd: commentText.trim(),
          appendAiNote: false,
          expectedUpdatedOnUtc: detail.updatedOnUtc,
          sessionId: sessionId || undefined,
        });
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        if (res?.issue) {
          setDetail(res.issue);
          activityMonitor?.recordOwnMutation(res.issue.id, res.issue.updatedOnUtc);
        }
        setCommentText('');
        setNoticeMsg(res?.issue?.formatWarning ? `评论已发表（${res.issue.formatWarning}）` : '评论已发表。');
      } catch (err) {
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        setNoticeMsg(err?.message || '发表评论失败');
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const handleCommitQuickTime = async () => {
      if (!detail) return;
      const reqIssueId = detail.id;
      const hrs = Number(tsHours);
      if (!Number.isFinite(hrs) || hrs <= 0) {
        setNoticeMsg('请输入大于 0 的工时小时数。');
        return;
      }
      setSubmitting(true);
      setNoticeMsg('');
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        const localNow = new Date();
        const fallbackYmd = `${localNow.getFullYear()}-${String(localNow.getMonth() + 1).padStart(2, '0')}-${String(localNow.getDate()).padStart(2, '0')}`;
        const spentOn = activeDayYmd || fallbackYmd;
        const resolvedActId = Number(tsActivityId) || Number(activities[0]?.id) || 1;
        const res = await api.commitTimesheet({
          batchIdempotencyKey: `drawer-${reqIssueId}-${Date.now()}`,
          ...(detail.projectId ? { project: detail.projectId } : {}),
          entries: [
            {
              clientEntryId: `drawer-entry-${Date.now()}`,
              issueId: reqIssueId,
              hours: hrs,
              activityId: resolvedActId,
              spentOn,
              comments: tsComments.trim(),
            },
          ],
        });
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        if (Array.isArray(res?.failed) && res.failed.length > 0) {
          setNoticeMsg(res.failed[0].message || '登记工时未成功');
        } else if (Array.isArray(res?.potentialDuplicates) && res.potentialDuplicates.length > 0) {
          const dup = res.potentialDuplicates[0];
          setNoticeMsg(
            `当日在 #${reqIssueId} 已存在 ${dup.hours}h 同活动工时 (#${dup.existingTimeEntryId})，如需新增分段工时请前往完整工作台确认。`
          );
        } else {
          setTsComments('');
          setNoticeMsg(`已登记 ${hrs}h 工时至 #${reqIssueId}（${spentOn}）。`);
          void loadIssueAndMrs(reqIssueId);
        }
      } catch (err) {
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        setNoticeMsg(err?.message || '登记工时失败');
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    };

    const handleTrackMr = async (mrUrl) => {
      if (!sessionId || !isSafeClientHttpUrl(mrUrl)) return;
      const reqIssueId = targetIssueRef.current;
      try {
        const api = new RedmineWorkbenchApiClient({ basePrefix: '/api/redmine' });
        await api.trackSessionMr(sessionId, mrUrl);
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        setLinkedMrs((prev) =>
          prev && Array.isArray(prev.items)
            ? { ...prev, items: prev.items.map((x) => (x.url === mrUrl ? { ...x, trackedInSession: true } : x)) }
            : prev
        );
        setNoticeMsg('已将该 GitLab MR 关联到当前会话。');
      } catch (err) {
        if (!mountedRef.current || targetIssueRef.current !== reqIssueId) return;
        setNoticeMsg(err?.message || '关联 MR 失败');
      }
    };

    const computeTimerSec = () => {
      const tmr = projection?.timer;
      if (!tmr) return 0;
      const base = Number(tmr.accumulatedSec || 0);
      if (tmr.running && typeof tmr.lastResumedAtMs === 'number') {
        return base + Math.max(0, Math.floor((Date.now() - tmr.lastResumedAtMs) / 1000));
      }
      return base;
    };

    const elapsedSec = computeTimerSec();
    void timerTick;
    const filteredPicker = pickerQuery.trim()
      ? pickerIssues.filter((iss) => {
          const q = pickerQuery.trim().toLowerCase();
          return String(iss.id).includes(q) || String(iss.subject || '').toLowerCase().includes(q);
        })
      : pickerIssues;

    const activeLinkedMrs = linkedMrs && detail && Number(linkedMrs.issueId) === Number(detail.id) ? linkedMrs : null;
    const mrItems = Array.isArray(activeLinkedMrs?.items) ? activeLinkedMrs.items : [];
    const showForgeHint =
      Boolean(activeLinkedMrs?.forgeHint) &&
      (activeLinkedMrs.forgeState === 'unauthenticated' ||
        activeLinkedMrs.forgeState === 'tool-missing' ||
        activeLinkedMrs.forgeState === 'degraded');

    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && pickerOpen) {
        e.stopPropagation();
        e.preventDefault();
        setPickerOpen(false);
      }
    };

    return h(
      'div',
      {
        className: 'rm-drawer-root',
        'data-theme': effectiveTheme,
        'data-theme-override': isThemeOverride ? 'true' : undefined,
        'data-dsh-redmine-drawer': '1',
        onKeyDown: handleKeyDown,
      },
      h(SafeStyleSheet),
      h(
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
                  onClick: openPicker,
                },
                targetIssueId ? '切换单据' : '绑定单据'
              ),
            sessionId &&
              projection?.boundIssue?.id &&
              h(
                'button',
                { type: 'button', className: 'rm-btn', disabled: submitting, onClick: handleUnbindIssue },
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
                {
                  type: 'button',
                  className: 'rm-btn',
                  onClick: () => {
                    const branch = detail.customFields.branch;
                    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                      navigator.clipboard
                        .writeText(branch)
                        .then(() => {
                          if (mountedRef.current) setNoticeMsg(`已复制分支名：${branch}`);
                        })
                        .catch(() => {
                          if (mountedRef.current) setNoticeMsg(`分支名：${branch}`);
                        });
                    } else {
                      setNoticeMsg(`分支名：${branch}`);
                    }
                  },
                },
                `分支: ${detail.customFields.branch}`
              ),
            sessionId &&
              boundIssueId === detail.id &&
              h(
                'button',
                { type: 'button', className: 'rm-btn', disabled: timerBusy, onClick: handleToggleTimer },
                `${projection.timer?.running ? '暂停' : '计时'} ${formatTimerHms(elapsedSec)}`
              ),
            sessionId &&
              overrideIssueId &&
              boundIssueId &&
              overrideIssueId !== boundIssueId &&
              h(
                'button',
                {
                  type: 'button',
                  className: 'rm-btn',
                  onClick: () => sessionIssueStore.clearOverrideIssue(sessionId),
                },
                `返回绑定 #${boundIssueId}`
              )
          ),
        pickerOpen &&
          DrawerIssuePicker &&
          h(DrawerIssuePicker, {
            pickerQuery,
            onPickerQueryChange: setPickerQuery,
            pickerLoading,
            filteredPicker,
            targetIssueId,
            onSelectIssue: handleBindIssue,
          })
      ),
      h(
        'div',
        { className: 'rm-drawer-body' },
        bootstrapMeta?.onboarding?.showProfileUpgradeBanner &&
          h(
            'div',
            { className: 'rm-banner-bar', role: 'status' },
            '当前运行在通用标准 Redmine 模式；如所在实例含自定义字段或流转必填规则，可运行 probe-redmine-instance.mjs 生成并在设置页导入 Profile。',
            onOpenSettings &&
              h(
                'button',
                { type: 'button', className: 'rm-btn', style: { marginLeft: '8px' }, onClick: onOpenSettings },
                '配置 Profile'
              )
          ),
        bootstrapMeta?.profileGuard?.writeBlocked &&
          h(
            'div',
            { className: 'rm-banner-bar', 'data-tone': 'danger', role: 'alert' },
            bootstrapMeta.profileGuard.blockMessage || 'Profile 护栏已阻断写操作，请前往设置页检查。'
          ),
        noticeMsg && h('div', { className: 'rm-banner-bar', role: 'status' }, noticeMsg),
        errorMsg &&
          h(
            'div',
            { className: 'rm-banner-bar', 'data-tone': 'danger', role: 'alert' },
            errorMsg,
            onOpenSettings &&
              h(
                'button',
                { type: 'button', className: 'rm-btn', style: { marginLeft: '8px' }, onClick: onOpenSettings },
                '打开设置'
              )
          ),
        !targetIssueId &&
          !loading &&
          h(
            'div',
            { className: 'rm-card', style: { padding: '14px' } },
            h('div', { style: { fontWeight: 600, marginBottom: '6px' } }, '当前会话尚未绑定 Redmine 工单'),
            h(
              'p',
              { className: 'rm-mr-hint', style: { margin: '0 0 10px 0' } },
              '点击上方「绑定单据」选择当前正在处理的工单，即可同步查看关联 GitLab MR、流转状态与记录工时。'
            )
          ),
        loading && !detail && h('div', { className: 'rm-mr-hint' }, '正在加载工单详情与关联 MR...'),
        detail &&
          (mrItems.length > 0 || showForgeHint) &&
          DrawerLinkedMrsSection &&
          h(DrawerLinkedMrsSection, {
            linkedMrs,
            mrItems,
            showForgeHint,
            sessionId,
            onOpenForgeMr,
            onOpenForgeChanges,
            onTrackMr: handleTrackMr,
          }),
        detail &&
          h(
            'div',
            { className: 'rm-tabs', role: 'tablist', 'aria-label': '工单抽屉分栏' },
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'rm-tab-btn',
                'aria-selected': String(drawerTab === 'overview'),
                onClick: () => setDrawerTab('overview'),
              },
              `详情与评论 (${detail.journals?.length || 0})`
            ),
            h(
              'button',
              {
                type: 'button',
                role: 'tab',
                className: 'rm-tab-btn',
                'aria-selected': String(drawerTab === 'actions'),
                onClick: () => setDrawerTab('actions'),
              },
              '状态与工时'
            )
          ),
        detail &&
          drawerTab === 'overview' &&
          DrawerOverviewTab &&
          h(DrawerOverviewTab, {
            detail,
            commentText,
            submitting,
            onCommentTextChange: setCommentText,
            onAddComment: handleAddComment,
          }),
        detail &&
          drawerTab === 'actions' &&
          DrawerActionsTab &&
          h(DrawerActionsTab, {
            detail,
            submitting,
            timeTrackingEnabled,
            tsHours,
            tsActivityId,
            tsComments,
            activities,
            onQuickTransition: handleQuickTransition,
            onTsHoursChange: setTsHours,
            onTsActivityChange: setTsActivityId,
            onTsCommentsChange: setTsComments,
            onCommitQuickTime: handleCommitQuickTime,
          })
      ),
      h(
        'div',
        { className: 'rm-drawer-footer' },
        h(
          'button',
          {
            type: 'button',
            className: 'rm-btn',
            onClick: () => onOpenInWorkbench(sessionId, targetIssueId),
          },
          '在完整工作台打开'
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'rm-btn',
            disabled: loading,
            onClick: () => {
              void refreshBootstrapMeta(detail?.projectId || null);
              if (sessionId) void sessionIssueStore.refresh(sessionId);
              if (targetIssueId) void loadIssueAndMrs(targetIssueId);
            },
          },
          loading ? '刷新中...' : '刷新'
        )
      )
    );
  }

  return RedmineIssueDrawer;
}
