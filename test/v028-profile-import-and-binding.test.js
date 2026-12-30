import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractPlainBaseConfig } from '../src/config.js';
import { apply as applyHostPlugin } from '../src/index.js';
import { makeClientPlugin } from '../src/client-entry.js';
import { createConfigBridge } from '../src/client/config-bridge.js';
import { makeDrawerSections } from '../src/client/drawer-sections.js';
import { makeEmbeddedWorkbench } from '../src/client/embedded-workbench.js';
import { createForgeNavigationActions } from '../src/client/forge-actions.js';
import { makeRightSidebarDrawer } from '../src/client/right-sidebar-drawer.js';
import { createSessionIssueStore } from '../src/client/session-issue-store.js';
import { makeSettingsContextCard } from '../src/client/settings-context-card.js';
import { makeSettingsProfileCard } from '../src/client/settings-profile-card.js';
import { RedmineProjectionService } from '../src/projections.js';
import { RedmineCompanionBar } from '../web/views/companion-bar.js';
import { handleWorkbenchDelegatedClick } from '../web/views/workbench/click-actions.js';

/**
 * Minimal synchronous React test harness supporting `useState`, `useEffect`,
 * `useCallback`, `useRef`, `useMemo`, `useSyncExternalStore`, and tree search.
 */
function createMiniReactHarness() {
  let states = [];
  let refs = [];
  let effects = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let storeUnsubs = [];
  let rootFn = null;
  let rootProps = null;
  let tree = null;

  const React = {
    createElement(type, props, ...children) {
      const flatChildren = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false);
      if (typeof type === 'function') {
        return type({ ...(props || {}), children: flatChildren });
      }
      return { type, props: props || {}, children: flatChildren };
    },
    useState(init) {
      const idx = stateIdx++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? init() : init;
      }
      const setState = (next) => {
        const prev = states[idx];
        states[idx] = typeof next === 'function' ? next(prev) : next;
      };
      return [states[idx], setState];
    },
    useRef(init) {
      const idx = refIdx++;
      if (!(idx in refs)) {
        refs[idx] = { current: init };
      }
      return refs[idx];
    },
    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
    useEffect(fn, deps) {
      const idx = effectIdx++;
      const prev = effects[idx];
      const changed =
        !prev ||
        !Array.isArray(deps) ||
        !Array.isArray(prev.deps) ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps[i]));
      effects[idx] = { fn, deps, changed, cleanup: prev?.cleanup };
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      if (typeof subscribe === 'function') {
        const unsub = subscribe(() => {});
        if (typeof unsub === 'function') storeUnsubs.push(unsub);
      }
      return getSnapshot();
    },
  };

  function render(Component, props) {
    rootFn = Component;
    rootProps = props;
    stateIdx = 0;
    refIdx = 0;
    effectIdx = 0;
    for (const u of storeUnsubs) u();
    storeUnsubs = [];
    tree = Component(props);
    for (const eff of effects) {
      if (eff && eff.changed) {
        if (typeof eff.cleanup === 'function') eff.cleanup();
        eff.cleanup = eff.fn();
        eff.changed = false;
      }
    }
    return tree;
  }

  function rerender(nextProps = rootProps) {
    return render(rootFn, nextProps);
  }

  function findAll(predicate, node = tree, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (predicate(node)) out.push(node);
    if (Array.isArray(node.children)) {
      for (const ch of node.children) findAll(predicate, ch, out);
    }
    return out;
  }

  function textOf(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node.children)) return node.children.map(textOf).join('');
    return '';
  }

  function dispose() {
    for (const u of storeUnsubs) u();
    storeUnsubs = [];
    for (const eff of effects) {
      if (typeof eff?.cleanup === 'function') eff.cleanup();
    }
    effects = [];
  }

  return { React, render, rerender, findAll, textOf, dispose };
}

function makeFakeResponse(status, body) {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => text,
    json: async () => body,
  };
}

