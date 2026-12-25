# Changelog

All notable changes to `dsh-redmine` will be documented in this file.

## [0.2.8] - 2026-12-25

### New features
- **Embedded In-Panel Settings & Direct JSON File Import (`src/client/embedded-workbench.js`, `src/client/settings-profile-card.js`)**:
  - Clicking **「前往导入 Profile」**, **「检查 Profile 设置」**, or **「配置 Profile」** from the Workbench banner or right-sidebar drawer now opens the plugin Settings panel inline inside the Redmine workbench with `"profile"` focus, auto-expanding and scrolling directly to the Profile import card (with Escape and **「返回 Redmine 工作台」** navigation).
  - Added local file picker (**「选择 JSON 文件」**) alongside paste import, accepting both bare `schemaVersion: 2` Profile JSON (`--emit-profile`) and full probe reports (`{ suggestedProfile: ... }`).
  - Added direct numeric issue-ID binding in `DrawerIssuePicker` (`#12345` or `12345`) when the target issue is not in the currently assigned list.

### Fixed bugs
- **Fixed "前往导入 Profile" click no-op and settings write-rejection handling on DSH `0.3.x` (`src/client-entry.js`, `src/client/config-bridge.js`, `src/client/forge-actions.js`, `src/client/settings-panel.js`, `src/client/settings-profile-card.js`, `src/index.js`)**:
  - **Symptom**: On DSH `0.3.x` Desktop/Web (`0.3.0-rc.4`), clicking **「前往导入 Profile」** had no visible effect because `SettingsRoot` holds dialog state privately and `ctx.layout.selectPanel('settings')` is a no-op; additionally, `ConfigFormController.mutate()` returns `false` (and `SettingsScopeController.mutate()` resolves after calling `recover()`) without throwing on server validation rejection.
  - **Fix**: Routed all Settings/Profile triggers into the embedded in-panel `SettingsPanel` (with capture-phase `Escape` handling isolated to the visible frame); added dual-host settings support (`configForms` on DSH `0.3.0-rc.4` + `settingsScope` with `installSection` & `scope.dispose()` cleanup, selecting the best available candidate by `ready > loading > unavailable` without shadowing); batched writes via atomic `configBridge.applyOps()` propagating `false` rejections; and verified post-write field/subset persistence across Profile import/reset, Settings save, Context card, and project selection.
- **Fixed right-sidebar drawer issue binding, unbinding, and timer toggle silently failing to persist (`src/client/right-sidebar-drawer.js`, `src/client/session-issue-store.js`, `src/projections.js`, `src/client/embedded-workbench.js`, `web/views/companion-bar.js`)**:
  - **Symptom**: Selecting an issue in the right-sidebar drawer closed the picker and displayed `"已绑定单据 #..."` without actually binding the issue; unbind and timer toggle similarly had no effect. The drawer sent `{ action: 'bind_issue', issueId }` / `{ action: 'unbind_issue' }` / `{ action: 'start_timer' | 'pause_timer' }` while `RedmineProjectionService.updateBinding()` expected `{ boundIssueId, timerAction }` and returned HTTP `200` on empty/unknown mutations.
  - **Fix**: Updated `RedmineIssueDrawer` + `sessionIssueStore.mutateBinding()` to send canonical `{ boundIssueId, expectedRev }`, `{ boundIssueId: null, expectedRev }`, and `{ timerAction, expectedRev }` payloads (fetching `projection.rev`, single-flight locking, gating local state on active `sessionId`, retrying once on `409` for bind/unbind only, and verifying `res.projection.boundIssue.id === numId`); hardened `RedmineProjectionService.updateBinding()` to reject empty mutations and invalid `timerAction` values with `400 INVALID_PARAMS`; added monotonic `rev` guards to `refresh()`/`setProjection()`; and synced drawer mutations (including status transitions and unbind `timeTracking` restoration) back into `RedmineCompanionBar.syncExternalProjection()`.

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`, `"dependencies": {}` preserved) and added `test/v028-profile-import-and-binding.test.js` (`V28-01`–`V28-08`) covering empty/invalid `timerAction` rejection, drawer bind/unbind/timer payloads & cross-session safety, dual `configForms` / `settingsScope` availability fallback & `mutate() === false` propagation, Host `installSection` plain base cloning, same-name Profile overwrite silent-rejection detection, `EmbeddedWorkbench` Conversation tab + window capture Escape isolation, and `CompanionBar.syncExternalProjection` status/rev/timeTracking sync.
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.8.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.7] - 2026-12-24

### New features
- **Strictly Read-Only Period Timesheet Reconciliation (`src/domain/period-reconcile.js`, `src/adapters/redmine-client.js`)**:
  - Added `GET /api/redmine/timesheet/reconcile` completely decoupled from `v0.2.6` write paths: resolves the authenticated numeric `user_id` via `GET /users/current.json`, passes explicit `user_id=<id>` to `/time_entries.json` (plus client-side user-ID defense-in-depth filtering), and auto-paginates beyond 100 entries (up to 2,000 entries, fail-closed `502 UPSTREAM_PAGINATION_OVERFLOW` on truncation).
  - Enforces strict calendar-date semantics (`shiftCalendarDate` / `computeWeekCalendarRange` in `src/constants.js`): uses configured IANA timezone only to determine "today" and pure Gregorian week boundaries (immune to DST `±86400_000ms` drift), and buckets Redmine `time_entry.spent_on` strictly by verbatim `YYYY-MM-DD` string with zero UTC-midnight timezone shift across `UTC-8` / `UTC+8`.
  - Supports configurable `dailyQuota.weekStartDay` (default Monday `1`, supports Sunday `0`..`6` in Config v2 & per-query override), configurable daily baseline hours, and multi-project mixed-hours aggregation by day (`days`), project (`byProject`), and issue (`byIssue`), automatically highlighting missing workdays (`漏填日`), under-quota days, overtime/weekend entries, excessive single entries (`> 12h`), and unlinked entries.
- **Read-Only Weekly Report Draft Export & Workbench Modal (`web/views/workbench/reconcile-modal.js`)**:
  - Added `GET /api/redmine/timesheet/report` supporting **Markdown**, **CSV** (RFC-4180 compliant with spreadsheet formula-injection neutralization), and **JSON** read-only drafts (with `?download=1` attachment delivery, `X-Content-Type-Options: nosniff`, and `Cache-Control: no-store`). Never mutates existing time entries or sends external reports.
  - Added the read-only **「周期对账」** modal in the Workbench toolbar with preset/custom date selection, Monday/Sunday week-start toggle, baseline override, anomaly banner, per-day/project/issue/draft tabs, clipboard copy, and local file download.

### Fixed bugs
- **Eliminated timezone off-by-one and DST boundary drift on `spent_on` period bucketing**:
  - **Symptom**: Parsing timezone-less Redmine `spent_on` strings as UTC midnight and converting to negative-offset timezones (e.g., `UTC-8`) or shifting dates by `86400_000ms` across DST boundaries could misalign weekly buckets by one day.
  - **Fix**: Implemented pure Gregorian UTC calendar date arithmetic (`shiftCalendarDate` / `computeWeekCalendarRange`) and verbatim `spent_on` string bucketing verified across `UTC-8`, `UTC+8`, and spring/fall DST transitions.

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`, `"dependencies": {}` preserved); added `test/v027-period-reconcile-report.test.js` (`V27-01`–`V27-06`) and extended `test/browser/workbench-e2e.mjs` to exercise all period reconciliation & report draft export controls.
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.7.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.6] - 2026-12-24

### New features
- **Per-session Local Git Branch Auto-Recommend Binding (`src/domain/branch-recommender.js`, `web/views/companion-bar.js`)**:
  - Added `GET /api/redmine/sessions/:sid/branch-recommend` reading the checked-out Git branch strictly from the calling session's `ctx.workingDirectory` (`execFile('git', ['-C', workspaceRoot, 'rev-parse', '--abbrev-ref', 'HEAD'])`, zero shell interpolation).
  - Combines generic `#<id>` / slug issue-ID matching with optional Profile `branchFieldId` matching: uses server-filtered `cf_<id>` queries when `filterable: true`, and falls back to a strictly bounded single-page scan (`assigned_to_id=me&status_id=open&limit=100`) when `filterable: false | 'unknown'` so sessions never trigger unbounded pagination.
  - Added a non-intrusive inline branch recommendation pill (`data-action="bind-recommended"` / `data-action="dismiss-recommend"`) to the unbound Companion Bar for one-click session binding.
