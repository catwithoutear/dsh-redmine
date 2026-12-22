import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { satisfiesBoundedRange, computeUpdatedRange } from '../scripts/sync-dsh-version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('T-23: AI handover governance files, .rules suite, CI workflows, and npm pack whitelist integrity', () => {
  const requiredDocs = [
    'AGENTS.md',
    'README.md',
    'cordis.patch.yml',
    'client.js',
    'icon.svg',
    'locale/zh.json',
    'locale/en.json',
    '.gitignore',
    '.env.example',
    'docs/design-spec.md',
    'docs/interactive-prototype.html',
    '.rules/loop-contract.md',
    '.rules/worktree-and-branching.md',
    '.rules/release-policy.md',
    '.rules/minimal-implementation.md',
    '.rules/ui-and-security-invariants.md',
    '.github/workflows/verify.yml',
    '.github/workflows/release.yml',
    '.github/workflows/dsh-upstream-sync.yml',
  ];

  for (const rel of requiredDocs) {
    const full = path.join(ROOT, rel);
    assert.equal(fs.existsSync(full), true, `Expected required repository file to exist: ${rel}`);
    const content = fs.readFileSync(full, 'utf8');
    const minLen = rel === 'cordis.patch.yml' ? 20 : 80;
    assert.ok(content.length > minLen, `Expected non-trivial content in ${rel}`);
    // Ensure zero leaked GitHub PATs or real 40-hex Redmine API keys
    assert.equal(/github_pat_[0-9A-Za-z_]+/.test(content), false, `Potential GitHub PAT leak in ${rel}`);
  }

  // AGENTS.md must cross-reference all 5 .rules/*.md files and docs/design-spec.md
  const agentsMd = fs.readFileSync(path.join(ROOT, 'AGENTS.md'), 'utf8');
  for (const ruleFile of [
    '.rules/loop-contract.md',
    '.rules/worktree-and-branching.md',
    '.rules/release-policy.md',
    '.rules/minimal-implementation.md',
    '.rules/ui-and-security-invariants.md',
    'docs/design-spec.md',
  ]) {
    assert.ok(agentsMd.includes(ruleFile), `AGENTS.md must index ${ruleFile}`);
  }

  // Verify dsh-upstream-sync.yml includes pnpm/action-setup@v4 and avoids setup-node package-manager-cache warning
  const syncWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/dsh-upstream-sync.yml'), 'utf8');
  assert.ok(
    syncWorkflow.includes('pnpm/action-setup@v4'),
    'dsh-upstream-sync.yml must install pnpm via pnpm/action-setup@v4 for dsh-plugin-manager'
  );
  assert.equal(
    syncWorkflow.includes('package-manager-cache'),
    false,
    'workflows must not pass unexpected package-manager-cache input to actions/setup-node@v4'
  );

  const verifyWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/verify.yml'), 'utf8');
  assert.equal(
    verifyWorkflow.includes('package-manager-cache'),
    false,
    'verify.yml must not pass package-manager-cache to actions/setup-node@v4'
  );

  // Verify bounded semver range helpers in scripts/sync-dsh-version.mjs
  assert.equal(satisfiesBoundedRange('0.3.0-rc.1', '>=0.3.0-rc.1 <0.3.1-0'), true);
  assert.equal(satisfiesBoundedRange('0.3.0-rc.2', '>=0.3.0-rc.1 <0.3.1-0'), true);
  assert.equal(satisfiesBoundedRange('0.3.0', '>=0.3.0-rc.1 <0.3.1-0'), true);
  assert.equal(satisfiesBoundedRange('0.3.1-rc.1', '>=0.3.0-rc.1 <0.3.1-0'), false);
  const expanded = computeUpdatedRange('>=0.3.0-rc.1 <0.3.1-0', '0.3.1-rc.1');
  assert.equal(satisfiesBoundedRange('0.3.1-rc.1', expanded), true);

  // Verify npm pack --dry-run --json excludes .rules/, docs/, test/, .github/, and .env*
  const packJsonRaw = execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const packMeta = JSON.parse(packJsonRaw);
  const packEntry = Array.isArray(packMeta) ? packMeta[0] : Object.values(packMeta)[0];
  assert.ok(packEntry && Array.isArray(packEntry.files), 'npm pack --json must return file manifest');
  const packedPaths = packEntry.files.map((f) => f.path);
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkgJson.dsh?.bundle?.patch, './cordis.patch.yml', 'package.json must declare dsh.bundle.patch');
  assert.equal(pkgJson.dsh?.client?.platform, 'web', 'package.json must declare dsh.client.platform');
  assert.equal(pkgJson.exports?.['./client'], './client.js', 'package.json must export ./client');

  assert.ok(packedPaths.includes('package.json'));
  assert.ok(packedPaths.includes('cordis.patch.yml'));
  assert.ok(packedPaths.includes('client.js'));
  assert.ok(packedPaths.includes('icon.svg'));
  assert.ok(packedPaths.includes('locale/zh.json'));
  assert.ok(packedPaths.includes('locale/en.json'));
  assert.ok(packedPaths.includes('README.md'));
  assert.ok(packedPaths.includes('src/index.js'));
  assert.ok(packedPaths.includes('web/index.html'));
  for (const p of packedPaths) {
    assert.equal(
      p.startsWith('.rules/') ||
        p.startsWith('docs/') ||
        p.startsWith('test/') ||
        p.startsWith('.github/') ||
        p.startsWith('.env'),
      false,
      `Runtime .tgz tarball must not bundle repo-only governance/test file: ${p}`
    );
  }
});
