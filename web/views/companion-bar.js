/**
 * DSH In-Session 44px Bound-Issue Companion Bar (`web/views/companion-bar.js` — §5.1 & §7.2).
 * Synchronizes bound Redmine issue, parent/branch context, and clock-calibrated timer with `RedmineSessionProjection`.
 */
function escapeText(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function formatDurationHms(totalSec) {
  const sec = Math.max(0, Math.floor(Number(totalSec || 0)));
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

export function computeStagedHoursFromSeconds(accumulatedSec) {
  const sec = Number(accumulatedSec || 0);
  if (!Number.isFinite(sec) || sec <= 0) {
    return { shouldStage: false, hours: 0 };
  }
  const hours = Math.min(12.0, Math.max(0.5, Math.round(sec / 1800) * 0.5));
  return { shouldStage: true, hours };
}

export class RedmineCompanionBar {
  /**
   * @param {{
   *   mountEl: HTMLElement,
   *   apiClient: import('../core/api-client.js').RedmineWorkbenchApiClient,
   *   sessionId: string,
   *   onStageTimesheetEntry?: (entry: { issueId: number, subject: string, hours: number, stagedFromRev: number, stagedIssueId: number }) => void,
   *   onOpenIssueInWorkbench?: (issueId: number) => void,
   *   onNotify?: (msg: string) => void,
   * }} opts
   */
  constructor(opts) {
    this.mountEl = opts.mountEl;
    this.api = opts.apiClient;
    this.sessionId = opts.sessionId;
    this.onStageTimesheetEntry = opts.onStageTimesheetEntry || null;
    this.timeTrackingEnabled = opts.timeTrackingEnabled !== false;
    this.onOpenIssueInWorkbench = opts.onOpenIssueInWorkbench || null;
    this.onNotify = opts.onNotify || (() => {});
    this.onProjectionChange = typeof opts.onProjectionChange === 'function' ? opts.onProjectionChange : null;

    this.projection = null;
    this.branchRecommendation = null;
    this._dismissedBranch = '';
    this._recommendFetched = false;
    this._recommendSeq = 0;
    this._bindingRec = false;
    this._disposed = false;
    this._serverClockOffsetMs = 0;
    this._tickInterval = null;
  }

  async init() {
    await this.refresh();
    this._startTicker();
  }

  async refresh() {
    const { projection } = await this.api.getSessionBinding(this.sessionId);
    const curRev = Number(this.projection?.rev || 0);
    const nextRev = Number(projection?.rev || 0);
    if (nextRev > 0 && curRev > 0 && nextRev < curRev) {
      return;
    }
    this._applyProjection(projection);
    if (!projection?.boundIssue && !this._recommendFetched) {
      void this.loadBranchRecommendation();
    }
  }

  async loadBranchRecommendation() {
    if (this._disposed || typeof this.api.getSessionBranchRecommend !== 'function') return;
    const seq = ++this._recommendSeq;
    this._recommendFetched = true;
    try {
      const rec = await this.api.getSessionBranchRecommend(this.sessionId);
      if (this._disposed || seq !== this._recommendSeq) return;
      this.branchRecommendation = rec || null;
      if (!this.projection?.boundIssue) {
        this.render();
      }
    } catch {
      // Non-intrusive: release latch on failure so a subsequent refresh/unbind can retry
      if (seq === this._recommendSeq) {
        this._recommendFetched = false;
      }
    }
  }

  async bindRecommendedIssue(issueId) {
    const numId = Number(issueId);
    if (!this.projection || !numId || this._bindingRec) return;
    this._bindingRec = true;
    try {
      const attemptBind = async (expectedRev) => {
        const { projection } = await this.api.updateSessionBinding(this.sessionId, {
          expectedRev,
          boundIssueId: numId,
        });
        this._applyProjection(projection);
        this.onNotify(`已按本地分支推荐绑定单据 #${numId}`);
      };
      try {
        await attemptBind(this.projection.rev);
      } catch (err) {
        if (err?.status === 409 && err?.payload?.projection) {
          const latest = err.payload.projection;
          this._applyProjection(latest);
          if (latest.boundIssue && Number(latest.boundIssue.id) !== numId) {
            this.onNotify(`当前会话已绑定单据 #${Number(latest.boundIssue.id)}，未覆盖现有绑定`);
            return;
          }
          if (latest.boundIssue && Number(latest.boundIssue.id) === numId) {
            this.onNotify(`当前会话已绑定单据 #${numId}`);
            return;
          }
          await attemptBind(latest.rev);
          return;
        }
        throw err;
      }
    } finally {
      this._bindingRec = false;
    }
  }

  _applyProjection(proj, { emitChange = true } = {}) {
    const wasBound = Boolean(this.projection?.boundIssue);
    const nowBound = Boolean(proj?.boundIssue);
    this.projection = proj;
    if (proj?.timer?.serverNowMs) {
      this._serverClockOffsetMs = proj.timer.serverNowMs - Date.now();
    }
    if (wasBound && !nowBound) {
      // Session transitioned from bound -> unbound: allow fresh branch recommendation fetch
      this._recommendFetched = false;
      this._dismissedBranch = '';
      void this.loadBranchRecommendation();
    }
    if (emitChange && this.onProjectionChange) {
      try {
        this.onProjectionChange(proj);
      } catch {
        // ignore listener failure
      }
    }
    this.render();
  }

  /**
   * Synchronizes an external projection update (e.g. from the right-sidebar drawer) without re-emitting
   * `onProjectionChange` to avoid feedback loops.
   */
  syncExternalProjection(proj, { fallbackTimeTracking } = {}) {
    if (this._disposed || !proj || typeof proj !== 'object') return;
    const curRev = Number(this.projection?.rev || 0);
    const nextRev = Number(proj.rev || 0);
    if (nextRev > 0 && curRev > 0 && nextRev < curRev) return;

    const curBound = this.projection?.boundIssue || null;
    const nextBound = proj.boundIssue || null;
    const nextTimeTracking =
      nextBound && typeof nextBound.timeTracking === 'boolean'
        ? nextBound.timeTracking
        : !nextBound && typeof fallbackTimeTracking === 'boolean'
          ? fallbackTimeTracking
          : this.timeTrackingEnabled;

    const unchanged =
      nextRev === curRev &&
      Number(curBound?.id || 0) === Number(nextBound?.id || 0) &&
      String(curBound?.statusLabelZh || '') === String(nextBound?.statusLabelZh || '') &&
      String(curBound?.statusName || '') === String(nextBound?.statusName || '') &&
      Boolean(this.projection?.timer?.running) === Boolean(proj?.timer?.running) &&
      Number(this.projection?.timer?.accumulatedSec || 0) === Number(proj?.timer?.accumulatedSec || 0) &&
      this.timeTrackingEnabled === nextTimeTracking;
    if (unchanged) return;

    this.timeTrackingEnabled = nextTimeTracking;
    this._applyProjection(proj, { emitChange: false });
  }

  _getLiveElapsedSec() {
    const timer = this.projection?.timer;
    if (!timer) return 0;
    let total = Number(timer.accumulatedSec || 0);
    if (timer.running && typeof timer.lastResumedAtMs === 'number') {
      const calibratedNow = Date.now() + this._serverClockOffsetMs;
      total += Math.max(0, Math.floor((calibratedNow - timer.lastResumedAtMs) / 1000));
    }
    return total;
  }

  _startTicker() {
    this._stopTicker();
    this._tickInterval = setInterval(() => {
      if (!this.projection?.timer?.running || !this.mountEl) return;
      const clockEl = this.mountEl.querySelector('[data-role="companion-timer-readout"]');
      if (clockEl) {
        clockEl.textContent = formatDurationHms(this._getLiveElapsedSec());
      }
    }, 1000);
  }

  _stopTicker() {
    if (this._tickInterval) {
      clearInterval(this._tickInterval);
      this._tickInterval = null;
    }
  }

  async toggleTimer() {
    if (!this.projection?.boundIssue) return;
    const action = this.projection.timer.running ? 'pause' : 'start';
    const { projection } = await this.api.updateSessionBinding(this.sessionId, {
      expectedRev: this.projection.rev,
      timerAction: action,
    });
    this._applyProjection(projection);
  }

  /**
   * 3-Step safe timer staging protocol (§7.2):
   * 1. Pause active timer with `expectedRev` to freeze authoritative `accumulatedSec`.
   * 2. Zero-duration early exit if `accumulatedSec <= 0`.
   * 3. Emit staged timesheet entry carrying `stagedFromRev` & `stagedIssueId` for post-commit `reset`.
   */
  async stageElapsedHours() {
    if (!this.projection?.boundIssue) return;
    let p = this.projection;
    if (p.timer.running) {
      const res = await this.api.updateSessionBinding(this.sessionId, {
        expectedRev: p.rev,
        timerAction: 'pause',
      });
      p = res.projection;
      this._applyProjection(p);
    }

    const calc = computeStagedHoursFromSeconds(p.timer.accumulatedSec);
    if (!calc.shouldStage) {
      this.onNotify('当前累计时长为 0，无需生成待提交工时');
      return;
    }

    if (typeof this.onStageTimesheetEntry === 'function' && p.boundIssue) {
      this.onStageTimesheetEntry({
        issueId: p.boundIssue.id,
        subject: p.boundIssue.subject,
        hours: calc.hours,
        stagedFromRev: p.rev,
        stagedIssueId: p.boundIssue.id,
      });
    }
  }

  async resetAfterCommitted({ stagedFromRev, stagedIssueId }) {
    try {
      const { projection } = await this.api.updateSessionBinding(this.sessionId, {
        expectedRev: stagedFromRev,
        stagedIssueId,
        timerAction: 'reset',
      });
      this._applyProjection(projection);
    } catch (err) {
      if (err?.status === 409 && err?.payload?.projection) {
        this._applyProjection(err.payload.projection);
        this.onNotify('工时已提交；期间会话计时或绑定任务已更新，保留新产生的时长未清零');
        return;
      }
      throw err;
    }
  }

  setTimeTrackingEnabled(enabled) {
    const next = enabled !== false;
    if (this.timeTrackingEnabled === next) return;
    this.timeTrackingEnabled = next;
    this.render();
  }

  render() {
    if (!this.mountEl) return;
    const bound = this.projection?.boundIssue;

    if (!bound) {
      const rec = this.branchRecommendation;
      const topRec =
        rec &&
        rec.branch &&
        rec.branch !== this._dismissedBranch &&
        Array.isArray(rec.recommendations) &&
        rec.recommendations.length > 0
          ? rec.recommendations[0]
          : null;
      const recHtml = topRec
        ? `
          <div class="rm-companion-right">
            <span class="rm-badge rm-code" data-tone="doing">${escapeText(rec.branch)}</span>
            <button type="button" class="rm-btn rm-btn-primary" data-action="bind-recommended" data-issue-id="${Number(topRec.id)}">
              一键绑定 #${Number(topRec.id)}
            </button>
            <button type="button" class="rm-btn" data-action="dismiss-recommend" aria-label="忽略分支推荐">忽略</button>
          </div>
        `
        : '';
      const hintText = topRec
        ? `检测到分支匹配单据 #${Number(topRec.id)} ${escapeText(topRec.subject)}`
        : '当前会话尚未关联 Redmine 任务，可在工作台选择单据关联';

      this.mountEl.innerHTML = `
        <header class="rm-companion-bar" role="region" aria-label="会话关联任务条">
          <div class="rm-companion-left">
            <span class="rm-badge" data-tone="todo">未绑定任务</span>
            <span class="rm-companion-subject">${hintText}</span>
          </div>
          ${recHtml}
        </header>
      `;

      const bindRecBtn = this.mountEl.querySelector('[data-action="bind-recommended"]');
      if (bindRecBtn && topRec) {
        bindRecBtn.addEventListener('click', () => {
          this.bindRecommendedIssue(topRec.id).catch((e) => this.onNotify(e.message));
        });
      }
      const dismissBtn = this.mountEl.querySelector('[data-action="dismiss-recommend"]');
      if (dismissBtn && rec?.branch) {
        dismissBtn.addEventListener('click', () => {
          this._dismissedBranch = rec.branch;
          this.render();
        });
      }
      return;
    }

    const isRunning = Boolean(this.projection?.timer?.running);
    const branchHtml = bound.branch
      ? `<span class="rm-badge rm-code" data-tone="doing">${escapeText(bound.branch)}</span>`
      : '';
    const parentHtml = bound.parentSummary
      ? `<span class="rm-badge" data-tone="todo">父单 #${Number(bound.parentSummary.id)}</span>`
      : '';

    this.mountEl.innerHTML = `
      <header class="rm-companion-bar" role="region" aria-label="会话关联任务条">
        <div class="rm-companion-left">
          <button type="button" class="rm-btn" data-action="open-bound" aria-label="在工作台查看单据 #${Number(bound.id)}">
            #${Number(bound.id)} ${escapeText(bound.trackerName)}
          </button>
          <span class="rm-badge" data-tone="doing">${escapeText(bound.statusLabelZh)}</span>
          ${parentHtml}
          <span class="rm-companion-subject">${escapeText(bound.subject)}</span>
          ${branchHtml}
        </div>
        <div class="rm-companion-right">
          <span class="rm-code" data-role="companion-timer-readout" aria-live="off">${formatDurationHms(this._getLiveElapsedSec())}</span>
          <button type="button" class="rm-btn" data-action="toggle-timer">${isRunning ? '暂停计时' : '开始计时'}</button>
          ${this.timeTrackingEnabled ? '<button type="button" class="rm-btn rm-btn-primary" data-action="stage-hours">记工时</button>' : ''}
        </div>
      </header>
    `;

    const openBtn = this.mountEl.querySelector('[data-action="open-bound"]');
    if (openBtn) {
      openBtn.addEventListener('click', () => {
        if (this.onOpenIssueInWorkbench) this.onOpenIssueInWorkbench(bound.id);
      });
    }
    const toggleBtn = this.mountEl.querySelector('[data-action="toggle-timer"]');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        this.toggleTimer().catch((e) => this.onNotify(e.message));
      });
    }
    const stageBtn = this.mountEl.querySelector('[data-action="stage-hours"]');
    if (stageBtn) {
      stageBtn.addEventListener('click', () => {
        this.stageElapsedHours().catch((e) => this.onNotify(e.message));
      });
    }
  }

  dispose() {
    this._disposed = true;
    this._stopTicker();
  }
}