describe('v0.2.8 — Profile import & right-sidebar session binding fixes', () => {
  it('V28-01: RedmineProjectionService.updateBinding rejects empty / legacy-action no-op payloads with 400 INVALID_PARAMS', async () => {
    const fakeIssue = {
      id: 101,
      projectId: 13,
      tracker: { id: 1, name: 'Task' },
      status: { id: 2, name: 'In Progress', displayLabelZh: '进行中' },
      subject: 'Fix drawer bind',
      updatedOnUtc: '2026-12-25T01:00:00Z',
      relations: [],
      assignees: [],
      triageNote: { readiness: 'none' },
      customFields: { branch: 'fix/101' },
    };
    const svc = new RedmineProjectionService({
      guardrails: {
        client: { baseUrl: 'https://redmine.example.com/' },
        getIssueDetail: async (id) => ({
          issue: { ...fakeIssue, id },
          subtree: null,
          triageNote: { readiness: 'none' },
          capabilities: { timeTracking: true },
        }),
      },
      nowFn: () => 1_700_000_000_000,
    });
    svc.ensureSession('sess-1');

    // Legacy broken drawer payloads & invalid timerAction MUST fail with 400 INVALID_PARAMS and NOT bump rev
    for (const badBody of [
      { expectedRev: 1, action: 'bind_issue', issueId: 101 },
      { expectedRev: 1, action: 'unbind_issue' },
      { expectedRev: 1, action: 'start_timer' },
      { expectedRev: 1, timerAction: 'start_timer' },
      { expectedRev: 1, timerAction: '' },
      { expectedRev: 1, timerAction: null },
      { expectedRev: 1 },
    ]) {
      await assert.rejects(
        () => svc.updateBinding('sess-1', badBody),
        (err) => err?.statusCode === 400 && err?.code === 'INVALID_PARAMS'
      );
      assert.equal(svc.getProjection('sess-1').rev, 1);
      assert.equal(svc.getProjection('sess-1').boundIssue, null);
    }

    // Canonical payloads bind, start timer, and unbind cleanly
    const bound = await svc.updateBinding('sess-1', { expectedRev: 1, boundIssueId: 101 });
    assert.equal(bound.rev, 2);
    assert.equal(bound.boundIssue?.id, 101);

    const started = await svc.updateBinding('sess-1', { expectedRev: 2, timerAction: 'start' });
    assert.equal(started.rev, 3);
    assert.equal(started.timer.running, true);

    const unbound = await svc.updateBinding('sess-1', { expectedRev: 3, boundIssueId: null });
    assert.equal(unbound.rev, 4);
    assert.equal(unbound.boundIssue, null);
    assert.equal(unbound.timer.running, false);
  });

  it('V28-02: RedmineIssueDrawer sends canonical boundIssueId/timerAction payloads, retries 409 on bind, and detects failed bind', async () => {
    const origFetch = globalThis.fetch;
    const putCalls = [];
    let currentProj = {
      rev: 1,
      boundIssue: null,
      timer: { running: false, accumulatedSec: 0, lastResumedAtMs: null, serverNowMs: Date.now() },
    };
    let nextPutMode = 'conflict-then-ok';

    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const method = String(opts.method || 'GET').toUpperCase();
      if (u.includes('/bootstrap')) {
        return makeFakeResponse(200, { configured: true, activities: [], capabilities: { timeTracking: true } });
      }
      if (u.includes('/issues?') || u.endsWith('/issues')) {
        return makeFakeResponse(200, { issues: [{ id: 42, subject: 'Demo issue #42' }] });
      }
      if (u.includes('/issues/42')) {
        return makeFakeResponse(200, {
          issue: {
            id: 42,
            projectId: 13,
            subject: 'Demo issue #42',
            tracker: { id: 1, name: 'Task' },
            status: { id: 2, name: 'In Progress', displayLabelZh: '进行中' },
            relations: [],
            customFields: {},
          },
          allowedStatuses: [],
        });
      }
      if (u.includes('/sessions/s-bind/binding') && method === 'GET') {
        return makeFakeResponse(200, { projection: currentProj });
      }
      if (u.includes('/sessions/s-bind/binding') && method === 'PUT') {
        const body = JSON.parse(opts.body);
        putCalls.push(body);
        if (nextPutMode === 'conflict-then-ok') {
          nextPutMode = 'normal';
          currentProj = { ...currentProj, rev: 2 };
          return makeFakeResponse(409, { code: 'STALE_PROJECTION_REV', projection: currentProj });
        }
        if (nextPutMode === 'silent-null') {
          nextPutMode = 'normal';
          return makeFakeResponse(200, { projection: { ...currentProj, rev: currentProj.rev + 1, boundIssue: null } });
        }
        if (nextPutMode === 'timer-conflict') {
          nextPutMode = 'normal';
          currentProj = {
            ...currentProj,
            rev: currentProj.rev + 1,
            timer: { ...currentProj.timer, running: true },
          };
          return makeFakeResponse(409, { code: 'STALE_PROJECTION_REV', projection: currentProj });
        }
        if ('boundIssueId' in body) {
          currentProj = {
            ...currentProj,
            rev: currentProj.rev + 1,
            boundIssue: body.boundIssueId
              ? { id: body.boundIssueId, projectId: 13, subject: `Issue #${body.boundIssueId}`, statusLabelZh: '进行中' }
              : null,
          };
        }
        if (body.timerAction === 'start') {
          currentProj = { ...currentProj, rev: currentProj.rev + 1, timer: { ...currentProj.timer, running: true } };
        }
        if (body.timerAction === 'pause') {
          currentProj = { ...currentProj, rev: currentProj.rev + 1, timer: { ...currentProj.timer, running: false } };
        }
        return makeFakeResponse(200, { projection: currentProj });
      }
      return makeFakeResponse(200, {});
    };

    const harness = createMiniReactHarness();
    try {
      const DrawerSections = makeDrawerSections(harness.React);
      const RedmineIssueDrawer = makeRightSidebarDrawer(harness.React, { DrawerSections });
      const store = createSessionIssueStore();
      const configBridge = createConfigBridge();

      const props = {
        ctx: {},
        sessionId: 's-bind',
        configBridge,
        sessionIssueStore: store,
        onOpenForgeMr: () => {},
        onOpenForgeChanges: () => {},
        onOpenInWorkbench: () => {},
        onOpenSettings: () => {},
      };

      harness.render(RedmineIssueDrawer, props);
      await new Promise((r) => setTimeout(r, 15));
      harness.rerender();

      // Open picker
      const openPickerBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('绑定单据'))[0];
      assert.ok(openPickerBtn, 'should render 绑定单据 button');
      await openPickerBtn.props.onClick();
      harness.rerender();

      // Click issue #42 — triggers 409 conflict then automatic single retry with fresh rev=2
      const opt42 = harness.findAll((n) => n.props?.role === 'option' && harness.textOf(n).includes('#42'))[0];
      assert.ok(opt42, 'should render issue #42 option in picker');
      await opt42.props.onClick();
      harness.rerender();

      assert.equal(putCalls.length, 2, 'should retry once on 409 STALE_PROJECTION_REV');
      assert.deepEqual(putCalls[0], { boundIssueId: 42, expectedRev: 1 });
      assert.deepEqual(putCalls[1], { boundIssueId: 42, expectedRev: 2 });
      assert.equal('action' in putCalls[0], false, 'must never send legacy action field');
      assert.equal(store.getEntry('s-bind').projection.boundIssue?.id, 42);
      assert.ok(
        harness.findAll((n) => n.props?.role === 'status' && harness.textOf(n).includes('已绑定单据 #42')).length > 0
      );

      // Let loadIssueAndMrs(42) finish so detail renders the timer button in DrawerHeader
      await new Promise((r) => setTimeout(r, 15));
      harness.rerender();

      // Toggle timer with 409 conflict -> MUST NOT blindly retry stale toggle intent
      nextPutMode = 'timer-conflict';
      const timerBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('计时 '))[0];
      assert.ok(timerBtn, 'should render 计时 button when bound');
      await timerBtn.props.onClick();
      harness.rerender();
      assert.equal(putCalls.length, 3, 'timer toggle must NOT blindly retry stale intent on 409');
      assert.deepEqual(putCalls[2], { timerAction: 'start', expectedRev: 3 });

      // Unbind sends { boundIssueId: null, expectedRev }
      const unbindBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('解绑'))[0];
      assert.ok(unbindBtn, 'should render 解绑 button');
      await unbindBtn.props.onClick();
      harness.rerender();
      assert.deepEqual(putCalls[3], { boundIssueId: null, expectedRev: 4 });
      assert.equal(store.getEntry('s-bind').projection.boundIssue, null);

      // If backend returns 200 without binding the issue, drawer MUST report failure (never fake success)
      nextPutMode = 'silent-null';
      const openAgain = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('绑定单据'))[0];
      await openAgain.props.onClick();
      harness.rerender();
      const opt42Again = harness.findAll((n) => n.props?.role === 'option' && harness.textOf(n).includes('#42'))[0];
      await opt42Again.props.onClick();
      harness.rerender();
      assert.ok(
        harness.findAll((n) => n.props?.role === 'status' && harness.textOf(n).includes('未生效')).length > 0,
        'must surface un-applied bind error instead of fake success'
      );
    } finally {
      harness.dispose();
      globalThis.fetch = origFetch;
    }
  });

  it('V28-03: DSH 0.3.x settingsScope connects at priority 2, disposes cleanly, and Profile card imports bare/wrapped JSON + detects silent rejection', async () => {
    // Part A: verify settingsScope binding, priority precedence over configForms, and scope.dispose()
    const injectHandlers = new Map();
    const effectCleanups = [];
    const fakeCtx = {
      locale: {
        register: () => () => {},
        bind: () => (k) => k,
      },
      slots: {
        register: () => () => {},
        inject: () => () => {},
      },
      layout: {
        selectPanel: () => {},
      },
      inject(deps, cb) {
        injectHandlers.set(deps.join(','), cb);
      },
      slot() {},
      effect(fn) {
        const c = fn();
        if (typeof c === 'function') effectCleanups.push(c);
      },
    };
    const plugin = makeClientPlugin({
      createElement: () => null,
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
      useEffect: () => {},
      useRef: (v) => ({ current: v }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useSyncExternalStore: (_s, g) => g(),
    });
    try {
      plugin.apply(fakeCtx);
      assert.ok(injectHandlers.has('settingsScope'), 'client plugin must inject DSH 0.3.x settingsScope');

      let scopeDisposed = false;
      let boundSpec = null;
      const scopeListeners = new Set();
      let scopeSnap = { status: 'ready', value: { baseUrl: 'https://r.example.com/' }, revision: 1, writable: true };
      const fakeScope = {
        getSnapshot: () => scopeSnap,
        subscribe: (fn) => {
          scopeListeners.add(fn);
          return () => scopeListeners.delete(fn);
        },
        mutate: async () => {},
        dispose: () => {
          scopeDisposed = true;
        },
      };
      const scopeCleanups = [];
      injectHandlers.get('settingsScope')({
        settingsScope: {
          bind(spec) {
            boundSpec = spec;
            return fakeScope;
          },
        },
        effect(fn) {
          const c = fn();
          if (typeof c === 'function') scopeCleanups.push(c);
        },
      });
      assert.equal(boundSpec.namespace, 'dsh-redmine');
      assert.deepEqual(boundSpec.decode({ baseUrl: 'x' }), { baseUrl: 'x' });
      assert.deepEqual(boundSpec.decode(null), {});
      for (const c of scopeCleanups) c();
      assert.equal(scopeDisposed, true, 'settingsScope effect cleanup MUST call scope.dispose()');
    } finally {
      for (const c of effectCleanups) c();
    }

    // Part B: configBridge priority + applyOps atomic wire formatting
    const bridge = createConfigBridge();
    const legacySetCalls = [];
    const mutateCalls = [];
    const legacyForm = {
      getSnapshot: () => ({ status: 'ready', value: { source: 'legacy' }, writable: true }),
      set: async (k, v) => legacySetCalls.push([k, v]),
    };
    const scope2Listeners = new Set();
    let scope2Snap = { status: 'ready', value: { schemaVersion: 2, profile: null }, revision: 1, writable: true };
    let rejectNextMutate = false;
    const scope2Form = {
      getSnapshot: () => scope2Snap,
      subscribe: (fn) => {
        scope2Listeners.add(fn);
        return () => scope2Listeners.delete(fn);
      },
      mutate: async (ops) => {
        mutateCalls.push(ops);
        if (rejectNextMutate) {
          // Simulate DSH SettingsScopeController.mutate() silent recover() on server rejection
          rejectNextMutate = false;
          for (const fn of scope2Listeners) fn();
          return;
        }
        const nextVal = { ...scope2Snap.value };
        for (const op of ops) {
          if (op.op === 'set') nextVal[op.path[0]] = op.value;
          if (op.op === 'unset') delete nextVal[op.path[0]];
        }
        scope2Snap = { ...scope2Snap, value: nextVal, revision: scope2Snap.revision + 1 };
        for (const fn of scope2Listeners) fn();
      },
    };

    bridge.connect(scope2Form, { priority: 2 });
    bridge.connect(legacyForm, { priority: 1 });
    assert.equal(bridge.getForm(), scope2Form, 'priority-2 settingsScope must not be overwritten by priority-1 configForms');

    await bridge.applyOps([{ op: 'unset', path: ['profile'], fallback: null }]);
    assert.deepEqual(mutateCalls[0], [{ op: 'unset', path: ['profile'] }], 'applyOps must strip fallback from wire mutate ops');
    assert.equal(legacySetCalls.length, 0);

    // Part C: SettingsProfileCard accepts wrapped `{ suggestedProfile }`, auto-expands on `initialFocus='profile'`,
    // and detects silent host validation rejection when overwriting an existing v2 profile.
    const origFetch = globalThis.fetch;
    let currentServerProfile = { source: 'builtin-default', profile: { schemaVersion: 2, name: 'Standard Redmine' } };
    globalThis.fetch = async (url) => {
      if (String(url).includes('/profile')) {
        return makeFakeResponse(200, currentServerProfile);
      }
      return makeFakeResponse(200, {});
    };

    const harness = createMiniReactHarness();
    try {
      const SettingsProfileCard = makeSettingsProfileCard(harness.React);
      const t = (k) => k;
      harness.render(SettingsProfileCard, {
        configBridge: bridge,
        writable: true,
        t,
        initialFocus: 'profile',
        onProfileChanged: () => {},
      });
      await new Promise((r) => setTimeout(r, 10));
      harness.rerender();

      const ta = harness.findAll((n) => n.type === 'textarea')[0];
      assert.ok(ta, 'initialFocus="profile" must auto-expand import textarea');

      // Paste full probe report wrapper `{ probeVersion, suggestedProfile: { schemaVersion: 2, ... } }`
      const wrappedPayload = JSON.stringify({
        probeVersion: '1.0',
        suggestedProfile: {
          schemaVersion: 2,
          name: 'team-wrapped',
          instanceBaseUrl: 'https://redmine.example.com/',
          fieldMapping: { branchFieldId: 56 },
        },
      });
      ta.props.onChange({ target: { value: wrappedPayload } });
      harness.rerender();

      currentServerProfile = {
        source: 'custom',
        profile: { schemaVersion: 2, name: 'team-wrapped', instanceBaseUrl: 'https://redmine.example.com/' },
      };
      const submitBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('校验并导入'))[0];
      await submitBtn.props.onClick();
      harness.rerender();

      assert.equal(scope2Snap.value.profile?.name, 'team-wrapped');
      assert.ok(
        harness.findAll((n) => n.props?.role === 'status' && harness.textOf(n).includes('team-wrapped')).length > 0
      );

      // Now simulate silent host validation rejection when importing a DIFFERENT invalid profile over existing v2 profile
      const expandBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n) === 'profileImport')[0];
      expandBtn.props.onClick();
      harness.rerender();
      const ta2 = harness.findAll((n) => n.type === 'textarea')[0];
      ta2.props.onChange({
        target: {
          value: JSON.stringify({
            schemaVersion: 2,
            name: 'broken-overwrite',
            fieldMapping: { branchFieldId: 'not-a-number' },
          }),
        },
      });
      harness.rerender();
      rejectNextMutate = true;
      const submitBtn2 = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('校验并导入'))[0];
      await submitBtn2.props.onClick();
      harness.rerender();

      assert.ok(
        harness.findAll((n) => n.props?.role === 'status' && harness.textOf(n).includes('导入未生效')).length > 0,
        'must detect silent SettingsScopeController rejection when overwriting an existing v2 profile'
      );
    } finally {
      harness.dispose();
      globalThis.fetch = origFetch;
    }
  });

  it('V28-04: openSettingsSection safely avoids raw Cordis ctx.settings access and forwards focus="profile" from workbench clicks', async () => {
    const selectedPanels = [];
    const cordisLikeCtx = new Proxy(
      {
        get(serviceName) {
          return serviceName === 'layout'
            ? { selectPanel: (id) => selectedPanels.push(id) }
            : undefined;
        },
        layout: { selectPanel: (id) => selectedPanels.push(id) },
      },
      {
        get(target, prop) {
          if (prop === 'settings') {
            throw new Error('Cordis v4 uninjected property access: settings');
          }
          return target[prop];
        },
      }
    );

    const store = createSessionIssueStore();
    const nav = createForgeNavigationActions({
      ctx: cordisLikeCtx,
      sidebarRightRef: { service: null, tabs: null },
      sessionIssueStore: store,
    });

    assert.doesNotThrow(() => nav.openSettingsSection({ focus: 'profile' }));
    assert.equal(store.getPendingSettingsFocus(), 'profile');
    assert.deepEqual(selectedPanels, ['dsh-redmine']);

    store.clearPendingSettingsFocus();
    assert.equal(store.getPendingSettingsFocus(), null);

    // Workbench click handler forwards data-settings-focus="profile" to wb.onOpenSettings({ focus })
    const forwarded = [];
    const fakeWb = {
      mountEl: { contains: () => true },
      onOpenSettings: (opts) => forwarded.push(opts),
    };
    const fakeBtn = {
      getAttribute: (attr) =>
        attr === 'data-action' ? 'open-redmine-settings' : attr === 'data-settings-focus' ? 'profile' : null,
    };
    await handleWorkbenchDelegatedClick(fakeWb, {
      target: {
        closest: (sel) => (sel === '[data-action]' ? fakeBtn : null),
      },
    });
    assert.deepEqual(forwarded, [{ focus: 'profile' }]);
  });

  it('V28-05: RedmineCompanionBar.syncExternalProjection reflects drawer mutations without re-emitting onProjectionChange or regressing rev', () => {
    const mountEl = {
      innerHTML: '',
      querySelector: () => null,
    };
    const emitted = [];
    const bar = new RedmineCompanionBar({
      mountEl,
      apiClient: { getSessionBranchRecommend: async () => null },
      sessionId: 's-sync',
      onProjectionChange: (p) => emitted.push(p),
    });

    bar.syncExternalProjection({
      rev: 2,
      boundIssue: {
        id: 88,
        trackerName: 'Bug',
        statusLabelZh: '进行中',
        subject: 'Synced from drawer',
        timeTracking: false,
      },
      timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() },
    });

    assert.equal(emitted.length, 0, 'syncExternalProjection must not emit onProjectionChange');
    assert.equal(bar.projection?.boundIssue?.id, 88);
    assert.equal(bar.timeTrackingEnabled, false);
    assert.match(mountEl.innerHTML, /#88/);

    // Stale lower rev MUST be ignored
    bar.syncExternalProjection({
      rev: 1,
      boundIssue: null,
      timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() },
    });
    assert.equal(bar.projection?.boundIssue?.id, 88, 'must ignore stale rev < current rev');

    // Newer rev unbinding clears bar without emitting feedback loop
    bar.syncExternalProjection({
      rev: 3,
      boundIssue: null,
      timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() },
    });
    assert.equal(emitted.length, 0);
    assert.equal(bar.projection?.boundIssue, null);
    assert.match(mountEl.innerHTML, /未绑定任务/);
    bar.dispose();
  });

  it('V28-06 (Review P0/P1): configBridge availability fallback, mutate()===false propagation, same-name Profile overwrite rejection, and ContextCard rejection', async () => {
    const bridge = createConfigBridge();

    // Unavailable priority-2 scope MUST NOT shadow a ready priority-1 configForms controller
    const unavailListeners = new Set();
    let unavailSnap = { status: 'unavailable', value: {}, writable: false };
    const unavailScope = {
      getSnapshot: () => unavailSnap,
      subscribe: (fn) => {
        unavailListeners.add(fn);
        return () => unavailListeners.delete(fn);
      },
      mutate: async () => false,
    };
    const readyListeners = new Set();
    let readySnap = {
      status: 'ready',
      value: {
        schemaVersion: 2,
        profile: {
          schemaVersion: 2,
          name: 'team-x',
          instanceBaseUrl: 'https://redmine.example.com/',
          fieldMapping: { branchFieldId: 56 },
        },
      },
      revision: 3,
      writable: true,
    };
    let nextMutateResult = true;
    const readyForm = {
      getSnapshot: () => readySnap,
      subscribe: (fn) => {
        readyListeners.add(fn);
        return () => readyListeners.delete(fn);
      },
      mutate: async (ops) => {
        if (nextMutateResult === false) return false;
        if (nextMutateResult === 'silent-recover') {
          for (const fn of readyListeners) fn();
          return undefined;
        }
        const nextVal = { ...readySnap.value };
        for (const op of ops) {
          if (op.op === 'set') nextVal[op.path[0]] = op.value;
          if (op.op === 'unset') delete nextVal[op.path[0]];
        }
        readySnap = { ...readySnap, value: nextVal, revision: readySnap.revision + 1 };
        for (const fn of readyListeners) fn();
        return true;
      },
    };

    const disconnectScope = bridge.connect(unavailScope, { priority: 2 });
    const disconnectReady = bridge.connect(readyForm, { priority: 1 });
    assert.equal(bridge.getForm(), readyForm, 'ready priority-1 configForms must win over unavailable priority-2 scope');

    // If scope becomes ready, priority-2 wins; disconnecting scope falls back cleanly to readyForm
    unavailSnap = { status: 'ready', value: { fromScope: true }, revision: 1, writable: true };
    for (const fn of unavailListeners) fn();
    assert.equal(bridge.getForm(), unavailScope);
    disconnectScope();
    assert.equal(bridge.getForm(), readyForm, 'disconnecting priority-2 form must fall back to remaining connected form');

    // applyOps propagates false return from 0.3.0-rc.4 ConfigFormController.mutate()
    nextMutateResult = false;
    const okFalse = await bridge.applyOps([{ op: 'set', path: ['theme'], value: 'dark' }]);
    assert.equal(okFalse, false, 'applyOps must propagate boolean false from form.mutate()');

    // Same-name & same-instanceBaseUrl overwrite rejected silently (silent-recover) MUST NOT report success or clear draft
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/profile')) {
        return makeFakeResponse(200, {
          source: 'custom',
          profile: { schemaVersion: 2, name: 'team-x', instanceBaseUrl: 'https://redmine.example.com/' },
        });
      }
      return makeFakeResponse(200, {});
    };

    const harness = createMiniReactHarness();
    let profileChangedCount = 0;
    try {
      const SettingsProfileCard = makeSettingsProfileCard(harness.React);
      harness.render(SettingsProfileCard, {
        configBridge: bridge,
        writable: true,
        t: (k) => k,
        initialFocus: 'profile',
        focusNonce: 1,
        onProfileChanged: () => {
          profileChangedCount += 1;
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      harness.rerender();

      const ta = harness.findAll((n) => n.type === 'textarea')[0];
      const badSameNameJson = JSON.stringify({
        schemaVersion: 2,
        name: 'team-x',
        instanceBaseUrl: 'https://redmine.example.com/',
        fieldMapping: { branchFieldId: 'invalid-string' },
      });
      ta.props.onChange({ target: { value: badSameNameJson } });
      harness.rerender();

      const revBefore = bridge.getSaveRevision();
      nextMutateResult = 'silent-recover';
      const submitBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n).includes('校验并导入'))[0];
      await submitBtn.props.onClick();
      harness.rerender();

      assert.equal(bridge.getSaveRevision(), revBefore, 'must NOT call notifySaved() when overwrite is silently rejected');
      assert.equal(profileChangedCount, 0, 'must NOT call onProfileChanged() on rejected overwrite');
      assert.ok(
        harness.findAll((n) => n.type === 'textarea' && n.props.value === badSameNameJson).length > 0,
        'must preserve user textarea draft when overwrite is rejected'
      );
      assert.ok(
        harness.findAll((n) => n.props?.role === 'status' && harness.textOf(n).includes('导入未生效')).length > 0
      );

      // Reset rejected (`mutate() === false`) MUST surface error and NOT call notifySaved
      nextMutateResult = false;
      const resetBtn = harness.findAll((n) => n.type === 'button' && harness.textOf(n) === 'profileReset')[0];
      assert.ok(resetBtn, 'should render profileReset button for custom profile');
      await resetBtn.props.onClick();
      harness.rerender();
      assert.equal(bridge.getSaveRevision(), revBefore, 'rejected reset must not call notifySaved');
      assert.ok(
        harness.findAll((n) => n.props?.role === 'status' && harness.textOf(n).includes('重置未生效')).length > 0
      );
    } finally {
      harness.dispose();
    }

    // SettingsContextCard detects silent rejection when field remains undefined
    const ctxHarness = createMiniReactHarness();
    try {
      const SettingsContextCard = makeSettingsContextCard(ctxHarness.React);
      ctxHarness.render(SettingsContextCard, { configBridge: bridge, writable: true });
      nextMutateResult = 'silent-recover';
      const cb = ctxHarness.findAll((n) => n.type === 'input' && n.props.type === 'checkbox')[0];
      await cb.props.onChange({ target: { checked: false } });
      ctxHarness.rerender();
      assert.ok(
        ctxHarness.findAll((n) => n.props?.role === 'status' && ctxHarness.textOf(n).includes('未生效')).length > 0,
        'SettingsContextCard must detect silent rejection when persisted key stays undefined'
      );
    } finally {
      ctxHarness.dispose();
      disconnectReady();
      globalThis.fetch = origFetch;
    }
  });

  it('V28-07 (Review P1/P2): monotonic store rev, status sync + unbind timeTracking restore in CompanionBar, DrawerIssuePicker >20 direct bind, and mutually exclusive intents', () => {
    const store = createSessionIssueStore();
    store.setProjection('s1', {
      rev: 3,
      boundIssue: { id: 50, trackerName: 'Task', statusName: 'In Progress', statusLabelZh: '进行中', subject: 'T', timeTracking: false },
      timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() },
    });
    // Older rev=2 MUST NOT overwrite rev=3
    store.setProjection('s1', {
      rev: 2,
      boundIssue: null,
      timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() },
    });
    assert.equal(store.getEntry('s1').projection.rev, 3);
    assert.equal(store.getEntry('s1').projection.boundIssue?.id, 50);

    // syncBoundIssueStatus updates BOTH statusName and statusLabelZh, and CompanionBar renders the new status
    store.syncBoundIssueStatus('s1', 50, '已解决');
    assert.equal(store.getEntry('s1').projection.boundIssue.statusLabelZh, '已解决');

    const mountEl = { innerHTML: '', querySelector: () => null };
    const bar = new RedmineCompanionBar({
      mountEl,
      apiClient: { getSessionBranchRecommend: async () => null },
      sessionId: 's1',
    });
    bar.syncExternalProjection({
      rev: 3,
      boundIssue: { id: 50, trackerName: 'Task', statusName: 'In Progress', statusLabelZh: '进行中', subject: 'T', timeTracking: false },
      timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() },
    });
    assert.match(mountEl.innerHTML, /进行中/);
    assert.equal(bar.timeTrackingEnabled, false);

    // Same rev=3 with updated statusLabelZh MUST re-render CompanionBar!
    bar.syncExternalProjection(store.getEntry('s1').projection);
    assert.match(mountEl.innerHTML, /已解决/);

    // External unbind with fallbackTimeTracking: true restores timeTrackingEnabled
    bar.syncExternalProjection(
      { rev: 4, boundIssue: null, timer: { running: false, accumulatedSec: 0, serverNowMs: Date.now() } },
      { fallbackTimeTracking: true }
    );
    assert.equal(bar.timeTrackingEnabled, true);
    bar.dispose();

    // Mutually exclusive pending intents & monotonic nonce
    store.requestOpenSettings('profile');
    const r1 = store.getPendingSettingsRequest();
    assert.equal(r1.focus, 'profile');
    store.requestOpenSettings('profile');
    const r2 = store.getPendingSettingsRequest();
    assert.ok(r2.nonce > r1.nonce, 're-requesting same focus must advance nonce');
    store.requestOpenInWorkbench(99);
    assert.equal(store.getPendingSettingsFocus(), null, 'requestOpenInWorkbench must clear pendingSettingsFocus');
    assert.equal(store.getWorkbenchTargetIssueId(), 99);
    store.requestOpenSettings('general');
    assert.equal(store.getWorkbenchTargetIssueId(), null, 'requestOpenSettings must clear workbenchTargetIssueId');

    // DrawerIssuePicker shows direct bind when #12 sits past index 19 of filteredPicker
    const harness = createMiniReactHarness();
    try {
      const { DrawerIssuePicker } = makeDrawerSections(harness.React);
      const many = Array.from({ length: 22 }, (_, i) => ({
        id: i === 21 ? 12 : 1200 + i,
        subject: `Issue ${i}`,
      }));
      harness.render(DrawerIssuePicker, {
        pickerQuery: '12',
        onPickerQueryChange: () => {},
        pickerLoading: false,
        filteredPicker: many,
        targetIssueId: null,
        submitting: false,
        onSelectIssue: () => {},
      });
      const directBtn = harness.findAll((n) => n.props?.role === 'option' && harness.textOf(n).includes('直接绑定单据 #12'))[0];
      assert.ok(directBtn, 'must show direct bind option when #12 is outside the first 20 visible items');
    } finally {
      harness.dispose();
    }
  });

  it('V28-08 (Re-review P0/P1): Conversation mainActive=false keeps embedded Settings open, window capture Escape beats OverlayStackController, and mutateBinding recovers from host-restart rev reset', async () => {
    // Part A: mutateBinding force-updates store on 409 when host restarts and resets rev (5 -> 1 -> 2)
    const origFetch = globalThis.fetch;
    const putBodies = [];
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes('/sessions/s-restart/binding') && String(opts.method || 'GET').toUpperCase() === 'PUT') {
        const body = JSON.parse(opts.body);
        putBodies.push(body);
        if (body.expectedRev === 5) {
          return makeFakeResponse(409, {
            code: 'STALE_PROJECTION_REV',
            projection: { rev: 1, boundIssue: null, timer: { running: false, accumulatedSec: 0 } },
          });
        }
        return makeFakeResponse(200, {
          projection: {
            rev: 2,
            boundIssue: { id: body.boundIssueId, subject: 'Rebound after restart', statusLabelZh: '进行中' },
            timer: { running: false, accumulatedSec: 0 },
          },
        });
      }
      return makeFakeResponse(200, {});
    };
    try {
      const store = createSessionIssueStore();
      store.setProjection('s-restart', {
        rev: 5,
        boundIssue: { id: 9, subject: 'Before restart', statusLabelZh: '进行中' },
        timer: { running: false, accumulatedSec: 0 },
      });
      const res = await store.mutateBinding('s-restart', { boundIssueId: 77 }, { retryOnConflict: true });
      assert.deepEqual(putBodies, [
        { boundIssueId: 77, expectedRev: 5 },
        { boundIssueId: 77, expectedRev: 1 },
      ]);
      assert.equal(res.projection.rev, 2);
      assert.equal(store.getEntry('s-restart').projection.rev, 2, 'authoritative 409+PUT response must override pre-restart rev=5');
      assert.equal(store.getEntry('s-restart').projection.boundIssue?.id, 77);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Part B: Conversation EmbeddedWorkbench (mainActive: false) keeps settingsView open and registers capture Escape on window
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const winListeners = [];
    globalThis.window = {
      addEventListener(type, fn, capture) {
        winListeners.push({ type, fn, capture: Boolean(capture) });
      },
      removeEventListener(type, fn, capture) {
        const idx = winListeners.findIndex((x) => x.type === type && x.fn === fn && x.capture === Boolean(capture));
        if (idx >= 0) winListeners.splice(idx, 1);
      },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
    globalThis.document = {
      documentElement: { getAttribute: () => null, classList: { contains: () => false } },
      body: { getAttribute: () => null, classList: { contains: () => false } },
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const harness = createMiniReactHarness();
    try {
      const EmbeddedWorkbench = makeEmbeddedWorkbench(harness.React, {});
      let openedWithFocus = null;
      const StubSettingsPanel = ({ initialFocus }) => {
        openedWithFocus = initialFocus;
        return harness.React.createElement('div', { 'data-role': 'stub-settings' }, `focus:${initialFocus}`);
      };
      const store = createSessionIssueStore();
      const configBridge = createConfigBridge();
      const props = {
        ctx: { layout: { selectPanel: () => {} } },
        sessionId: 'conv-1',
        mainActive: false,
        configBridge,
        sessionIssueStore: store,
        SettingsPanel: StubSettingsPanel,
        t: (k) => k,
      };
      harness.render(EmbeddedWorkbench, props);

      // Simulate user clicking "前往导入 Profile" inside Conversation tab (mainActive is always false)
      // Trigger open via sessionIssueStore? No, in Conversation view workbench calls handleOpenSettings -> verify directly via mainActive transition:
      // Test mainActive=false -> settings stays mounted; mainActive true -> false closes settings.
      store.requestOpenSettings('profile');
      harness.rerender({ ...props, mainActive: true });
      harness.rerender({ ...props, mainActive: true });
      assert.equal(openedWithFocus, 'profile', 'settings overlay should open with profile focus');
      assert.ok(
        winListeners.some((l) => l.type === 'keydown' && l.capture === true),
        'settingsView Escape listener must register in capture phase on window (strictly before document capture)'
      );

      // Transition mainActive true -> false closes embedded settings
      harness.rerender({ ...props, mainActive: false });
      harness.rerender({ ...props, mainActive: false });
      assert.equal(
        harness.findAll((n) => n.props?.['data-role'] === 'embedded-settings-overlay').length,
        0,
        'leaving main panel (true -> false) must close settings overlay'
      );
    } finally {
      harness.dispose();
      globalThis.window = origWindow;
      globalThis.document = origDocument;
    }

    // Part C: Conversation EmbeddedWorkbench (mainActive=false continuously) keeps settingsView open when triggered from workbench
    const convHarness = createMiniReactHarness();
    const origWin2 = globalThis.window;
    const origDoc2 = globalThis.document;
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    };
    globalThis.document = {
      documentElement: { getAttribute: () => null, classList: { contains: () => false } },
      body: { getAttribute: () => null, classList: { contains: () => false } },
      querySelectorAll: () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const origFetch2 = globalThis.fetch;
    globalThis.fetch = async () => makeFakeResponse(200, { configured: false, onboarding: { showProfileUpgradeBanner: true } });
    try {
      const EmbeddedWorkbench = makeEmbeddedWorkbench(convHarness.React, {});
      let renderedInConv = false;
      const StubSettings = ({ initialFocus }) => {
        renderedInConv = initialFocus === 'profile';
        return convHarness.React.createElement('div', { 'data-role': 'conv-settings' }, initialFocus);
      };
      const fakeListeners = new Map();
      const fakeMount = {
        innerHTML: '',
        contains: () => true,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener(ev, fn) {
          fakeListeners.set(ev, fn);
        },
        removeEventListener: () => {},
        setAttribute: () => {},
      };
      const convProps = {
        ctx: { layout: { selectPanel: () => {} } },
        sessionId: 'conv-only',
        mainActive: false,
        configBridge: createConfigBridge(),
        sessionIssueStore: createSessionIssueStore(),
        SettingsPanel: StubSettings,
        t: (k) => k,
      };
      const firstTree = convHarness.render(EmbeddedWorkbench, convProps);
      // Attach ref to workbench mount container and re-render so RedmineWorkbenchView mounts with handleOpenSettings
      const divWithRef = convHarness.findAll((n) => n.type === 'div' && n.props?.ref && n.props?.style?.flexDirection === 'column')[0];
      assert.ok(divWithRef?.props?.ref, 'should find workbench mount ref');
      divWithRef.props.ref.current = fakeMount;
      convHarness.rerender(convProps);
      const clickHandler = fakeListeners.get('click');
      assert.equal(typeof clickHandler, 'function', 'RedmineWorkbenchView should attach delegated click listener');
      const fakeBtn = {
        getAttribute: (a) => (a === 'data-action' ? 'open-redmine-settings' : a === 'data-settings-focus' ? 'profile' : null),
      };
      await clickHandler({ target: { closest: (s) => (s === '[data-action]' ? fakeBtn : null) } });
      // Re-render twice with mainActive STILL false (as in Conversation view) — settingsView MUST stay open!
      convHarness.rerender(convProps);
      convHarness.rerender(convProps);
      assert.equal(renderedInConv, true, 'Conversation tab (mainActive=false) must keep embedded SettingsPanel open');
      assert.equal(
        convHarness.findAll((n) => n.props?.['data-role'] === 'embedded-settings-overlay').length,
        1
      );
      assert.ok(firstTree);
    } finally {
      convHarness.dispose();
      globalThis.window = origWin2;
      globalThis.document = origDoc2;
      globalThis.fetch = origFetch2;
    }

    // Part D: `extractPlainBaseConfig` unwraps Volatile cells, omits empty `textFormatting: ''`, and is structuredClone-safe
    const volatileLikeRaw = {
      schemaVersion: { get: () => 2 },
      baseUrl: { get: () => 'https://redmine.example.com/' },
      textFormatting: { get: () => '' },
      apiKey: { get: () => '' },
    };
    const plainBase = extractPlainBaseConfig(volatileLikeRaw);
    assert.doesNotThrow(() => structuredClone(plainBase));
    assert.equal(plainBase.baseUrl, 'https://redmine.example.com/');
    assert.equal('textFormatting' in plainBase, false, 'empty textFormatting must be stripped so Schemastery union default applies');
    assert.deepEqual(extractPlainBaseConfig({}), {});

    // Host `apply()` passes `ctx` (not `ctx.fiber`) and plainBaseEntry to `installSection`
    let capturedInstall = null;
    const fakeHostCtx = {
      fiber: { state: 'active' },
      inject(deps, cb) {
        if (deps.includes('settings')) {
          cb({
            settings: {
              installSection(owner, ns, schema, entry, hooks) {
                capturedInstall = { owner, ns, schema, entry, hooks };
                assert.doesNotThrow(() => structuredClone(entry), 'installSection base entry must be structuredClone-safe');
                assert.equal(owner, fakeHostCtx, 'installSection owner must be Cordis ctx, not ctx.fiber');
                assert.equal(owner.fiber.state, 'active');
                assert.equal('textFormatting' in entry, false);
              },
            },
            effect: () => {},
          });
        }
      },
      effect: () => {},
      on: () => () => {},
    };
    await applyHostPlugin(fakeHostCtx, volatileLikeRaw);
    if (capturedInstall) {
      assert.equal(capturedInstall.entry.baseUrl, 'https://redmine.example.com/');
    }
  });

  it('V28-09 (QA a11y): apply(ctx) mounts stylesheet in document.head and StyleSheet avoids inline style leakage', async () => {
    const headChildren = [];
    const fakeDoc = {
      head: {
        appendChild(el) {
          headChildren.push(el);
          return el;
        },
        querySelector(sel) {
          if (sel === 'style[data-dsh-redmine-styles="1"]') {
            return headChildren.find((el) => el.attrs?.['data-dsh-redmine-styles'] === '1') || null;
          }
          return null;
        },
      },
      createElement(tag) {
        const el = {
          tagName: tag.toUpperCase(),
          attrs: {},
          textContent: '',
          setAttribute(k, v) {
            this.attrs[k] = v;
          },
          remove() {
            const idx = headChildren.indexOf(el);
            if (idx >= 0) headChildren.splice(idx, 1);
          },
        };
        return el;
      },
    };

    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true });
    try {
      const { makeClientPlugin } = await import('../src/client-entry.js');
      const { makeClientUiPrimitives } = await import('../src/client/ui-primitives.js');
      const fakeReact = {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useSyncExternalStore: (_sub, get) => get(),
        useEffect: () => {},
      };
      const plugin = makeClientPlugin(fakeReact);
      const disposers = [];
      plugin.apply({
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
        },
        inject() {},
        locale: { register: () => () => {}, bind: () => (k) => k },
        layout: { selectPanel() {} },
        slots: { inject() {}, register() {} },
      });

      assert.equal(headChildren.length, 2, 'apply(ctx) mounts both badge and main stylesheets in document.head');
      const { StyleSheet } = makeClientUiPrimitives(fakeReact, '.rm-root{}');
      assert.equal(StyleSheet(), null, 'StyleSheet returns null when head stylesheet is already mounted');

      for (const dispose of disposers) dispose();
      assert.equal(headChildren.length, 0, 'dispose removes all head stylesheets cleanly');

      const fallback = StyleSheet();
      assert.equal(fallback?.type, 'style');
      assert.equal(fallback?.props?.['aria-hidden'], 'true');

      // Dynamic host theme subscription notifies listeners when document.documentElement or matchMedia toggles
      const { subscribeHostTheme } = await import('../src/client/constants.js');
      let observerCb = null;
      let disconnected = false;
      const origMO = globalThis.MutationObserver;
      const origWin = globalThis.window;
      let mediaListener = null;
      let mediaRemoved = false;
      globalThis.MutationObserver = class {
        constructor(cb) { observerCb = cb; }
        observe() {}
        disconnect() { disconnected = true; }
      };
      fakeDoc.documentElement = { getAttribute: () => 'light', classList: { contains: () => false } };
      globalThis.window = {
        matchMedia: () => ({
          matches: false,
          addEventListener: (_ev, fn) => { mediaListener = fn; },
          removeEventListener: (_ev, fn) => { if (fn === mediaListener) mediaRemoved = true; },
        }),
      };
      try {
        let ticks = 0;
        const unsub = subscribeHostTheme(() => { ticks += 1; });
        observerCb?.();
        mediaListener?.();
        assert.equal(ticks, 2, 'subscribeHostTheme reacts to both MutationObserver and matchMedia changes');
        unsub();
        assert.equal(disconnected, true);
        assert.equal(mediaRemoved, true);
      } finally {
        globalThis.MutationObserver = origMO;
        globalThis.window = origWin;
      }
    } finally {
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else delete globalThis.document;
    }
  });
});
