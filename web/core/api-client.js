/**
 * Same-origin HTTP RPC client for `/api/redmine/*`.
 * Automatically injects `X-DSH-Redmine-Client: 1` on all mutating calls (`INV-1`),
 * which also serves as the CSRF proof when a LAN HTTP / reverse-proxy / `app://dsh`
 * carrier omits both `Origin` and `Sec-Fetch-Site`.
 */
export class RedmineWorkbenchApiClient {
  constructor({ basePrefix = '/api/redmine', fetchImpl = null } = {}) {
    this.basePrefix = basePrefix.replace(/\/+$/, '');
    this.fetchImpl =
      !fetchImpl || fetchImpl === globalThis.fetch
        ? (...args) => globalThis.fetch(...args)
        : fetchImpl;
  }

  async _request(
    pathAndQuery,
    { method = 'GET', jsonBody = undefined, binaryBody = undefined, headers = {}, signal = undefined } = {}
  ) {
    const normalizedMethod = String(method || 'GET').toUpperCase();
    const isWrite = normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD';
    const sanitizedHeaders = {};
    for (const [key, value] of Object.entries(headers || {})) {
      const lowerKey = String(key).toLowerCase();
      // Caller-provided copies must never shadow or duplicate the mandatory write marker / body type.
      if (lowerKey === 'x-dsh-redmine-client' || lowerKey === 'content-type') continue;
      sanitizedHeaders[key] = value;
    }
    const reqHeaders = {
      Accept: 'application/json',
      ...sanitizedHeaders,
      ...(isWrite ? { 'X-DSH-Redmine-Client': '1' } : {}),
    };

    let body;
    if (jsonBody !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      body = JSON.stringify(jsonBody);
    } else if (binaryBody !== undefined) {
      reqHeaders['Content-Type'] = 'application/octet-stream';
      body = binaryBody;
    }

    const fetchFn = this.fetchImpl;
    const res = await fetchFn(`${this.basePrefix}${pathAndQuery}`, {
      method: normalizedMethod,
      headers: reqHeaders,
      body,
      credentials: 'same-origin',
      ...(signal ? { signal } : {}),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.message || `请求失败 (${res.status})`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  getBootstrap({ project = null, sessionId = null, activeDay, includeClosedVersions = false, signal = undefined } = {}) {
    const sp = new URLSearchParams();
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      sp.set('project', String(project).trim());
    }
    if (sessionId) sp.set('sessionId', String(sessionId));
    if (activeDay) sp.set('activeDay', activeDay);
    if (includeClosedVersions) sp.set('includeClosedVersions', '1');
    const qs = sp.toString();
    return this._request(`/bootstrap${qs ? `?${qs}` : ''}`, { signal });
  }

  listIssues({
    project = null,
    sessionId = null,
    versionId = 'all',
    scope = 'sole',
    q = '',
    includeHierarchy = false,
    includeClosed = true,
    statusIds = [],
    statusColumn = '',
    signal = undefined,
  } = {}) {
    const sp = new URLSearchParams({
      versionId: String(versionId),
      scope,
      includeHierarchy: includeHierarchy ? '1' : '0',
      includeClosed: includeClosed ? '1' : '0',
    });
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      sp.set('project', String(project).trim());
    }
    if (sessionId) sp.set('sessionId', String(sessionId));
    if (q) sp.set('q', q);
    if (Array.isArray(statusIds) && statusIds.length > 0) {
      sp.set('statusIds', statusIds.map(Number).filter((n) => Number.isInteger(n) && n > 0).join(','));
    }
    if (statusColumn) {
      sp.set('statusColumn', String(statusColumn));
    }
    return this._request(`/issues?${sp.toString()}`, { signal });
  }

  getIssueDetail(issueId, { wikiPage, sessionId, includeSubtree = false, signal = undefined } = {}) {
    const sp = new URLSearchParams({ includeSubtree: includeSubtree ? '1' : '0' });
    if (wikiPage) sp.set('wikiPage', wikiPage);
    if (sessionId) sp.set('sessionId', sessionId);
    return this._request(`/issues/${encodeURIComponent(issueId)}?${sp.toString()}`, { signal });
  }

  updateIssue(issueId, payload) {
    return this._request(`/issues/${encodeURIComponent(issueId)}`, {
      method: 'PUT',
      jsonBody: payload,
    });
  }

  createTestSubissue(parentIssueId, payload) {
    return this._request(`/issues/${encodeURIComponent(parentIssueId)}/test-subissue`, {
      method: 'POST',
      jsonBody: payload,
    });
  }

  getTriageNote(issueId, { sessionId } = {}) {
    const sp = new URLSearchParams();
    if (sessionId) sp.set('sessionId', sessionId);
    const qs = sp.toString();
    return this._request(`/issues/${encodeURIComponent(issueId)}/triage-note${qs ? `?${qs}` : ''}`);
  }

  saveTriageNote(issueId, payload) {
    return this._request(`/issues/${encodeURIComponent(issueId)}/triage-note`, {
      method: 'PUT',
      jsonBody: payload,
    });
  }

  uploadBinary(filename, arrayBufferOrBytes) {
    return this._request(`/uploads?filename=${encodeURIComponent(filename)}`, {
      method: 'POST',
      binaryBody: arrayBufferOrBytes,
    });
  }

  previewMarkdown(markdown, { appendAiNote = false } = {}) {
    return this._request('/preview', {
      method: 'POST',
      jsonBody: { markdown, appendAiNote },
    });
  }

  getTimesheet(from, to, { project = null, signal = undefined } = {}) {
    const sp = new URLSearchParams({ from, to });
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      sp.set('project', String(project).trim());
    }
    return this._request(`/timesheet?${sp.toString()}`, { signal });
  }