- **Persistent 2-Step Safe Closeout Action Pack (`src/domain/closeout-ledger.js`, `src/domain/closeout-service.js`, `src/client/drawer-closeout-panel.js`)**:
  - Persists Step Execution Ledger records keyed by `(instanceBaseUrl, issueId, operationId)` to an independent local plugin state file (`<DSH_HOME || ~/.dsh>/dsh-redmine/closeout-ledger.json`, never written to declarative plugin `Config` or `cordis.patch.yml`), with `lstat` symlink/hardlink checks, `0o700`/`0o600` permissions, atomic `wx` + `fsync` + `rename` writes, TTL pruning, and manual cleanup (`GET`/`DELETE /api/redmine/closeout/ledger`).
  - Synthesizes editable closeout proposals (`POST /api/redmine/issues/:id/closeout/draft`) from linked MRs, local `.changes/` triage notes, and instance `textFormatting` rules with an explicit client pre-flight disclaimer.
  - Enforces mandatory human confirmation (`confirmed: true`) and client pre-flight checks (Profile `transitionRequiredFields` including `trackerIds`/`projectOverrides[]`, upstream `allowed_statuses`, `enabled_modules.time_tracking`, live `updated_on` CAS) while capturing immutable watermarks (`currentUserId`, `preStepUpdatedOn`, `preStepMaxTimeEntryId`, `preStepLastJournalId`).
  - Converges non-atomic writes to at most 2 steps (`POST /api/redmine/issues/:id/closeout/execute`):
    1. **Step 1 (optional when `hours > 0` & `time_tracking` enabled)**: `POST /time_entries.json` prior to closing; timeout resume reconciles by original committed tuple `(spentOn, userId, issueId, activityId, hours, normalizedComments)` AND `id > preStepMaxTimeEntryId` (safe across historical `spentOn`, cross-midnight resumes, and earlier same-day valid entries).
    2. **Step 2**: single atomic `PUT /issues/:id.json` (`status_id` + `custom_fields` + `notes`); timeout resume reconciles via `journal.id > preStepLastJournalId && journal.user.id === currentUserId` against normalized `notes` AND `journal.details` (covering both commented and note-less status/field updates); post-`204` read-back detects silently dropped readonly custom fields on closed statuses and warns explicitly.
  - No-hours closeouts degrade cleanly to a single atomic `PUT`. On Step-1 success + Step-2 failure (`422`/`409`), the durable ledger preserves `time_entry_id` across refreshes/hot-reloads so fixing parameters resumes Step 2 without duplicating hours; abandoning (`POST /api/redmine/closeout/:operationId/abandon`) explicitly surfaces `time_entry_id` and requires double confirmation (`compensateDeleteTimeEntry: true && confirmCompensationDelete: true`) before calling `DELETE /time_entries/:id.json`.

### Fixed bugs
- **Safe closeout abandon & orphan time-entry visibility**:
  - **Symptom**: Partial closeout failures or network timeouts between logging hours and updating an issue could leave untrackable duplicate time entries or silently orphaned hours.
  - **Fix**: Persisted watermarks before each network write, reconciled uncertain steps on resume or abandon before acting, and surfaced explicit double-confirmed compensation deletion or manual cleanup guidance for any created `time_entry_id`.

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`, `"dependencies": {}` preserved); added `test/v026-branch-recommend-closeout.test.js` and extended `test/browser/workbench-e2e.mjs` to exercise branch recommendation actions (`bind-recommended` / `dismiss-recommend`).
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.6.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.5] - 2026-12-24

### New features
- **Completed Read-Only Agent Toolset & Generalized Sub-Issue Creation (`src/tools.js`, `src/domain/guardrail-service.js`, `src/adapters/redmine-client.js`)**:
  - Added `redmine_search_issues` with strict two-path Redmine REST routing: direct `GET /issues.json` (`f[]=subject&op[subject]=~`) for structured or `matchScope: 'subject'` queries, and two-phase bounded full-text search (`matchScope: 'all'`) querying `/projects/:id/search.json?issues=1` or global `/search.json?issues=1` (`open_issues=1` for open filter, `<= 50` candidate cap with explicit `candidateWindowTruncated` reporting) followed by batch `GET /issues.json?issue_id=...` (`status_id=*` by default) and structured post-filters. Returns strictly concise sanitized summaries without full descriptions or journals.
  - Added `redmine_get_linked_mrs` reusing `RedmineForgeBridge` to return CI rollup, review decision, and unresolved discussion count summaries; degrades cleanly to a structured unavailable payload when Forge is disabled/unauthenticated/missing instead of throwing.
  - Added `redmine_triage_note` strictly bound to the calling session's live `ctx.workingDirectory` (`agent.session`), reusing `TriageNoteStore` symlink/hardlink/FIFO/realpath/size protections to produce a read-only structured summary and formatted comment draft without writing to Redmine.
  - Added generalized `redmine_create_subissue` supporting Profile `subissueTemplates` by `templateKey` or explicit `trackerId`; preserved `redmine_create_test_subissue` in `0.2.x` as a deprecated thin wrapper (`templateKey: "test"`).
- **Non-Blocking, KV-Cache-Friendly Safe Context Injection (`src/context-injector.js`, `src/untrusted-data.js`, `src/client/settings-context-card.js`)**:
  - Verified DSH `0.3.x` `ctx.systemPrompt.context(...)` (`RuntimeContextProjection`) as the primary turn-level append-only user-role snapshot seam (with per-session `ctx.systemPrompt.section` fallback), emitting zero duplicate messages on unchanged turns and never mutating the system prompt prefix or blocking on Redmine HTTP / `.changes/` filesystem I/O.
  - Added volatile config controls (`contextInjectionEnabled`, `contextInjectionMaxBytes` clamped to `512–2048` bytes UTF-8) and a Settings card so users can toggle or tune injection without restarting DSH.
  - Framed untrusted external Redmine fields in `<redmine_untrusted_data source="...">...</redmine_untrusted_data>` with control-character/bidi stripping, pseudo-closing-tag neutralization, and Unicode code-point safe truncation guaranteeing outer delimiters are never broken, accompanied by an honest soft-vs-hard trust-boundary notice.

### Fixed bugs
- **Per-session `workingDirectory` resolution for DSH `0.3.x` (`src/index.js`, `src/tools.js`)**:
  - **Symptom**: `resolveWorkspaceForAgent()` passed `agent` instead of `agent.session` to `ctx.workingDirectory.get()`, risking fallback to the default directory across concurrent worktree sessions.
  - **Fix**: `resolveWorkspaceForAgent()` now queries `workingDirectory.get(agent.session)` first (falling back to `agent` for custom hosts), and `RedmineToolBridge._extractTrustedSessionContext()` prioritizes live `workingDirectory` resolution over cached startup fields.

### Other changes and upgrade steps
- Extracted `DrawerHeader` from `src/client/right-sidebar-drawer.js` into `src/client/drawer-sections.js` (keeping every frontend module comfortably below the 800-line ceiling), rebuilt zero-dependency `client.js`, and added `test/v025-agent-tools-context.test.js`.
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.5.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.4] - 2026-12-24

### New features
- **Multi-project switching with strict `(instanceBaseUrl, projectId)` cache isolation**:
  - Upgraded all project-scoped caches in `RedmineClient` (`_projectMetaCache`, `_versionsCache`, `_sprintPoolCache`, `_inFlightPools`, `_issueByIdCache`) and activity digests to `(instanceBaseUrl, projectId)` composite keys, automatically wiping old instance buckets whenever normalized `baseUrl` changes.
  - Added `resolveProjectRef()` accepting numeric project IDs or string identifiers (normalized via `/projects.json`) without mutating shared default-project state.
  - Activated Profile `projectOverrides[]` resolution (`resolveProfileForProject` in `src/profile.js`): omitted `transitionRequiredFields` / `subissueTemplates` inherit top-level Profile rules while explicit `[]` disables them per project, applied strictly to each issue's own `issue.project.id` and per-project `bootstrap.capabilities`.
  - Added WAI-ARIA `project` listbox switcher (`data-action="pick-project"`) to the Workbench filter bar bound to `_bootstrapAbortController` + `_listAbortController` + monotonic `selectionEpoch`, dynamically showing/hiding timesheet UI and write access according to each project's `enabled_modules`.
- **Decoupled workbench view state & session-scoped context isolation**:
  - Extended `GET /api/redmine/bootstrap`, `GET /api/redmine/issues`, `GET /api/redmine/timesheet`, `GET /api/redmine/activity-digest`, and `POST /api/redmine/timesheet/commit` with optional `?project=` / `project` (keeping 100% backwards compatibility on all 22 routes when omitted).
  - Decoupled frontend workbench project viewing from backend session state: session-scoped calls and Agent tools (`redmine_log_time`) accept optional `project` and default to the current session's bound issue `projectId` before falling back to plugin defaults, while `issueId`-based operations (detail drawer, wiki lookup, right-sidebar drawer, transitions, subissues) always resolve metadata strictly from the target issue's own `issue.project.id`.
- **`redmineSession` `v1-provisional` session projection contract**:
  - Added additive-only locator fields (`schemaVersion: 1`, `contractStability: 'v1-provisional'`, `instanceBaseUrl`, `projectId`, `issueId`, `updatedOn`, and `boundIssue.projectId` / `projectName` / `updatedOnUtc`) while preserving all existing fields.
  - Exported dual-host reader `readRedmineSessionProjection(hostOrRegistry, sessionId)` supporting DSH `0.2.3+` / `0.3.0-rc.1` (`getProjections()`, async handle `get()`) and legacy `stateOf()` / `getState()`, and documented the contract in `docs/redmine-session-contract.md`.

### Fixed bugs
- **Cross-project issue detail wiki lookup & capability mismatch**:
  - **Symptom**: Opening a cross-project issue whose `issue.project.id` differed from the default project looked up linked Wiki pages under the default project and inherited the default project's `time_tracking` capability.
  - **Fix**: `DomainGuardrailService._hydrateRawDetail()` now resolves project metadata, Wiki project reference, and `projectCapabilities` (`timeTracking`, `hasTestSubissueTemplate`) strictly from `rawIssue.project.id`, and both the Workbench detail drawer and Right-Sidebar Drawer respect the issue's own project capabilities and display a cross-project badge.

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`, `"dependencies": {}` preserved); added `test/v024-multi-project.test.js` (`V24-01`–`V24-07`, 56/56 total unit tests passing) and extended `test/browser/workbench-e2e.mjs` with multi-project switching & dynamic `time_tracking` UI toggling (`47/47` declared actions, `0` missing, `0` browser errors, `0` unexpected 5xx).
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.4.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.3] - 2026-12-24

