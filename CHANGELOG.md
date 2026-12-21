# Changelog

All notable changes to `dsh-redmine` will be documented in this file.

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
