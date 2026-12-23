# AGENTS.md — `catwithoutear/dsh-redmine`

> Authoritative onboarding and operating contract for AI coding agents (`agy` / Google Antigravity, DeepSeek Harness, Codex, Claude Code) working in this repository.

## 1. Repository Identity & Mission

`dsh-redmine` is an **internal (`"private": true`), zero-runtime-dependency full-stack plugin** for **DeepSeek Harness (`@deepseek-ai/dsh` `0.3.x`)**, purpose-built for Scutech's (`鼎甲科技`) **DBackup (`dbackup2`, `project_id=13`)** Redmine workflow at `https://redmine.scutech.com/redmine/`.

It unifies three surfaces on top of a single server-side security and protocol guardrail layer:
1. **Standalone Redmine Workbench (`/plugins/dsh-redmine/`)**: Queue triage (`归属于我` vs `cf_106` `多人协作`), detail inspection, `New -> In Progress -> Resolved -> Closed` guarded transitions, Task Hierarchy tree (`#parent` -> sub-tasks spent/estimated roll-up), and Daily Timesheet (`8.0h` target ledger).
2. **Chat Companion Bar (`web/views/companion-bar.js`)**: Embedded context strip inside DSH conversations bound to `dsh-redmine:active-issue` via `ctx.sessionProjections.register(...)`.
3. **5 Conversational Agent Tools (`src/tools.js`)**: `redmine_my_queue`, `redmine_inspect_issue`, `redmine_prepare_transition`, `redmine_apply_transition` (gated by `confirmed === true`), and `redmine_log_time`.

---

## 2. Mandatory Read-Before-Edit Routing (`.rules/`)

Before making changes, creating branches, responding to automated PR reviews, or cutting releases, **read the matching rule file in `.rules/`**:

| Task / Trigger | Mandatory Rule Document |
| :--- | :--- |
| Planning features, bug fixes, `.changes/` artifacts, or handling Codex / reviewer feedback | [`.rules/loop-contract.md`](.rules/loop-contract.md) |
| Checking working tree cleanliness, creating branches / git worktrees, or hitting human stop-gates | [`.rules/worktree-and-branching.md`](.rules/worktree-and-branching.md) |
| Bumping versions, writing PR / tag notes, packing `.tgz`, or updating `engines.dsh` | [`.rules/release-policy.md`](.rules/release-policy.md) |
| Adding modules, refactoring domain logic, or writing tests without dependency bloat | [`.rules/minimal-implementation.md`](.rules/minimal-implementation.md) |
| Touching `web/**`, `src/security.js`, `src/routes.js`, `src/adapters/**`, or UI styles/copy | [`.rules/ui-and-security-invariants.md`](.rules/ui-and-security-invariants.md) |
| Verifying full architecture, API envelopes, data models, and Phase 0 live telemetry | [`docs/design-spec.md`](docs/design-spec.md) |

---

## 3. Architecture & File Ownership Map

Strict 4-layer unidirectional dependency flow (`web/` -> `src/{routes,tools,projections,index}.js` -> `src/domain/*` -> `src/adapters/*`):

| Path | Layer & Responsibility | Key Invariants |
| :--- | :--- | :--- |
| `src/index.js` | Cordis plugin entry (`name: 'dsh-redmine'`, `inject`) | Registers session projection (`await ctx.sessionProjections.register(...)`), HTTP routes, static assets, and 5 agent tools |
| `src/config.js` | Runtime config & credential loader | Priority: `ctx.config` -> `process.env`; enforces `/redmine/` trailing-slash URL normalization; never serializes `apiKey` |
| `src/constants.js` | Calibrated `dbackup2` (`id=13`) schema constants | 6 live statuses (`1,2,3,4,5,17`), `cf_106` multi-assignee, `cf_146` `"Reopened 原因 "` (with trailing space!), 15 activities, 8 container issues |
| `src/security.js` | Inbound & outbound security perimeter | `Host` fence + `Origin` / `Sec-Fetch-Site` or `X-DSH-Redmine-Client: 1` fail-closed CSRF gate, rate limiter, attachment `CSP: sandbox` + `nosniff`, Kroki Base64 SVG sanitizer |
| `src/projections.js` | DSH `0.3.x` SessionProjection manager | Binds active Redmine issue card per `sessionId` (`dsh-redmine:active-issue`) without leaking credentials |
| `src/routes.js` | 13 `/plugins/dsh-redmine/api/*` endpoints | Structured `{ ok, data/error, requestId }` JSON envelopes; server-side active-version filter (`status === 'open'`) |
| `src/tools.js` | 5 DSH conversational agent tools | `redmine_apply_transition` requires `confirmed === true` + fresh `expectedUpdatedOn` + `expectedFingerprint` |
| `src/domain/guardrail-service.js` | Pure business rule engine | Container issue block (`CONTAINER_ISSUE_DIRECT_LOG_FORBIDDEN`), terminal reopen guard (`cf_146`), multi-assignee (`cf_106`) identity distinction |
| `src/domain/transition-validator.js` | Read-before-write CAS & transition matrix | Validates against Redmine `allowed_statuses` + fallback matrix; detects concurrent conflict via `updated_on` & 5-tuple fingerprint |
| `src/domain/hierarchy-aggregator.js` | Parent/sub-task roll-up builder | Bounded concurrency (`<= 4`) detail hydration (`children` + `relations`), self-hours vs aggregated total-hours roll-up |
| `src/domain/timesheet-ledger.js` | Daily timesheet & `UTC+8` date engine | Deterministic `Asia/Shanghai` (`UTC+8`) date arithmetic regardless of host `TZ`; `8.0h` daily target gap calculation |
| `src/domain/triage-note-store.js` | Ephemeral local triage draft store | Keeps unsubmitted notes/root-cause drafts distinct from committed Redmine journals |
| `src/adapters/scutech-redmine-client.js` | Scutech Redmine REST adapter | Relative path resolution preserving `/redmine/`; manual redirect handling that strips `X-Redmine-API-Key` on cross-origin hops |
| `src/adapters/textile-macro-codec.js` | Textile / Markdown / PlantUML codec | Safe HTML escaping + fenced/macro diagram extraction -> optional self-hosted Kroki -> `data:image/svg+xml;base64,...` `<img>` |
| `web/styles/tokens.css` | Light/Dark semantic design tokens | Single source of truth for all colors; WCAG 2.1 AA contrast (`>= 4.5:1` text, `>= 3.0:1` borders) |
| `web/core/{api-client,overlay-stack}.js` | Browser API wrapper & modal stack | Injects `X-DSH-Redmine-Client: 1` on writes; unified `Escape` top-layer-only modal/popover dismissal |
| `web/views/{workbench,companion-bar}.js` | Dual-mode UI views | Zero hardcoded `#hex`/`rgb()`, custom WAI-ARIA listbox (zero native `<select>`), natural plain Chinese copy |
| `scripts/probe-scutech-instance.mjs` | Auto-redacting read-only live probe | `GET`-only live Scutech Redmine schema/capability verifier (`--self-test` offline mode) |
| `scripts/sync-dsh-version.mjs` | Static gate & upstream DSH range tool | Verifies package invariants, UI token hygiene, and `@deepseek-ai/dsh` `0.3.x` semver coverage |