### New features
- **Generic zero-config Redmine core (`RedmineClient`) & dynamic project discovery**:
  - Removed all instance-specific hardcoded domains, project IDs/keys, custom field IDs, static tracker/activity tables, and hardcoded `UTC+8` offsets; standard Redmine 4.2–6.x instances now work out of the box.
  - Added project-scoped dynamic discovery via `GET /projects/:id.json?include=trackers,time_entry_activities,enabled_modules,issue_custom_fields` (with fallback to `enumerations/time_entry_activities.json`), Redmine 5.0+ per-issue `include=allowed_statuses` (strict `'allowed_statuses' in issue` semantics so explicit empty `[]` stays `upstream`), and graceful disabling of timesheet UI/API (`403 TIME_TRACKING_DISABLED`) when `time_tracking` is absent from `enabled_modules`.
  - Added first-run project picker (`GET /api/redmine/projects` + workbench initial picker screen + Settings project loader) with structured `PROJECT_NOT_CONFIGURED` responses until a default project is selected.
- **Custom Instance Profile (`schemaVersion: 2`), Config v2, and two-tier anti-drift guardrails**:
  - Added `src/profile.js` and Config `schemaVersion: 2` (Schemastery `Schema.union([1, 2])` pre-validation + pure read-time `migrateConfigV1ToV2`, object arrays for `fieldMeta[]`/`projectOverrides[]`, preserving omission vs explicit `[]` on `projectOverrides[]` override arrays).
  - Implemented 3-tier Profile loading: `DSH_REDMINE_PROFILE_PATH` read-only lock with fail-closed write blocking & manual `POST /api/redmine/profile/reload`, local Settings Profile JSON import/export/reset (`src/client/settings-profile-card.js`), and built-in zero-config Standard Redmine fallback.
  - Implemented two-tier anti-drift guard: Tier 1 normalized `instanceBaseUrl` mismatch hard-blocks writes (`409 PROFILE_INSTANCE_MISMATCH`); Tier 2 `fieldMeta[].expectedName`/`expectedAliases[]` trimmed case-insensitive mismatch blocks writes until in-memory session acknowledgement (`POST /api/redmine/profile/acknowledge-drift`); unobserved fields stay `unverified` without deadlocking non-admin accounts.
- **Generic Read-Only Redmine Instance Probe (`scripts/probe-redmine-instance.mjs`)**:
  - Replaced legacy instance-specific probe with a universal Redmine probe supporting non-admin `403` degradation, type-aware `cf` filterability probing with `status_id=*` (`true` / `false` / `'unknown'` on HTTP `422`), `textFormatting` inference, `schemaVersion: 2` Profile JSON generation (`--emit-profile`), and `--redact` privacy scrubbing.
- **Read/write-split Textile + CommonMark rendering & IANA timezone support**:
  - Added zero-dependency CommonMark core subset renderer (`src/adapters/markdown-renderer.js` + `src/adapters/rich-text-utils.js`) supporting headings, code blocks/inline code, tables, nested/task lists, blockquotes, `#id` refs, same-origin attachment image proxy, SVG/external image downgrade, zero raw HTML passthrough, and strict `http:`/`https:` protocol allowlist.
  - Added `textFormatting` (`auto` / `textile` / `markdown`) where reads support `auto` detection while writes strictly follow explicit configuration (`auto` emits dual-format plain text + warning without sniffing issue bodies).
  - Added configurable IANA `timezone` (`Intl.DateTimeFormat`, default system/browser timezone) across daily timesheet ledgers and date calculations.
- **Layered sanitization CI gate (`scripts/check-sanitized.mjs`)**:
  - Added zero-plaintext-secret CI scanner wired into `npm run check:sanitized`, `npm run check:dsh`, `verify.yml`, and `release.yml`, blocking hardcoded `cf_<id>` keys, hardcoded default project IDs/URLs, non-allowlisted external hosts, and one-way hashed legacy proprietary tokens.

### Fixed bugs
- **Double config normalization in `src/index.js` misclassified built-in zero-config Profile as `custom`**:
  - **Symptom**: When `profile` was unset (`null`), `ensureLiveRuntime()` passed already-normalized `live.config` (populated with `DEFAULT_STANDARD_PROFILE`) into `createRedminePluginRuntime()`, causing a second `normalizePluginConfig()` pass to mark `profileState.source` as `'custom'` and suppress the non-blocking upgrade onboarding banner.
  - **Fix**: Passed `preNormalizedConfig: live.config` directly into `createRedminePluginRuntime()` so `profileState.source` (`builtin-default` / `custom` / `env`) and `configSource` are preserved verbatim without double normalization.
- **Same-host `http:` -> `https:` attachment upgrade now aligns non-default `baseUrl.port` and respects `quirks.upgradeSameHostAttachmentHttp`**:
  - Ensures reverse-proxy Redmine instances on custom HTTPS ports (e.g. `:8443`) proxy attachments cleanly while failing closed (`502 ATTACHMENT_ORIGIN_MISMATCH`) when upgrade is disabled.

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`, `"dependencies": {}` preserved); added `test/v023-generic-core.test.js` (`V23-01`–`V23-10`, 51/51 total unit tests passing) and upgraded `test/browser/workbench-e2e.mjs` to dual-mode Chromium E2E covering zero-config first-run project selection + Markdown rendering and custom Profile + drift acknowledgement (`46/46` declared actions, `0` missing, `0` browser errors, `0` unexpected 5xx).
- **Upgrade notes for existing `<= v0.2.2` users**:
  - Existing `baseUrl` and `ctx.credentials` API keys are preserved automatically via pure read-time v1 -> v2 migration.
  - Users upgrading from older builds without an explicit `baseUrl` or custom Profile will see a non-blocking onboarding banner in the Workbench, Right-Sidebar Drawer, and Settings with instructions to configure `baseUrl` and optionally run `node scripts/probe-redmine-instance.mjs --base-url <REDMINE_URL> --project <PROJECT_ID> --emit-profile` to generate and import a `schemaVersion: 2` Profile JSON (or set `DSH_REDMINE_PROFILE_PATH`).
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.3.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.2] - 2026-12-24

### New features
- None (zero-behavior-change frontend modularization refactor).

### Fixed bugs
- None.

### Other changes and upgrade steps
- Split `web/views/workbench.js` (3,173 lines) bottom-up into 11 cohesive ESM modules (`web/views/workbench/{helpers,filter-menus,board-views,detail-drawer,modals,shell-dom,status-pool,issue-lifecycle,click-actions,interactions}.js` + `web/views/workbench.js` facade, every module ≤ 579 lines) preserving all 82 `RedmineWorkbenchView` methods, 40 declared click actions, and DOM/ARIA contracts.
- Split `src/client-entry.js` (2,901 lines) bottom-up into 12 cohesive ESM modules (`src/client/{constants,ui-primitives,session-issue-store,config-bridge,activity-monitor,forge-actions,embedded-workbench,settings-update-card,settings-panel,drawer-sections,right-sidebar-drawer}.js` + 9-slot `src/client-entry.js` entry, every module ≤ 670 lines).
- Upgraded `scripts/build-client.mjs` to topological 26-source bundling with strict syntax/lexical verification (distinguishing regex literals after control-flow parens from division `/`) and rebuilt zero-dependency `client.js` (`"dependencies": {}` preserved); upgraded `scripts/sync-dsh-version.mjs` and `test/browser/workbench-e2e.mjs` to scan `web/**/*.js` and `src/client/**/*.js` recursively; documented the ≤ 800-line frontend module soft cap in `.rules/ui-and-security-invariants.md`.
- Added `test/modularization.test.js` (`M4-1`–`M4-6`) verifying the ≤ 800-line cap, acyclic ESM graph & `JS_SOURCES` topological order, `client.js` strict `vm` sandbox + 9-slot registration, bundler regex/division regressions, static asset routing & traversal blocks, and `npm pack` / hygiene parity.
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.2.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.1] - 2026-12-24

### New features
- None.

### Fixed bugs
- **局域网 HTTP、HTTPS 反向代理及 `app://dsh` 桌面端等无 `Origin` / `Sec-Fetch-Site` 载体下，写请求被误判为 `403 CSRF_REJECTED`**
  - **现象**：通过局域网 HTTP 地址、TLS 终结反向代理或 DSH Electron 桌面端（`app://dsh`）执行会话绑定、工时提交、状态流转或评论等写操作时，前端请求缺失 `Origin` 与 `Sec-Fetch-Site`（或仅带 `Sec-Fetch-Site: none`），服务端返回 `403 CSRF_REJECTED` 导致全部写操作失败。
  - **原因**：`RouteSecurityGuard`（`src/security.js`）原本强制要求写请求携带同源 `Origin` 或 `Sec-Fetch-Site: same-origin`，未在两者同时缺失（或 `Sec-Fetch-Site: none` 且无 `Origin`）时将浏览器自定义非简单头 `X-DSH-Redmine-Client: 1` 识别为有效 CSRF 证明，也未在反向代理场景下兼容 `X-Forwarded-Proto`。
  - **影响版本**：`<= v0.2.0`。已在 PR `#12` 中更新 `src/security.js` 与 `web/core/api-client.js`：前端全部写请求统一注入不可覆盖的 `X-DSH-Redmine-Client: 1`（及规范 JSON/二进制 `Content-Type`），服务端在保留严格 `Host`、同源 `Origin`（兼容 `X-Forwarded-Proto`）、`Sec-Fetch-Site`（仅限 `same-origin`/`none`）及 `req.headers`/`req.rawHeaders` 重复头拦截的前提下，于无头载体场景接受 `X-DSH-Redmine-Client: 1` 作为 CSRF 证明。

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`) in PR `#12` (`"dependencies": {}` preserved); added `T-35` CSRF matrix + frontend write-header audit and `T-36` end-to-end binding test, updated `T-02`/`T-24`, and synced `README.md`, `AGENTS.md`, `.rules/ui-and-security-invariants.md`, and `docs/design-spec.md`.
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.1.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.2.0] - 2026-12-22

