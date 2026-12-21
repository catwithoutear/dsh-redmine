# `.rules/loop-contract.md` — Change Loop & Review Convergence Contract

## 1. Triage & `.changes/<slug>/` Scratchpad Protocol

Before modifying source files for any non-trivial feature, protocol change, or multi-file refactor:

1. **Classify `change_proposal`**:
   - **`change_proposal: yes`**: Changes to HTTP route contracts (`/plugins/dsh-redmine/api/*`), Agent Tool schemas (`redmine_*`), `SessionProjection` payload shape, `dbackup2` workflow guardrails (`src/domain/*`), or security boundary behavior (`src/security.js`).
     - Stage a brief design proposal in `.changes/<issue-or-slug>/proposal.md` (gitignored) or summarize the contract diff in chat, and **obtain human confirmation before implementing breaking behavior**.
   - **`change_proposal: no`**: Localized bug fixes, test additions, UI polish preserving existing tokens/contracts, documentation updates, or routine `engines.dsh` range bumps verified by `dsh plugin add`.
     - Proceed directly through reproduce -> fix -> regression test -> verify.

2. **Optional `.changes/<issue-or-slug>/` Layout** (for multi-step tasks, inspired by `agent-harness-core` & EGM):
   - `research.md`: Live Redmine telemetry snippets (redacted) or upstream `@deepseek-ai/dsh` source findings.
   - `proposal.md` / `design.md`: Contract boundaries, invariants affected, and explicit non-goals.
   - `tasks.md`: Slice-by-slice checklist (`- [ ]`, `- [/]`, `- [x]`).
   - `.changes/` is gitignored and never packed into `.tgz`; promote durable architectural decisions into `docs/design-spec.md`.

---

## 2. Independent Verification of Automated Reviews (Codex / Goldfish Critic)

When reviewing feedback from automated PR reviewers (such as Codex on GitHub PRs or zero-context Goldfish subagents), **never blindly apply suggested edits and never dismiss findings without proof**:

1. **Verify Against Primary Source First**:
   - Inspect the exact lines in `src/`, `web/`, `test/`, and `docs/design-spec.md` referenced by the comment.
   - Reproduce the scenario in a `node:test` case or verify whether an existing layer already enforces the invariant.

2. **Mandatory 4-Way Disposition**:
   Every review finding MUST receive an explicit, evidence-backed disposition:
   - **`PROPOSE FIX`**: Confirmed defect, race condition, edge-case bypass, or spec drift. Implement the minimal surgical fix AND add a `node:test` regression case that fails without the fix and passes with it.
   - **`CONTEST`**: The reviewer misread the code, missed an upstream guard, or assumed generic Redmine behavior contradicted by live Scutech telemetry. Reply with **exact file paths, line ranges, test names, or `docs/design-spec.md` sections**. Bare pushback like *"This was intentional"* without cited repository evidence is strictly forbidden.
   - **`ESCALATE`**: Resolving the trade-off requires external product intent, live Scutech Redmine admin confirmation, or human policy choice. Present the concrete options and wait for human direction.
   - **`DECLINE`**: Purely stylistic nit that increases complexity or violates `.rules/minimal-implementation.md` without improving correctness or readability. State the reason concisely.

---

## 3. Post-Critic Defensive Bloat Check

After converging multi-round review loops (especially 2+ rounds with Codex or Goldfish critics):

1. Audit `git diff origin/main...HEAD` for redundant double-validation, dead fallback branches, or speculative config knobs added purely to appease hypothetical critic prompts.
2. Confirm `package.json` `"dependencies"` remains `{}` (zero runtime npm packages).
3. Re-run the full 5-command verification suite in `AGENTS.md` Section 5 before declaring convergence.
