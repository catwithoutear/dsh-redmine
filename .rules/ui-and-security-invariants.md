# `.rules/ui-and-security-invariants.md` — UI/UX Design Tokens & Security Invariants

## 1. UI/UX & Accessibility Invariants (`web/**` & `docs/interactive-prototype.html`)

Every change touching `web/styles/tokens.css`, `web/core/*.js`, `web/views/*.js`, `web/index.html`, or `docs/interactive-prototype.html` MUST preserve these audited invariants:

1. **Zero Hardcoded Colors in JS Views** (enforced by `npm run check:dsh`):
   - `web/core/*.js` and `web/views/*.js` MUST NOT contain any `#hex` literal (`#fff`, `#1e293b`, etc.) or `rgb()` / `rgba()` call.
   - Define all colors as semantic CSS Custom Properties in `web/styles/tokens.css` under both `:root` (Light) and `[data-theme="dark"]` (Dark).
2. **WCAG 2.1 AA Contrast**:
   - Text tokens (`--rm-text-primary`, `--rm-text-secondary`, `--rm-text-muted`, status badge foregrounds) MUST maintain `>= 4.5:1` contrast against their paired surface token in both Light and Dark themes.
   - Interactive input borders, focus rings (`--rm-focus-ring`), and progress bar fills MUST maintain `>= 3.0:1` contrast.
3. **Custom WAI-ARIA Listbox & Modal Stack**:
   - **Zero native HTML `select` elements** in `web/` (enforced by `npm run check:dsh`, including inside comments—write `HTML select` without angle brackets in JS comments). Use the custom keyboard-navigable WAI-ARIA listbox (`role="listbox"`, `aria-expanded`, `ArrowUp`/`ArrowDown`/`Enter`/`Escape`).
   - **Unified `Escape` Overlay Stack (`web/core/overlay-stack.js`)**: Pressing `Escape` while an inner dropdown listbox is open inside a modal or drawer MUST close **only** the topmost open dropdown—never tearing down the parent modal and losing unsaved form input.
4. **Typography, Icons & Plain Chinese Copy**:
   - **Zero Emojis** anywhere in UI templates—use crisp inline SVG strokes (`stroke="currentColor"`).
   - **Zero `U+00B7` middle-dot glyphs** (enforced by `npm run check:dsh`)—use explicit flex gaps or CSS borders/dividers so Windows/Linux CJK encodings never render mojibake.
   - **Natural Plain Chinese Labels**: Write user-facing buttons, tabs, empty states, and tooltips in natural engineer-friendly Chinese (`归属于我`, `多人协作`, `任务层级`, `每日工时`, `状态流转`, `登记工时`). Never leak internal protocol jargon (`INV-4`, `CAS`, `cf_106`, `SessionProjection`, `RFC`) into visible UI copy.
5. **Proactive Headless Browser Dogfooding**:
   - Whenever `web/**` changes, load the workbench in a headless browser, toggle Light/Dark mode, open an issue detail drawer, test `Escape` inside an open dropdown, and verify zero console errors or text overflow before handing off.
6. **Frontend Single-File Soft Limit**:
   - Every frontend `.js` module under `web/` and `src/client*` (`web/**/*.js`, `src/client/**/*.js`, `src/client-entry.js`) MUST stay `<= 800` lines (target `<= 600` lines per module).
7. **Bundle Concatenation & ESM Whitelist (`scripts/build-client.mjs`)**:
   - `JS_SOURCES` MUST form a strict bottom-up **DAG** (every dependency ordered strictly before its dependents; zero circular ESM imports).
   - Zero top-level identifier collisions across all files in `JS_SOURCES` (all concatenated chunks share one `'use strict'` `factory(require)` scope in `client.js`).
   - Enforced strict ESM syntax whitelist (`validateModuleSyntaxForBundle`):
     - Allowed `import`: ONLY unaliased named imports (`import { a, b } from '...';`, multi-line braces allowed, optional semicolon, NO trailing non-whitespace or comments on the closing line). Default, side-effect, namespace (`import * as`), and aliased (`as`) imports are forbidden.
     - Allowed `export`: ONLY inline `export [async] function`, `export class`, `export const`, `export let`, or `export var` declarations. `export default`, `export *`, and `export { ... }` are forbidden.

---

## 2. Non-Negotiable Security & Concurrency Invariants (`INV-1` – `INV-6`)

1. **`INV-1` Credential Isolation & Redirect Stripping**:
   - `X-Redmine-API-Key` exists strictly inside `src/adapters/scutech-redmine-client.js` in Node memory.
   - Never echo `apiKey` in `GET /api/health`, `SessionProjection` state, error messages, or logs.
   - Upstream HTTP redirects (`301/302/303/307/308`) are handled manually (`redirect: 'manual'`); if a redirect crosses origin (`protocol + host`), strip `X-Redmine-API-Key`, `Authorization`, and `Cookie` immediately.
2. **`INV-2` Fail-Closed Mutation CSRF Gate**:
   - Every non-`GET`/`HEAD` route under `/plugins/dsh-redmine/api/*` is gated by `RouteSecurityGuard`: validated `Host` (loopback/explicit allowlist in passwordless mode; invalid format and duplicate headers rejected), `Sec-Fetch-Site` limited to `same-origin` / `none` (any other value fails closed unconditionally), validated same-host `Origin` (HTTP(S) only, no credentials, `X-Forwarded-Proto` support for HTTPS reverse proxies), and duplicate-header rejection for `host`, `origin`, `sec-fetch-site`, and `x-dsh-redmine-client`.
   - When both `Origin` and `Sec-Fetch-Site` are absent (or `Sec-Fetch-Site: none` without `Origin`), requests must carry `X-DSH-Redmine-Client: 1` as the non-simple-header CSRF proof. Requests lacking both a same-origin proof and a valid client header fail closed with `403 CSRF_REJECTED`.
   - Agent tool `redmine_apply_transition` independently requires `confirmed === true` in tool parameters.
3. **`INV-3` Safe Attachment Download Proxy**:
   - `GET /api/attachments/:id/download` verifies project/issue reachability first, validates upstream attachment host against `baseUrl` (or configured attachment allowlist), enforces size/timeout caps, and forces `Content-Disposition: attachment; filename*=UTF-8''...`, `X-Content-Type-Options: nosniff`, and `Content-Security-Policy: sandbox`.
4. **`INV-4` Zero-XSS Diagram Rendering**:
   - Never inject raw third-party or Kroki `<svg>` markup inline into the DOM.
   - Only invoke Kroki when `REDMINE_KROKI_BASE_URL` is explicitly configured (preventing silent intranet diagram leaks to public `kroki.io`), strip `<script>`, `<foreignObject>`, and `on*` attributes, and emit `<img src="data:image/svg+xml;base64,...">`.
5. **`INV-5` Optimistic Concurrency Without `lock_version`**:
   - Every issue mutation (`PUT /issues/:id.json`) executes a fresh detail read immediately before write and compares `expectedUpdatedOn` + `expectedFingerprint` (`statusId:assignedToId:doneRatio:fixedVersionId:spentHours`). On mismatch, abort with `409 ISSUE_CONCURRENT_MODIFIED` and return the fresh snapshot.
6. **`INV-6` DSH `0.3.x` SessionProjection API**:
   - Register projections via `await ctx.sessionProjections.register(...)` (never call deprecated `ctx.sessionProjections.stateOf`).