### New features
- Added zero-import optional runtime bridge `RedmineForgeBridge` (`src/adapters/forge-bridge.js`) integrating DSH's official `@deepseek-ai/dsh-experimental-forge-bundle` (`ctx.forge` & `ctx.forgeSession`) without duplicating GitLab credentials, API clients, or Diff renderers:
  - Multi-source linked GitLab MR discovery across Redmine description/journals MR URLs, session-bound `ctx.forgeSession.changeRequests(session)`, and `cf_56` branch lookup via `ctx.forge.findByHead(repo, branch)` (with 60s single-flight TTL cache, protected-branch skip, workspace `remote.origin.url` detection, and optional `defaultGitlabRepoUrl` fallback in Settings).
  - Live MR snapshot hydration (`state`, `draft`, `checksRollup`, `reviewDecision`, `unresolvedThreads`) with 4-state graceful degradation (`ready`, `unauthenticated` with `glab < 1.122.0` `forge-gitlab.hosts` guidance, `tool-missing`, `disabled`) that never blocks Redmine issue views.
  - Added Host routes `GET /api/redmine/issues/:id/linked-mrs?sessionId=...` and CSRF-protected `POST /api/redmine/sessions/:sid/track-mr`.
- Added DSH right-sidebar lightweight issue drawer (`dsh-redmine/issue-drawer`, kind `dsh-redmine-issue`) registered via `ctx.sidebarRightTabs.register` (with Guide card entry), `sidebar.right.pane.tab`, `sidebar.right.pane.tab.title`, and `conversation.session.header.utilities` pill (`[#ID 状态]` / `关联工单`) compatible with `dsh-better-sidebar`. Supports issue binding/switching, live timer controls, linked GitLab MR cards, quick Markdown comments, quick status transitions (respecting `expectedUpdatedOnUtc` and `422` required-field guardrails), and single-entry quick timesheet submission.
- Added one-click official GitLab MR review interop in both the workbench detail panel and right-sidebar drawer: defaults to opening `dsh-resource://forge-review/<encodedMrUrl>` in the current right-sidebar pane, provides a **分屏查看** (`preferNewPane: true`) action, optional **代码差异** (`ctx.forgeChanges.open`) and **关联到会话** (`POST /api/redmine/sessions/:sid/track-mr`) actions, and gracefully falls back to browser links when Forge is disabled.
- Added reverse jump action button in `forge.change-request.card.actions` (`id: dsh-redmine-open-issue`) so GitLab MR cards in a Redmine-bound session can jump directly into the Redmine right-sidebar drawer (`Shift`/`Alt`+click for split pane).

### Fixed bugs
- None.

### Other changes and upgrade steps
- Declared `@deepseek-ai/dsh-client-ui-sidebar-right` in `package.json` `dsh.client.inject` while keeping `ctx.inject(['sidebarRight', 'sidebarRightTabs'])` optional at runtime; rebuilt zero-dependency `client.js` (`"dependencies": {}` preserved).
- Added `T-34` (`test/adversarial-regressions.test.js`) covering `normalizeGitlabMrUrl` / `extractGitlabMrUrls`, multi-source `RedmineForgeBridge` resolution & deduplication, 60s `findByHead` caching, protected branch skipping, 4-state degradation (`disabled` / `unauthenticated` with `glab 1.122.0` hint), and `trackMergeRequestInSession` validation, and updated `T-25` slot registration assertions for all 9 client slots + `sidebarRightTabs.register`.
- Extended real headless Chromium E2E suite `test/browser/workbench-e2e.mjs` (`npm run test:e2e`) with mock `ctx.forge` / `ctx.forgeSession` services exercising `open-forge-mr`, `open-forge-mr-split` (`preferNewPane: true`), and `track-forge-mr` (`43/43` actions, `0` missing, `0` browser errors, `0` unexpected 5xx).
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.2.0.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.1.8] - 2026-12-22

### New features
- Integrated DSH `0.3.x` native credential storage (`ctx.credentials`, record key `dsh-redmine/default` in `~/.dsh/.credentials.yaml` with `0600` permissions shared across Desktop and Web profiles) with 4-tier credential resolution (`credentials` > legacy `settings` > `credentials-ref` > `REDMINE_API_KEY`), one-time silent auto-migration of legacy keys, live hot-reload on `credentials/record-updated` / `credentials/reference-updated`, and upstream-independent `GET / PUT / DELETE /api/redmine/credentials` management in **设置 → Redmine 工作台**.
- Added **我关注的** (`scope=watched`, upstream `watcher_id=me`) and **我报告的** (`scope=reported`, upstream `author_id=me`) issue views in the workbench scope dropdown, preserving `author` metadata, contextual role badges on cards, accurate progress labels, and an empty-state CTA to switch to all open versions when a target version contains no watched/reported tickets.
- Added lightweight background activity polling and unread badges: `GET /api/redmine/activity-digest` (45s TTL cache, single-flight coalescing, self-authored journal filtering via `getRawIssueDetail`, partial-failure non-caching) paired with a client-side `createActivityMonitor` (`autoRefreshMinutes` default `5`, pauses on `document.hidden`, exponential backoff on outage), styled sidebar unread count badge (`sidebar.panellist.trailing`), persistent toolbar **新动态** dropdown (`open-activity-issue`, `mark-activity-read`), and opt-in aggregated desktop `Notification` (`desktopNotifications: false` by default).
- Added in-plugin online update checker & one-click updater (`src/adapters/plugin-updater.js`, `GET / POST /api/redmine/update`, Settings panel version card) consuming `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/updates/dsh-redmine.json` with strict HTTPS-only/no-downgrade redirect checks, 10s timeout, 256 KiB cap, 40-char SHA & trusted-origin/subpath verification, `expectedVersion` TOCTOU confirmation, and graceful fallback instructions for local `.tgz` installations.
- Added optional `repository_dispatch` (`plugin-released`) notification in `.github/workflows/release.yml` to sync new releases into the public `catwithoutear/dsh-plugins` metadata index whenever `PLUGIN_INDEX_DISPATCH_TOKEN` is configured.

