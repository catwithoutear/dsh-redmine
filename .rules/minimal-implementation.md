# `.rules/minimal-implementation.md` — Zero-Dependency & Minimal Implementation Rules

## 1. Zero Runtime npm Dependencies (`"dependencies": {}`)

`dsh-redmine` ships as a self-contained `.tgz` plugin loaded directly into DeepSeek Harness:

- `package.json` `"dependencies"` MUST remain `{}` (enforced automatically by `npm run check:dsh`).
- Server modules (`src/**`, `scripts/**`) rely exclusively on Node.js `>=22.12.0` standard library modules (`node:http`, `node:https`, `node:url`, `node:crypto`, `node:fs`, `node:path`, `node:zlib`, `node:test`, native `fetch`).
- Host framework types (`@deepseek-ai/cordis`, `@deepseek-ai/schemastery`) are declared solely as optional `peerDependencies` provided by the DSH runtime, with graceful fallback schemas in `src/tools.js` so unit tests run completely standalone without installing DSH in `node_modules`.
- Frontend modules (`web/**`) use pure standard ES Modules, native DOM APIs, and CSS Custom Properties—no bundler (Webpack/Vite), no React/Vue runtime, and no CDN script fetches.

---

## 2. Clean 4-Layer Boundaries

Keep module responsibilities crisp and pure:

1. **`src/domain/*` is Pure & Deterministic**:
   - No `fetch`, no `fs` network side effects, no `process.env` reads, and no DOM globals.
   - Pass timestamps or `now` clocks explicitly (e.g., `timesheet-ledger.js` `UTC+8` date helpers) so every domain rule is 100% deterministic across arbitrary host `TZ` settings.
2. **`src/adapters/*` Owns External Wire Quirks**:
   - All Redmine REST URL resolution, `X-Redmine-API-Key` header handling, redirect credential stripping, timeout aborting, and Textile/Kroki encoding live in `src/adapters/*`.
3. **`src/routes.js` & `src/tools.js` Are Thin Orchestrators**:
   - Validate inputs, invoke `src/security.js` + `src/domain/*` + `src/adapters/*`, update `src/projections.js` when appropriate, and format structured responses (`{ ok, data/error, requestId }`). Never duplicate domain guardrail math inside route handlers or tool callbacks.

---

## 3. Surgical Changes & Mandatory Regression Tests

- Do not introduce speculative plugin hooks, unused configuration flags, or multi-project abstractions not backed by real `dbackup2` workflow requirements.
- Every bug fix, protocol edge case, or security hardening edit MUST be accompanied by a focused `node:test` test case in `test/dsh-redmine.test.js` or `test/adversarial-regressions.test.js` exercising the exact failure mode.
