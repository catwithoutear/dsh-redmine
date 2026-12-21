# Changelog

All notable changes to `dsh-redmine` will be documented in this file.

## [0.1.0] - 2026-12-21

### New features
- Initial dual-mode Scutech Redmine (`dbackup2`, `project_id=13`) plugin for DeepSeek Harness (`@deepseek-ai/dsh` `>=0.3.0-rc.1 <0.3.1-0`) with zero runtime npm dependencies.
- Standalone Redmine Workbench (`/plugins/dsh-redmine/`) with Light/Dark semantic tokens (`web/styles/tokens.css`), custom WAI-ARIA listbox controls, unified `Escape` overlay stack, primary (`just_assigned_to_me`) vs multi-assignee (`cf_106`) queue triage, guarded status transitions, Task Hierarchy roll-up tree, and `UTC+8` 8.0h Daily Timesheet ledger.
- Chat Companion Bar (`web/views/companion-bar.js`) synchronized with DSH `0.3.x` `ctx.sessionProjections.register('dsh-redmine:active-issue', ...)`.
- 5 conversational agent tools (`redmine_my_queue`, `redmine_inspect_issue`, `redmine_prepare_transition`, `redmine_apply_transition` gated by `confirmed: true` + read-before-write CAS, and `redmine_log_time` with container issue guardrails).
- Server-side security perimeter (`src/security.js`): `X-Redmine-API-Key` memory isolation with cross-origin redirect credential stripping, fail-closed CSRF gate (`Origin` + `X-Dsh-Redmine-Client: 1`), sandboxed attachment proxy (`CSP: sandbox` + `nosniff`), and opt-in self-hosted Kroki Base64 SVG `<img>` rendering.
- Read-only auto-redacting live probe (`scripts/probe-scutech-instance.mjs`), DSH static invariant checker (`scripts/sync-dsh-version.mjs`), and 22-case `node:test` verification suite (`T-01` through `T-23`).

### Fixed bugs
- None.

### Other changes and upgrade steps
- Repository governance rules (`.rules/`), `AGENTS.md`, and GitHub Actions workflows (`verify.yml`, `release.yml`, `dsh-upstream-sync.yml`).
- Local installation command:
  `dsh plugin --profile web add ./dsh-redmine-0.1.0.tgz`