### Fixed bugs
- None.

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`) via `npm run build:client` (`"dependencies": {}` preserved).
- Added `T-33` (`test/adversarial-regressions.test.js`) covering plugin updater manifest validation, SSRF redirect downgrade blocking, empty `expectedVersion` / missing `bundle.source` / `&path:` rejections, 4-tier credential priority & fingerprint isolation, `watched`/`reported` upstream query mapping, `getActivityDigest` self-filter + 45s cache + all-failure non-caching, `GET/PUT /api/redmine/credentials` status/validation/secret-scrubbing, and Cordis `apply()` auto-migration.
- Extended headless Chromium E2E suite `test/browser/workbench-e2e.mjs` (`npm run test:e2e`) to exercise `watched`/`reported` scopes, `GET /api/redmine/activity-digest`, `GET /api/redmine/credentials`, persistent `activity` dropdown across toolbar refreshes, `open-activity-issue`, and `mark-activity-read` (`display: none`), passing with 40/40 actions, 0 browser errors, and 0 unexpected 5xx.
- Verified all 5 local gates (`npm run check:dsh`, `npm run probe:self-test`, `npm test` 32/32 pass, `npm pack --dry-run --ignore-scripts`, `git diff --check`) plus `npm run test:e2e` and adversarial code re-review.
- Concrete upgrade command:
  已在 DSH 发现页接入 `https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/index.json` 的用户可直接在插件设置页点击「检查更新 → 立即升级」；本地包用户可执行 `dsh plugin --profile web add ./dsh-redmine-0.1.8.tgz`（或通过 DSH 桌面端插件管理界面安装）。

## [0.1.7] - 2026-12-22

### New features
- Replaced the multi-row status transition buttons (`流转至 ...`) in the issue detail drawer with a single compact, left-aligned WAI-ARIA **状态流转** dropdown (`role="listbox"`) with semantic status badge tones (`columnKey` / `isOnHold` / `isClosed`) and stable focus restoration on `422 MISSING_REQUIRED_FIELDS` modal dismissal.
- Added an accessible click-to-preview **图片灯箱** modal (`role="dialog" aria-modal="true"`) for inline raster attachment images with strict `/api/redmine/attachments/:id` URL validation, original-image download link, safe backdrop target guard (clicking the image does not close), and `Escape` dismissal.
- Made the issue detail drawer both **resizable** (left-edge drag handle on `>= 1120px`, `360px`–`85%` clamping, keyboard `ArrowLeft`/`ArrowRight`/`Home`, `localStorage` persistence, full `dispose()` & `blur` cleanup) and **expandable** (`展开` / `还原` button mutating DOM in place so unsaved triage notes, scroll position, and loaded images are preserved).
- Moved theme selection out of the workbench toolbar into volatile plugin configuration (`theme: 'auto' | 'light' | 'dark'`, default `'auto'`) and the **设置 → Redmine 工作台** settings page (`role="group"` 3-mode toggle with instant preview). Explicit `light`/`dark` overrides set `data-theme-override="true"` to bypass `--dsh-*` host polarity mixing while preserving WCAG 2.1 AA contrast; theme-only saves skip server runtime rebuilds, cache invalidation, and workbench issue reloads.
- Reorganized the workbench top toolbar into a clean 2-row layout: Row 1 (`DBackup 任务工作台` + `看板 / 列表 / 层级` view switcher + progress/timesheet stats) and Row 2 (unified wrapping `.rm-filter-bar` with 4 consistent dropdown filters `版本` / `范围` / `状态` / `类型` + search input + conditional `重置筛选` button with zero-network local reset and accurate `hierarchy` reload).

### Fixed bugs
- **Scutech 反向代理环境下内联图片附件加载失败（`502 ATTACHMENT_ORIGIN_MISMATCH`），且破损图片 `alt` 文本上半部被裁切**
  - **现象**：在 DSH 中打开包含粘贴板截图的 Scutech Redmine 工单时，内联图片无法显示（代理返回 `502`），且浏览器回退的破损图片文件名 `alt` 文字上半部被切掉。
  - **原因**：Scutech Redmine 位于 HTTPS 反向代理之后，`GET /redmine/attachments/:id.json` 返回的 `content_url` 为 `http://redmine.scutech.com/redmine/...`，而插件配置 `baseUrl` 为 `https://redmine.scutech.com/redmine/`；旧版 `ScutechRedmineClient.downloadAttachment` 严格比较 `contentUrl.origin !== this.baseParsed.origin` 直接拒签 `502 ATTACHMENT_ORIGIN_MISMATCH`。此外 `web/styles/tokens.css` 中 `.redmine-inline-img-link` 设置了 `line-height: 0`，导致破损图标与 `alt` 文本垂直裁切。
  - **影响版本**：`<= v0.1.6`。已在 `ScutechRedmineClient.downloadAttachment` 中仅对「`baseUrl` 为 `https:` 且 `content_url` 为同主机默认端口 `http:`」安全升级为 `https:`，同时严格拦截内嵌凭据、跨主机、非默认端口、HTTPS→HTTP 降级及原始/解码路径中的 `%2f`/`%5c`/`%00`/`%2e%2e`/`%2e.`/`.%2e` 穿越（保持 `attachment + nosniff + CSP: sandbox` 响应头不变），并将 `.redmine-inline-img-link` 调整为 `line-height: 1.4; cursor: zoom-in;`。

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`) via `npm run build:client` (`"dependencies": {}` preserved).
- Added comprehensive regression test `T-32` (`test/adversarial-regressions.test.js`) covering reverse-proxy `http:`→`https:` attachment upgrade and SSRF/traversal rejections, lightbox metadata & strict URL whitelist, `TransitionValidator.extractAllowedStatuses` semantic fields, volatile `theme` fingerprint isolation & live `getBootstrap()` propagation, in-place detail expand preserving DOM state, stable 422 modal trigger focus, keyboard resize clamping, and `reset-filters` local vs `hierarchy` reload.
- Updated real headless Chromium E2E suite `test/browser/workbench-e2e.mjs` (`npm run test:e2e`) to scan `src/adapters/textile-macro-codec.js` and exercise all 38 declared `data-action` controls (including scope/tracker dropdowns, `reset-filters`, non-clipped `状态流转` dropdown, `preview-image` lightbox, keyboard resize, and `toggle-detail-expand`), passing with 38/38 actions, 0 browser errors, and 0 unexpected 5xx.
- Verified live read-only Scutech attachment proxy download (`ScutechRedmineClient.downloadAttachment(444098)` → `200 image/png`, 74,632 bytes, PNG magic + `nosniff` + `CSP: sandbox`), all 5 local gates (`npm run check:dsh`, `npm run probe:self-test`, `npm test` 31/31 pass, `npm pack --dry-run --ignore-scripts` 32 files, `git diff --check`), 2 rounds of design review, and 2 rounds of code review (`READY_WITH_NOTES`).
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.7.tgz`（Desktop profile 可在插件管理中安装 `./dsh-redmine-0.1.7.tgz` 或使用 `dsh plugin --profile desktop add ./dsh-redmine-0.1.7.tgz`）

## [0.1.6] - 2026-12-22

### New features
- Added Redmine inline raster attachment image rendering across issue descriptions, journal comments, and linked Wiki pages (`!filename.png!`, `!{width: 1550px}.filename.png!`, `!{width: 80%}img.png(alt)!`), resolving attachments case-insensitively (latest-wins on duplicate filenames, entity/URL-encoded name support) via the authenticated same-origin proxy `/api/redmine/attachments/:id` with `download` links (omitting `target="_blank"` for Electron desktop compatibility), strict SVG/SVGZ downgrade to download links, external image URL downgrade to safe links, and graceful missing-attachment badges.
- Added broader Redmine Textile syntax support in the zero-dependency `TextileMacroCodec`: `h1.`–`h6.` headings (with safe block-modifier stripping), multi-level nested `*` / `#` lists with strict HTML5 validity, `bq.` multi-line and `>` mail-style blockquotes, pipe-aware tables (`thead`/`tbody`, `_.` header cells, `<.`/`>.`/`=.` alignment, protecting `[[Page|Label]]`, `@cmd | grep@`, emails, and Git SSH URLs), nested `{{collapse(...)}}` collapsible `<details>` blocks, single-line `<code>` round-trip rendering, bare `https?://` auto-linking (preserving `&amp;` query parameters and excluding CJK punctuation), and CJK-safe `_italic_`, `-del-`, `+ins+` emphasis with self-delimiter guards.
- Added complete Dark & Light WCAG 2.1 AA prose typography styles (`.rm-prose` and all 35 `.redmine-*` classes) in `web/styles/tokens.css`, mounted uniformly across issue descriptions, linked Wiki pages, journal comments, and comment previews (supporting both `--rm-bg-surface` and `.rm-card` `--rm-bg-elevated` backgrounds with zero horizontal overflow in the 480px detail drawer).

### Fixed bugs
- **工单正文内的 Redmine 截图语法（如 `!{width: 1550px}.clipboard-...png!`）以纯文本源码裸露，无法内联显示图片**
  - **现象**：在详情抽屉查看包含粘贴板截图的 Redmine 工单时，正文直接显示 `!{width: 1550px}.clipboard-202608041745-vxlth.png!` 原文，只能翻到底部「附件列表」逐个手动下载查看。
  - **原因**：`TextileMacroCodec.renderTextileToSafeHtml` 缺少 Textile 内嵌图片语法解析逻辑，且 `DomainGuardrailService._hydrateRawDetail` 在映射 `attachments` 之前即调用渲染器且未向描述、评论与 Wiki 传递附件列表（`getWikiPage` 亦未附带 `?include=attachments`）。
  - **影响版本**：`<= v0.1.5`。已在 `DomainGuardrailService` 与 `ScutechRedmineClient.getWikiPage` 中打通附件列表透传，并在 `TextileMacroCodec` 新增 O(N) 光标图片扫描器与独立位图 `<figure>` 升级逻辑（仅对安全位图输出同源代理 `<img>`，继续保持 `GET /api/redmine/attachments/:id` 的 `attachment + nosniff + CSP: sandbox` 响应头不变）。
- **无序列表内的中文加粗条目（`* *预期结果*` / `* *实际结果*`）被误吞，导致圆点消失、加粗失效且末尾残留 `*`**
  - **现象**：工单中 `* *Bug 现象概述*` 正常显示为带圆点粗体，而紧随其后的 `* *预期结果* ：...`、`* *实际结果* ：...` 却丢失列表圆点、未加粗并在末尾残留孤立 `*`。
  - **原因**：旧版 `renderTextileToSafeHtml` 在块级列表解析之前先执行了全局行内加粗替换 `/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g`；汉字不匹配 ASCII `\w`，导致行首 `* *` 被误替换为 `<strong> </strong>`，破坏列表前缀并留下孤立闭合 `*`。
  - **影响版本**：`<= v0.1.5`。已将渲染管线重构为“预冻结 `<pre>` / `{{kroki}}` / 单行 `<code>` → 全量 `escapeHtml` → 先块级解析 → 后行内渲染”两阶段结构，移除 `OpaqueRegions` 令牌中的 `_` 避免破坏斜体包裹行内元素，并在所有属性捕获入口拦截 `\u0000` 哨兵杜绝属性逃逸。