  commitTimesheet(payload) {
    return this._request('/timesheet/commit', {
      method: 'POST',
      jsonBody: payload,
    });
  }

  getSessionBinding(sessionId) {
    return this._request(`/sessions/${encodeURIComponent(sessionId)}/binding`);
  }

  updateSessionBinding(sessionId, payload) {
    return this._request(`/sessions/${encodeURIComponent(sessionId)}/binding`, {
      method: 'PUT',
      jsonBody: payload,
    });
  }

  getActivityDigest({ project = null, since = '', signal = undefined } = {}) {
    const sp = new URLSearchParams();
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      sp.set('project', String(project).trim());
    }
    if (since) sp.set('since', String(since));
    const qs = sp.toString();
    return this._request(`/activity-digest${qs ? `?${qs}` : ''}`, { signal });
  }

  getCredentialsStatus({ signal = undefined } = {}) {
    return this._request('/credentials', { signal });
  }

  saveCredentials(apiKey) {
    return this._request('/credentials', {
      method: 'PUT',
      jsonBody: { apiKey },
    });
  }

  clearCredentials() {
    return this._request('/credentials', {
      method: 'DELETE',
    });
  }

  checkPluginUpdate({ signal = undefined } = {}) {
    return this._request('/update', { signal });
  }

  applyPluginUpdate({ expectedVersion = '' } = {}) {
    return this._request('/update', {
      method: 'POST',
      jsonBody: { expectedVersion },
    });
  }

  getIssueLinkedMrs(issueId, { sessionId = null, signal = undefined } = {}) {
    const qs = sessionId ? `?sessionId=${encodeURIComponent(String(sessionId))}` : '';
    return this._request(`/issues/${encodeURIComponent(issueId)}/linked-mrs${qs}`, { signal });
  }

  trackSessionMr(sessionId, url) {
    return this._request(`/sessions/${encodeURIComponent(sessionId)}/track-mr`, {
      method: 'POST',
      jsonBody: { url },
    });
  }

  listProjects({ refresh = false, signal = undefined } = {}) {
    const qs = refresh ? '?refresh=1' : '';
    return this._request(`/projects${qs}`, { signal });
  }

  getProfileStatus({ signal = undefined } = {}) {
    return this._request('/profile', { signal });
  }

  reloadEnvProfile() {
    return this._request('/profile/reload', {
      method: 'POST',
      jsonBody: {},
    });
  }

  acknowledgeProfileDrift(driftFingerprint) {
    return this._request('/profile/acknowledge-drift', {
      method: 'POST',
      jsonBody: { driftFingerprint },
    });
  }

  getSessionBranchRecommend(sessionId, { project = null, signal = undefined } = {}) {
    const sp = new URLSearchParams();
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      sp.set('project', String(project).trim());
    }
    const qs = sp.toString();
    return this._request(`/sessions/${encodeURIComponent(sessionId)}/branch-recommend${qs ? `?${qs}` : ''}`, { signal });
  }

  draftCloseout(issueId, { sessionId = null } = {}) {
    return this._request(`/issues/${encodeURIComponent(issueId)}/closeout/draft`, {
      method: 'POST',
      jsonBody: sessionId ? { sessionId } : {},
    });
  }

  executeCloseout(issueId, payload) {
    return this._request(`/issues/${encodeURIComponent(issueId)}/closeout/execute`, {
      method: 'POST',
      jsonBody: payload,
    });
  }

  abandonCloseout(
    operationId,
    { issueId = null, compensateDeleteTimeEntry = false, confirmCompensationDelete = false } = {}
  ) {
    return this._request(`/closeout/${encodeURIComponent(operationId)}/abandon`, {
      method: 'POST',
      jsonBody: {
        ...(issueId ? { issueId: Number(issueId) } : {}),
        compensateDeleteTimeEntry,
        confirmCompensationDelete,
      },
    });
  }

  listCloseoutLedger({ issueId = null, includeTerminal = true, signal = undefined } = {}) {
    const sp = new URLSearchParams();
    if (issueId) sp.set('issueId', String(issueId));
    if (!includeTerminal) sp.set('includeTerminal', '0');
    const qs = sp.toString();
    return this._request(`/closeout/ledger${qs ? `?${qs}` : ''}`, { signal });
  }

  cleanupCloseoutLedger({ operationId = '', mode = 'finished' } = {}) {
    const sp = new URLSearchParams();
    if (operationId) sp.set('operationId', String(operationId));
    if (mode) sp.set('mode', String(mode));
    const qs = sp.toString();
    return this._request(`/closeout/ledger${qs ? `?${qs}` : ''}`, { method: 'DELETE' });
  }

  _buildReconcileQuery({
    preset = 'this_week',
    from = '',
    to = '',
    weekStartDay = undefined,
    dailyBaselineHours = undefined,
    project = null,
    format = '',
    download = false,
  } = {}) {
    const sp = new URLSearchParams();
    if (preset) sp.set('preset', String(preset));
    if (from) sp.set('from', String(from));
    if (to) sp.set('to', String(to));
    if (weekStartDay !== undefined && weekStartDay !== null && String(weekStartDay) !== '') {
      sp.set('weekStartDay', String(weekStartDay));
    }
    if (dailyBaselineHours !== undefined && dailyBaselineHours !== null && String(dailyBaselineHours).trim() !== '') {
      sp.set('dailyBaselineHours', String(dailyBaselineHours).trim());
    }
    if (project !== null && project !== undefined && String(project).trim() !== '') {
      sp.set('project', String(project).trim());
    }
    if (format) sp.set('format', String(format));
    if (download) sp.set('download', '1');
    const qs = sp.toString();
    return qs ? `?${qs}` : '';
  }

  reconcileTimesheetPeriod(opts = {}) {
    const { signal = undefined, ...params } = opts || {};
    const qs = this._buildReconcileQuery(params);
    return this._request(`/timesheet/reconcile${qs}`, { signal });
  }

  exportTimesheetReport(opts = {}) {
    const { signal = undefined, ...params } = opts || {};
    const qs = this._buildReconcileQuery(params);
    return this._request(`/timesheet/report${qs}`, { signal });
  }

  buildTimesheetReportDownloadUrl(opts = {}) {
    const qs = this._buildReconcileQuery({ ...(opts || {}), download: true });
    return `${this.basePrefix}/timesheet/report${qs}`;
  }
}
