# `.rules/worktree-and-branching.md` — Git Worktree, Branching & Human Stop-Gates

## 1. Dirty Working Tree Protection

Never clobber, stash-drop, or overwrite uncommitted work in the user's primary checkout:

1. Always run `git status --porcelain --untracked-files=all` before switching branches, pulling, or applying automated changes.
2. If the working tree is dirty with unrelated edits:
   - **Do NOT** run `git reset --hard`, `git checkout -- .`, or `git clean -fd`.
   - Create an isolated sibling worktree rooted at `origin/main`:
     ```bash
     git fetch origin main
     git worktree add ../dsh-redmine-<branch-slug> -b <type>/<branch-slug> origin/main
     ```
   - Execute, test, commit, and push from the isolated worktree, then clean up the worktree only after the branch is pushed and verified.

---

## 2. Branch Naming & Commit Hygiene

- **Protected Default Branch**: `main` is release-ready at all times. Direct pushes to `main` are reserved for initial bootstrap or explicitly approved release fast-forwards; routine work goes through topic branches and PRs:
  - `feat/<slug>` — New workbench views, routes, agent tools, or workflow guardrails
  - `fix/<slug>` — Bug fixes and adversarial/Codex review regressions
  - `chore/auto-dsh-<version>` — Automated or manual `@deepseek-ai/dsh` compatibility range updates
  - `docs/<slug>` — Design spec, `README.md`, `AGENTS.md`, or `.rules/` updates
- **Commit Granularity**:
  - Keep commits atomic and bisectable; every commit on a PR branch should pass `npm run check:dsh` and `npm test`.
  - Run `git status --porcelain --untracked-files=all` before committing so newly created subdirectories (`src/`, `web/`, `test/`) never hide untracked files or accidental scratch artifacts.

---

## 3. Human Confirmation Stop-Gates

Stop and ask the user explicitly before performing any of the following actions:

1. **Force-pushing** any shared branch (and **never** `git push --force` to `main`).
2. **Merging a Pull Request** into `main` (unless the user explicitly instructed in the current prompt to merge after CI + Codex review convergence).
3. **Creating or pushing a `v*` release tag** (which triggers `.github/workflows/release.yml` to publish release artifacts).
4. **Mutating local host state outside the repo**, including `~/.dsh` config files, local DSH plugin installations, or live write requests (`PUT` / `POST` / `DELETE`) against `https://redmine.scutech.com/redmine/`.