- **详情正文、Wiki、评论与预览缺乏 `.rm-prose` / `.redmine-*` 排版样式导致退化为浏览器默认样式**
  - **现象**：工单详情中的 `<h2>` 标题字号过大、段落与列表无合理间距、表格与代码块及 `%{color}%` 语义标签均无样式；Wiki、历史评论与评论预览容器未挂载 `.rm-prose`。
  - **原因**：`web/styles/tokens.css` 仅定义了 `.redmine-kroki-img` 一条样式规则，未定义 `.rm-prose` 与其余 `.redmine-*` 类；`web/views/workbench.js` 仅在描述容器上添加了 `rm-prose`。
  - **影响版本**：`<= v0.1.5`。已在 `web/views/workbench.js` 为全部 4 处展示面统一挂载 `.rm-prose`，并在 `web/styles/tokens.css` 补全深浅双主题、双底色兼容的 `.rm-prose` / `.redmine-*` 样式后重建 `client.js`。

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`) via `npm run build:client` (`"dependencies": {}` preserved).
- Added comprehensive regression test `T-31` (`test/adversarial-regressions.test.js`) covering real Scutech bug-ticket reproduction, duplicate/entity/URL-encoded/SVG/SVGZ/external/missing attachment handling, `\u0000` opaque-sentinel anti-breakout, `{{kroki}}` with inline `<code>` labels, italic wrapping opaque tokens, `markerLen` nested lists, pipe-safe tables (wiki/code/emails/Git SSH/`@mention`), nested/unclosed `{{collapse}}`, URL punctuation & empty-host guards, and end-to-end `DomainGuardrailService.getIssueDetail` attachment propagation.
- Extended headless Chromium E2E suite `test/browser/workbench-e2e.mjs` (`npm run test:e2e`) with real PNG attachment proxy decoding (`naturalWidth === 1`), styled `h2`/`<details>`/`<table>`/bold CJK list assertions, and Light/Dark theme zero-overflow checks (36/36 actions, 0 browser errors, 0 unexpected 5xx).
- Verified all 5 local gates (`npm run check:dsh`, `npm run probe:self-test`, `npm test` 30/30 pass, `npm pack --dry-run --ignore-scripts` 32 files, `git diff --check`) plus 3 rounds of design review and 2 rounds of code review (`READY_WITH_NOTES`).
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.6.tgz`（Desktop profile 可在插件管理中安装 `./dsh-redmine-0.1.6.tgz` 或使用 `dsh plugin --profile desktop add ./dsh-redmine-0.1.6.tgz`）

## [0.1.5] - 2026-12-22

### New features
- None.

### Fixed bugs
- **在 DSH 中热升级或重载插件后，点击单据查看详情报 `cannot get required service "agents" in inactive context`**
  - **现象**：通过 DSH 插件管理热升级/重载 `dsh-redmine` 后点击任意单据，详情抽屉返回 HTTP 500 `cannot get required service "agents" in inactive context`。
  - **原因**：`@deepseek-ai/cordis` v4 不存在 `ctx.on('dispose')` / `scope.on('dispose')` 生命周期事件，必须通过 `scope.effect()` / `ctx.effect()` 注册清理函数；旧版 `src/index.js` 使用 `on('dispose')` 导致卸载时 `webServer`（`/api/redmine`、`/redmine-workbench`）、`tools`（5 个工具）与 `sessionProjections` 未注销，热升级后的请求继续落入已失效（inactive）的旧 fiber 闭包并触发 `ctx.agents` 代理抛错。
  - **影响版本**：`<= v0.1.4`。已将 `webServer`、`tools`、`sessionProjections` 与根清理全部迁移为 Cordis v4 原生 `effect()` 清理；并移除顶层 `export const inject = { ...: { required: false } }` 的误用（改为 `export const inject = []`，由各 `ctx.inject([...])` 子作用域按需绑定）。
- **空闲/未注册 DSH 会话查询单据详情或伴随栏绑定时触发 `cannot get property "sessions" without inject`**
  - **现象**：在尚未激活 agent 的空闲 DSH 会话中打开工作台或点击单据，`resolveSession()` 访问 `ctx.agents.get(sid)` 未命中后继续读取未注入的 `ctx.sessions`，触发 Cordis v4 代理抛出 HTTP 500 `cannot get property "sessions" without inject`。
  - **原因**：`src/index.js` 的 `resolveSession` 与 `resolveWorkspaceForAgent` 直接通过属性访问 `ctx.agents` / `ctx.sessions` / `ctx.workingDirectory`，未通过 Cordis v4 无异常的 `ctx.get(...)` 接口读取可选宿主服务。
  - **影响版本**：`<= v0.1.4`。已改用安全包装的 `ctx.get('agents' | 'workingDirectory' | 'sessions')` 并附带 `try/catch` 兜底，空闲会话与活跃会话均可稳定返回 200。

