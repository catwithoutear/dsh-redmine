# `redmineSession` Session Projection Contract (`v1-provisional`)

> **Contract Stability**: **`v1-provisional`** (provisional, not yet frozen).
> Per the `0.2.x` Roadmap, this schema remains provisional until at least one external read-only consumer (for example, `dsh-keystone` once external fact connectors are enabled) completes a real integration verifying single- vs multi-issue binding boundaries. During `0.2.x`, all changes MUST be **additive-only** — existing keys will never be removed or renamed.

---

## 1. Registration & Key

| Property | Value |
| :--- | :--- |
| Projection Key | `redmineSession` |
| `schemaVersion` | `1` |
| `contractStability` | `'v1-provisional'` |
| Host Registration | `await ctx.sessionProjections.register({ key: 'redmineSession', stateVersion: 1, stateSchema, init, apply })` |
| Disposal | Cleaned up strictly via Cordis v4 `ctx.effect(...)` |

---

## 2. Snapshot Schema (`RedmineSessionProjection`)

### Unbound Empty State
When a DSH session has no bound Redmine issue:

```json
{
  "schemaVersion": 1,
  "contractStability": "v1-provisional",
  "rev": 1,
  "hasWorkspace": false,
  "instanceBaseUrl": "https://redmine.example.com/",
  "projectId": null,
  "issueId": null,
  "updatedOn": null,
  "boundIssue": null,
  "linkedTaskGroup": [],
  "timer": {
    "running": false,
    "accumulatedSec": 0,
    "lastResumedAtMs": null,
    "serverNowMs": 1766563200000
  }
}
```

### Bound State

```json
{
  "schemaVersion": 1,
  "contractStability": "v1-provisional",
  "rev": 2,
  "hasWorkspace": true,
  "instanceBaseUrl": "https://redmine.example.com/",
  "projectId": 13,
  "issueId": 160000,
  "updatedOn": "2026-12-24T08:00:00Z",
  "boundIssue": {
    "id": 160000,
    "projectId": 13,
    "projectName": "DemoApp",
    "trackerName": "Bug",
    "subject": "Example issue subject",
    "statusId": 2,
    "statusName": "In Progress",
    "statusLabelZh": "进行中",
    "branch": "feat/example",
    "readiness": "ready",
    "updatedOnUtc": "2026-12-24T08:00:00Z"
  },
  "linkedTaskGroup": [],
  "timer": {
    "running": false,
    "accumulatedSec": 0,
    "lastResumedAtMs": null,
    "serverNowMs": 1766563200000
  }
}
```

### Field Reference

| Field | Type | Guarantees |
| :--- | :--- | :--- |
| `schemaVersion` | `1` | Always `1` for `v1-provisional`. |
| `contractStability` | `'v1-provisional'` | Explicitly flags transitional stability before formal freeze. |
| `rev` | `number` | Monotonic optimistic-concurrency revision incremented on every binding/timer commit. |
| `hasWorkspace` | `boolean` | Whether the DSH session currently has a resolved local workspace root. |
| `instanceBaseUrl` | `string` | Normalized Redmine base URL with trailing slash (or `''` if unconfigured). Never includes credentials or `apiKey`. |
| `projectId` | `number \| null` | Numeric Redmine project ID of the bound issue, or `null` when unbound. |
| `issueId` | `number \| null` | Numeric Redmine issue ID of the bound issue, or `null` when unbound. |
| `updatedOn` | `string \| null` | ISO-8601 `updated_on` timestamp of the bound issue at binding time, or `null` when unbound. |
| `boundIssue` | `object \| null` | Detailed summary of the bound issue (`null` when unbound). Contains `id`, `projectId`, optional `projectName`, `trackerName`, `subject`, `statusId`, `statusName`, `statusLabelZh`, `branch`, `readiness`, `updatedOnUtc`, and optional `parentSummary`. |
| `linkedTaskGroup` | `Array<object>` | Flattened related subtree/blocker summaries (empty array `[]` when unbound). |
| `timer` | `object` | Session work-timer state (`running`, `accumulatedSec`, `lastResumedAtMs`, `serverNowMs`). |

---

## 3. Cross-Host Read Compatibility (`0.2.3+` / `0.3.0-rc.1` and Legacy)

External consumers should import `readRedmineSessionProjection` and the `REDMINE_SESSION_*` constants from the package entry (`import { readRedmineSessionProjection, REDMINE_SESSION_PROJECTION_KEY } from 'dsh-redmine'`), which accepts either a DSH `session` object or a string `sessionId` and transparently supports:

1. **DSH `0.2.3+` / `0.3.0-rc.1` `ctx` or `ctx.sessionProjections.getProjections(session, ['redmineSession'])`**:
   - Passes the 2-argument call `(sessionOrId, ['redmineSession'])` and unwraps `{ values: { redmineSession: state } }` (as well as `Map` or plain `{ redmineSession: state }` shapes).
2. **Async `sessionProjections.register()` handle & legacy `stateOf` / `getState` hosts**:
   - Reads `handle.stateOf(session)` / `registry.stateOf(sessionOrId, 'redmineSession')` / `registry.getState(...)` / `handle.get(sessionId)`.
3. **Fail-Safe Normalization**:
   - Wraps every host read in `try/catch` (never throws) and returns `null` when absent or invalid.
   - Rejects boolean coercion on `issueId` / `projectId` and backfills `schemaVersion`, `contractStability`, `instanceBaseUrl`, `projectId`, `issueId`, and `updatedOn` from `boundIssue` if reading a pre-`v0.2.4` snapshot.

---

## 4. Security & Privacy Boundaries

- The projection MUST NEVER contain `apiKey`, HTTP headers, cookies, or credential records.
- `redmineSession` is strictly per-session state; switching projects in the Workbench UI never overwrites another session's `redmineSession` projection.