---

## 4. Scutech Redmine (`dbackup2`) Protocol Landmines (Verified Live)

Never assume generic Redmine defaults where live `https://redmine.scutech.com/redmine/` telemetry proved otherwise:

1. **Sub-URI `/redmine/` Preservation**: Never resolve paths starting with a leading `/` against `new URL('/issues.json', baseUrl)`—that silently drops `/redmine/` and hits `404`. Always pass relative resource paths (`issues.json`) against a trailing-slash-normalized `baseUrl`.
2. **No `lock_version` in REST Payloads**: `GET /redmine/issues/:id.json` does **not** return `lock_version`. Optimistic concurrency MUST compare `updated_on` plus the 5-tuple structural fingerprint (`statusId`, `assignedToId`, `doneRatio`, `fixedVersionId`, `spentHours`).
3. **Custom Field Quirks**:
   - `cf_106` (`"指派给(多人)"`): `multiple: true`, returns an `Array<string>` of user IDs. Distinguish `just_assigned_to_me=1` (primary owner) from `cf_106`-only participation.
   - `cf_146` (`"Reopened 原因 "`): Notice the **trailing space** in the live field name; match by numeric `id === 146` first!
4. **Batch `include=children` Ignored**: `GET /redmine/issues.json?issue_id=a,b&include=children,relations` honors `relations` (`true`) but ignores `children` (`false`). Always discover children via `parent_id=<rootId>` or individual `GET /redmine/issues/:id.json?include=children,relations` (`concurrency <= 4`).
5. **75 Versions (`67` Closed/Locked, `8` Open)**: `GET /redmine/projects/13/versions.json` returns all historical versions; filter `status === 'open'` for active target-version pickers while preserving closed versions on historical issues.
6. **Time Entries Native `user_id=me`**: Server natively honors `user_id=me`, while `timesheet-ledger.js` keeps a defense-in-depth `entry.user.id === currentUser.id` guard so foreign project entries never pollute personal `8.0h` totals.

---

## 5. Mandatory Verification Commands

Every code or configuration change MUST pass all 5 local gates before committing, opening a PR, or packaging:

```bash
npm run check:dsh
npm run probe:self-test
npm test
npm pack --dry-run --ignore-scripts
git diff --check
```

If you touch `web/**` (`tokens.css`, `web/core/*.js`, `web/views/*.js`, `web/index.html`, or `docs/interactive-prototype.html`), you MUST also dogfood the rendered UI in a headless browser (verifying Light + Dark themes, keyboard `Escape` stack behavior, custom listbox focus, and zero console/page errors) before handing off to the user.

---

## 6. Hard Stop-Gates (Human Confirmation Required)

- **Credentials**: Never commit, log, echo, or hardcode a real `REDMINE_API_KEY`, internal session cookie, or personal GitHub PAT anywhere in tracked files, tests, commit messages, or PR descriptions.
- **Git & Releases**: Never force-push `main`, never auto-merge a PR without completing verification & explicit user instruction, and never push a `v*` release tag or publish to public npm (`"private": true` is permanent).
- **Host Environment**: Never directly modify the user's `~/.dsh` runtime configuration or installed plugins without explicit confirmation.