### Other changes and upgrade steps
- Added `T-30` (`test/adversarial-regressions.test.js`) verifying strict Cordis v4 proxy guards and zero-leak `effect()` teardown across `webServer` routes, `tools`, and `sessionProjections`.
- Added full headless browser E2E suite `test/browser/workbench-e2e.mjs` (`npm run test:e2e`, zero runtime npm dependencies, excluded from `.tgz` tarball) covering Cordis v4 hot-reload (mount #1 → zero-leak `effect()` dispose → mount #2), standalone `/redmine-workbench/` and embedded DSH host frame (`.rm-dsh-host-frame` + CompanionBar + idle session + unconfigured recovery), and all 36 `data-action` buttons in `web/views/*.js` with static coverage diff gating.
- Verified all 5 local gates (`npm run check:dsh`, `npm run probe:self-test`, `npm test` 29/29 pass, `npm pack --dry-run --ignore-scripts` 32 files, `git diff --check`) plus `npm run test:e2e` (36/36 actions exercised, 0 unexpected 5xx, 0 browser errors).
- **升级注意事项**：从 `<= v0.1.4` 升级到 `v0.1.5` 后，因旧版本进程内已存在历史泄漏路由，请**重启一次 DSH** 清空旧进程残留路由；自 `v0.1.5` 起后续热升级/重载插件可自动干净卸载，不再需要重启。
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.5.tgz`（Desktop profile 可在插件管理中安装 `./dsh-redmine-0.1.5.tgz` 或使用 `dsh plugin --profile desktop add ./dsh-redmine-0.1.5.tgz`）

## [0.1.4] - 2026-12-22

### New features
- Added a custom WAI-ARIA multi-select **状态过滤器** (`role="listbox"`, `aria-multiselectable="true"`) in the workbench toolbar (replacing the standalone `包含已关闭` toggle) with 3 quick presets (**活跃未关闭** / **全部状态（含已关闭）** / **待验证 / 待合入**), per-status multi-select checkboxes with real-time counts, keyboard `ArrowDown`/`ArrowUp`/`Home`/`End`/`Escape` traversal, 0-network local filtering across active statuses, and on-demand closed-issue loading when a closed status is selected.
- Added full 8-status semantic recognition for Scutech Redmine (`New`、`In progress`、`Resolved`、`Testable`、`Mergable`/`Mergeable`、`Closed`、`Verified`、`On hold`) via dynamic `GET issue_statuses.json` discovery (with TTL-cached fallback to the verified static catalog), mapping `Testable`（待测试）、`Verified`（已验证）、`Mergable`（待合入） alongside `Resolved` into Kanban column 3 (**待验证 / 待合入**), and supporting both English & Chinese status-name search locally and on server `Enter` queries.
- Added optional `statusIds` and `statusColumn` query parameters (with strict `400 INVALID_PARAMS` validation) to `GET /api/redmine/issues` and exposed `statuses` in `GET /api/redmine/bootstrap`.
- Enhanced issue cards and list rows so clicking anywhere on a card/row (outside links, inputs, or active text selection) opens the issue detail drawer immediately with a visible loading skeleton, in-flight request cancellation (`AbortController`), and in-drawer retry preserving trigger focus.

### Fixed bugs
- **在 DSH 会话中点击单据无法查看单据详情（且伴随栏绑定接口在空闲会话返回 404）**
  - **现象**：在 DSH 中点击任意看板卡片或列表行时，右侧单据详情抽屉无法打开（无任何反馈或报错 `404 SESSION_NOT_FOUND`）；同时在长列表滚动后，详情抽屉可能被推离首屏可视区。
  - **原因**：(1) `RedmineProjectionService.getWorkspaceRootForSession(sessionId)` 在空闲/未激活的 DSH 会话未注册于 `ctx.agents` 时直接抛出 `404 SESSION_NOT_FOUND`，且 `GET /api/redmine/sessions/:sid/binding` 在空闲会话未初始化或缓存 `workspaceRoot: null` 后无法在会话唤醒时升级；(2) 点击触发仅限卡片标题按钮且 `openIssueDetail()` 缺少加载态与错误兜底（`catch` 仅写顶部 banner）；(3) `.rm-root` 与 `.rm-dsh-host-frame` 未锁定视口高度滚动，`data-role="detail-panel"` 在 `>= 1120px` 桌面布局下未能固定于右侧可视区域。
  - **影响版本**：`<= v0.1.3`。已令 `getWorkspaceRootForSession` 对空闲会话优雅回落 `memory_fallback` 并在会话唤醒后自动升级 `workspaceRoot`；详情打开支持全卡片/整行点击、跳过未使用子树的 `includeSubtree=false`、即时加载抽屉 + 错误重试 + `AbortController` 防竞态，并将工作台外框锁定视口高度。
- **下拉菜单内部滚动、筛选缩容或窗口缩放（`resize`）时误关下拉框或抛未捕获 `TypeError`**
  - **现象**：在多选状态菜单内滚动、勾选状态导致主看板高度收缩，或在下拉框展开期间缩放浏览器/桌面窗口时，菜单会异常自关或在控制台抛出 `Node.contains(window)` `TypeError`。
  - **原因**：`OverlayStackController._handleViewportChange` 未区分 `scroll` 与 `resize`（将 `window` 传入 `liveContainer.contains(event.target)`），且未忽略来自下拉框自身或无关兄弟滚动容器（如 `.rm-main-stage`）的滚动事件。
  - **影响版本**：`<= v0.1.3`。已将容器包含判断严格限定为非 `window`/`document` 的 `scroll` 事件，放行下拉框内部及无关兄弟容器滚动，并在窗口 `resize` 与触发器祖先容器滚动时干净关闭并恢复焦点。
- **单据写操作后自定义关闭状态退化为「待处理」及层级进度统计不一致**
  - **现象**：执行评论、状态流转或工时提交后，上游 `issue_statuses.json` 中非 `id=5` 的自定义关闭状态（如 `Rejected`, `is_closed: true`）在列表与层级进度中可能退化为 `isClosed: false` / `columnKey: 'todo'`。
  - **原因**：`ScutechRedmineClient.invalidateCaches()` 在每次写操作时清空 `_cachedStatuses`，而 `listIssues()` / `_hydrateRawDetail()` 未重新预热状态目录；`HierarchyAggregator` 的 `isResolved` 与 `subtreeProgress.done` 也未同步检查 `status.isClosed`。
  - **影响版本**：`<= v0.1.3`。已保留 `_cachedStatuses` 按 TTL 管理（并对回退目录启用 TTL 缓存避免 403 请求风暴），在 `listIssues()` / `_hydrateRawDetail()` 并行预热状态目录，并统一 `HierarchyAggregator` 的 `isClosed` 完成判定。

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`) and added regression tests `T-28` (8-status semantics without fake IDs, dynamic `issue_statuses.json` discovery & post-write `isClosed` persistence, server status-name search, hierarchy `subtreeProgress.done`, strict 400 validation, idle-session graceful detail & wake-up workspace upgrade) and `T-29` (`OverlayStackController` internal/sibling scroll & `window.resize` safety, detail drawer loading/abort/error/retry focus preservation, `CompanionBar` trigger handling, `role="listbox"` arrow-key traversal, and multi-select status filter state machine).
- Verified all 5 local gates (`npm run check:dsh`, `npm run probe:self-test`, `npm test` 28/28 pass, `npm pack --dry-run --ignore-scripts`, `git diff --check`) plus headless Chromium dogfooding (`1280×760` & `1180×760`, 0 console/page errors) and 2 rounds of adversarial code review (`READY_WITH_NOTES`).
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.4.tgz`（Desktop profile 可在插件管理中安装 `./dsh-redmine-0.1.4.tgz` 或使用 `dsh plugin --profile desktop add ./dsh-redmine-0.1.4.tgz`）

## [0.1.3] - 2026-12-22

### New features
- Added a toolbar **包含已关闭** (`includeClosed`) toggle in the DBackup Redmine Workbench: under **目标版本：全部活跃迭代** (`versionId=all`), active-only filtering (`status_id=open`) is enabled by default to exclude archived closed history while preserving all active statuses and unversioned open issues; switching to a specific sprint automatically includes closed issues for full sprint progress, and users can override at any time.
- Added optional `includeClosed` (`0` / `1`, defaults to `1` for backward compatibility) query parameter to `GET /api/redmine/issues`.
- Added immediate optimistic toolbar active state + lightweight loading indicator (`加载中...`), instant local debounced search (120ms, Enter triggers full server search including `description`), and progressive rendering (**50 cards/column** in Kanban, **100 rows** in List) with **加载更多（剩余 N 条）** buttons while keeping header badges exact.

### Fixed bugs
- **工作台顶栏切换范围、版本或展开下拉框反应极慢甚至数秒无反馈**
  - **现象**：在「目标版本：全部活跃迭代」下点击「仅我独担 / 含多人协作 / 全项目」、展开版本下拉框或搜索时，界面长时间无高亮反馈且明显卡顿，单据数容易打满 1000 条上限。
  - **原因**：(1) `ScutechRedmineClient.fetchSprintIssuePool` 在 `versionId=all` 时固定 `status_id=*&include=relations` 且 `paginateAll` 串行翻页 10 次；(2) `HierarchyAggregator.hydrateIssuesAndForest` 在看板/列表模式（`buildHierarchy: false`）仍无条件遍历全部单据的 `parent`/`relations` 并发起无缓存的串行 `fetchIssuesByIds`；(3) `RedmineWorkbenchView` 切换筛选未先更新按钮/加载态，缺少 `AbortController` 取消与序号防乱序，`看板 ↔ 列表` 也多余回源；(4) 每次 `render()` 全量覆写 `mountEl.innerHTML` 重建上千张卡片并重绑上千个事件监听器。
  - **影响版本**：`<= v0.1.2`。已实现受控并发翻页（`concurrency=4`、数值 `id` 去重、精确截断与 fail-fast）、看板/列表零外部关联补全与确定性 `relations: []`、`:rel -> :lite` 复用 + in-flight 合并 + `_cacheEpoch` 写穿防污染、按 ID TTL 缓存、前端 `AbortController` + 请求序号保护、持久化分区 DOM 壳（常驻搜索框与版本触发按钮）、单次事件委托以及看板/列表分批加载。
- **`RedmineWorkbenchView` 存在重复 `dispose()` 导致卸载清理逻辑被覆盖**
  - **现象**：工作台面板卸载或会话切换时，前一份 `dispose()` 定义中的清理逻辑会被类体末尾的重复 `dispose()` 静默覆盖。
  - **原因**：`web/views/workbench.js` 在类内定义了两处同名 `dispose()`。
  - **影响版本**：`<= v0.1.2`。已合并为唯一 `dispose()`，统一释放全局/委托监听、搜索防抖定时器、在途 `AbortController` 与 `OverlayStackController`。
- **列表刷新失败或成功时可能污染或冲掉操作横幅，以及下拉菜单在窄顶栏下存在裁切风险**
  - **现象**：状态流转、409 冲突或工时提交写入 `bannerMessage` 后紧跟 `reloadIssues()`，列表请求状态与操作提示混用同一字段；`.rm-toolbar-row` 的 `overflow-x: auto` 隐式触发 `overflow-y: auto`，增加绝对定位 `.rm-listbox` 被裁切的风险。
  - **原因**：未区分列表加载错误与业务操作横幅，且顶栏行启用了横向滚动裁切。
  - **影响版本**：`<= v0.1.2`。已将列表加载错误独立为 `loadErrorMessage`，并将 `.rm-toolbar-row` 改为 `flex-wrap: wrap; overflow: visible;`。

### Other changes and upgrade steps
- Rebuilt zero-dependency DSH client bundle (`client.js`) and added regression tests `T-26` (P0 concurrent pagination, zero-hydration kanban, `:rel -> :lite` deterministic relations, `_cacheEpoch` & in-flight coalescing, `fetchIssuesByIds` TTL cache) and `T-27` (single `dispose()`, `AbortController` stale-response drop, banner preservation, local vs Enter search, progressive render caps).
- Verified all 5 local gates (`npm run check:dsh`, `npm run probe:self-test`, `npm test` 26/26 pass, `npm pack --dry-run --ignore-scripts`, `git diff --check`) plus headless browser dogfooding (1000-issue mock, 1280×800 dropdown non-clipping, Light/Dark theme, `Escape` stack focus restoration, zero console/page errors).
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.3.tgz`（Desktop profile 可在插件管理中安装 `./dsh-redmine-0.1.3.tgz` 或使用 `dsh plugin --profile desktop add ./dsh-redmine-0.1.3.tgz`）

## [0.1.2] - 2026-12-22

### New features
- Added native DeepSeek Harness Desktop/Web client bundle (`client.js`, built zero-dependency via `scripts/build-client.mjs` from `web/` + `src/client-entry.js`) with plugin icon (`icon.svg`) and bilingual metadata (`locale/zh.json`, `locale/en.json`).
- Registered 4 native DSH UI slots:
  - Left sidebar entry (`sidebar.panellist`) & built-in main workbench panel (`main`) with live auto-reload after saving settings.
  - Per-conversation Redmine tab (`conversation.view`) combining the session-bound Companion Bar (`redmineSession`) with the embedded workbench.
  - Dedicated **Settings → Redmine Workbench** (`settings.section`) page wired to `ctx.configForms.get('dsh-redmine')`, supporting masked `apiKey` input, live connection testing, daily quota settings, and one-click navigation to the workbench without restarting DSH.

### Fixed bugs
- **DSH 设置页中看不到 `dsh-redmine` 的任何可配置项**
  - **现象**：安装插件后在 DSH Desktop/Web 设置中找不到 Redmine 配置项或表单不可写。
  - **原因**：`src/index.js` 原先使用插件相对路径 `import('@deepseek-ai/schemastery')`，在 DSH profile 隔离目录下解析失败并静默回落为普通函数，未能向宿主导出 Schemastery Schema；同时缺少原生 `settings.section` 客户端槽位。
  - **影响版本**：`<= v0.1.1`。已改用 `createRequire(process.argv[1])('@deepseek-ai/schemastery')` 从运行中的宿主解析 Schemastery，将全部配置字段声明为 `.volatile()`，并新增原生 `settings.section` 设置页。
- **未在环境变量设置 `REDMINE_API_KEY` 时插件在 Desktop 启动阶段崩溃**
  - **现象**：从桌面图标启动 DSH Desktop（未继承 `.bashrc` 的 `REDMINE_API_KEY`）时，`apply()` 直接抛出 `Redmine apiKey is required` 导致插件无法激活，陷入无法先打开设置填写密钥的死循环。
  - **原因**：`apply()` 启动时强校验 `apiKey` 非空且未支持运行时动态读取 volatile 配置。
  - **影响版本**：`<= v0.1.1`。已支持无密钥时优雅激活，工作台展示设置引导卡，在「设置 → Redmine 工作台」保存后立即热生效且自动刷新工作台，无需重启 DSH。

### Other changes and upgrade steps
- Verified full unconfigured-boot → native sidebar → Settings hot-config → live 181-card workbench rendering end-to-end on both `@deepseek-ai/dsh@0.3.0-rc.1` and `@deepseek-ai/dsh@0.3.0-rc.4` (Node 24, Playwright Chromium, zero errors).
- Added `npm run build:client` freshness check in `npm run check:dsh` and T-25 regression test covering graceful unconfigured activation, volatile hot-reload, and 4-slot client registration.
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.2.tgz`（Desktop profile 可在插件管理中安装 `./dsh-redmine-0.1.2.tgz` 或使用 `dsh plugin --profile desktop add ./dsh-redmine-0.1.2.tgz`）

## [0.1.1] - 2026-12-21

### New features
- Added DSH profile bundle integration (`cordis.patch.yml` + `package.json` `dsh.bundle.patch`) so `dsh plugin --profile web add` registers and activates `dsh-redmine` automatically as a profile layer on DeepSeek Harness `0.3.0-rc.1` through `0.3.0-rc.4`.

### Fixed bugs
- **插件安装后无法作为 DSH profile 层自动加载**
  - **现象**：在 DSH `0.3.0-rc.1` / `0.3.0-rc.4` 中执行 `dsh plugin --profile web add ./dsh-redmine-0.1.0.tgz` 时告警 `declares no dsh.bundle — installed as a plain dependency, not a profile layer`，启动 `dsh web` 后插件完全未激活。
  - **原因**：`package.json` 未声明 `dsh.bundle.patch`，包内也缺少 `cordis.patch.yml`。
  - **影响版本**：`v0.1.0`。已新增 `cordis.patch.yml` 并在 `package.json` 中声明 `dsh.bundle.patch` 与 `files` 白名单。
- **Schemastery 空串默认值短路 `REDMINE_API_KEY` 环境变量回退**
  - **现象**：宿主进程已配置 `REDMINE_API_KEY` / `REDMINE_BASE_URL` 环境变量，但在 DSH 中激活插件仍抛出 `Redmine apiKey is required`。
  - **原因**：`src/config.js` 的 Schemastery Schema 对 `apiKey` 声明 `.default('')`，`normalizePluginConfig` 使用 `raw.apiKey ?? process.env.REDMINE_API_KEY` 时被空串 `""` 短路。
  - **影响版本**：`v0.1.0`。已改为先对配置字符串 `trim()` 再按真值回退至环境变量与默认值。
- **DSH `0.3.x` 宿主接缝与 Cordis 生命周期不兼容导致激活失败或未挂载**
  - **现象**：真实 `dsh web` 激活阶段依次抛出 `session projection undefined stateVersion must be a non-negative integer` 与 `TypeError: Invalid effect`，且 HTTP 路由和 5 个 Agent 工具未能挂入宿主。
  - **原因**：`src/projections.js` 使用了旧式双参数 `register(key, opts)`；`src/routes.js` 查找不存在的 `ctx.router/http` 而非 `@deepseek-ai/dsh-host-webserver` 的 `ctx.webServer.register`；`src/tools.js` 使用了双参数 `register(name, spec)` 且缺少 `parameters` 与 `output` Schema；`src/index.js` 的 `apply()` 返回了普通对象 `runtime`。
  - **影响版本**：`v0.1.0`。已全面对齐 DSH `0.3.0-rc.1` / `0.3.0-rc.4` 的 `ctx.inject`、`sessionProjections`、`webServer` 与 `tools` 真实签名，并令 `apply()` 返回 `void`。
- **真实浏览器中 `window.fetch` 触发 `Illegal invocation` 导致工作台白屏**
  - **现象**：在 Chromium 中打开工作台与伴随栏时，所有请求抛出 `TypeError: Failed to execute 'fetch' on 'Window': Illegal invocation`，页面无法加载任何数据。
  - **原因**：`web/core/api-client.js` 将 `globalThis.fetch` 存入实例属性 `this.fetchImpl` 并以方法形式调用，破坏浏览器 `fetch` 的 `Window` 接收者绑定。
  - **影响版本**：`v0.1.0`。已包装默认与 `globalThis.fetch` 调用，消除非法调用错误。
- **访问无尾斜杠 `/redmine-workbench` 导致静态资源 404**
  - **现象**：浏览器直访 `/redmine-workbench` 时，`./styles/tokens.css` 与 `./core/api-client.js` 被解析为根路径 `/styles/...`、`/core/...` 返回 404。
  - **原因**：`src/routes.js` 直接返回 `index.html` 而未将 `/redmine-workbench` 重定向至 `/redmine-workbench/`。
  - **影响版本**：`v0.1.0`。已对无尾斜杠路径返回 `302` 重定向并保留查询参数。
- **`GET /api/redmine/timesheet` 缺省日期参数返回 500**
  - **现象**：不传 `from`/`to` 请求 `/api/redmine/timesheet` 时返回 `500 INTERNAL_ERROR`。
  - **原因**：`src/routes.js` 将空串透传给 `getTimesheetRange`。
  - **影响版本**：`v0.1.0`。缺省 `from`/`to` 时已默认取 `Asia/Shanghai` 当日日期。

### Other changes and upgrade steps
- Verified end-to-end isolated installation and real Chromium workbench/API flows against both `@deepseek-ai/dsh@0.3.0-rc.1` and `@deepseek-ai/dsh@0.3.0-rc.4` (Node 24, zero shims, zero console/page errors).
- Added T-24 regression tests covering empty-string env fallback, strict browser `fetch` receiver binding, `/redmine-workbench` 302 redirect, default timesheet date, and `ctx.webServer` peer authentication + CSRF enforcement.
- Concrete upgrade command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.1.tgz`

## [0.1.0] - 2026-12-21

### New features
- Initial Scutech Redmine (`dbackup2`, `project_id=13`) full-stack plugin for DeepSeek Harness (`@deepseek-ai/dsh` `>=0.3.0-rc.1 <0.3.1-0`) with zero runtime npm dependencies.
- Standalone Redmine Workbench (`/redmine-workbench`) with Light/Dark semantic tokens (`web/styles/tokens.css`), custom WAI-ARIA listbox controls, unified `Escape` overlay stack, primary (`just_assigned_to_me`) vs multi-assignee (`cf_106`) queue triage, guarded status transitions, Task Hierarchy roll-up tree, and `UTC+8` Daily Timesheet ledger.
- Chat Companion Bar (`web/views/companion-bar.js`) synchronized with DSH `0.3.x` `ctx.sessionProjections.register('redmineSession', ...)` with `rev`-guarded session binding and timer staging.
- 5 conversational agent tools (`redmine_get_issue_context`, `redmine_update_issue`, `redmine_add_comment`, `redmine_create_test_subissue`, `redmine_log_time`) and 14 `/api/redmine/*` HTTP route descriptors.
- Server-side security perimeter (`src/security.js`): `X-Redmine-API-Key` memory isolation with cross-origin redirect credential stripping, DNS Rebinding Host check + fail-closed CSRF gate (`X-Dsh-Redmine-Client: 1` + same-origin `Origin` / `Sec-Fetch-Site`), sandboxed attachment proxy (`CSP: sandbox` + `nosniff`), and opt-in self-hosted Kroki Base64 SVG `<img>` rendering.
- Read-only auto-redacting live probe (`scripts/probe-scutech-instance.mjs`), DSH static invariant checker (`scripts/sync-dsh-version.mjs`), and 22-case `node:test` verification suite (`T-01` through `T-23`).

### Fixed bugs
- None.

### Other changes and upgrade steps
- Rewrote `README.md` to align all documented routes (`/api/redmine/*`, `/redmine-workbench`), agent tools (`redmine_*`), projection ID (`redmineSession`), and `ctx.config` options with source implementation.
- Added `CHANGELOG.md`, repository governance rules (`.rules/`), and GitHub Actions workflows (`verify.yml`, `release.yml`, `dsh-upstream-sync.yml`).
- Local installation command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.0.tgz`
