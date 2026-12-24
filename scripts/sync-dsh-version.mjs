#!/usr/bin/env node
/**
 * scripts/sync-dsh-version.mjs
 * Zero-dependency upstream DeepSeek Harness (`@deepseek-ai/dsh` 0.3.x) compatibility audit & range updater.
 *
 * Modes:
 *   --self-check                 Offline static invariant audit (private:true, zero runtime deps, engines.dsh, UI token hygiene)
 *   --probe-npm [--include-alpha] Query npm registry dist-tags for `@deepseek-ai/dsh` and inspect coverage against engines.dsh
 *   --target <version>           Update package.json `engines.dsh` upper bound to include a verified `<version>`
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildClientSource } from './build-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PKG_PATH = path.join(ROOT, 'package.json');
const NPM_REGISTRY_URL = 'https://registry.npmjs.org/@deepseek-ai%2Fdsh';

function parseSemver(raw) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(raw || '').trim());
  if (!m) return null;
  return {
    raw: String(raw).trim().replace(/^v/, ''),
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum && !bNum) return -1;
  if (!aNum && bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(aRaw, bRaw) {
  const a = typeof aRaw === 'object' ? aRaw : parseSemver(aRaw);
  const b = typeof bRaw === 'object' ? bRaw : parseSemver(bRaw);
  if (!a || !b) throw new Error(`Invalid semver comparison: ${aRaw} vs ${bRaw}`);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.prerelease.length) return -1;
    if (i >= b.prerelease.length) return 1;
    const diff = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function satisfiesBoundedRange(versionStr, rangeStr) {
  const v = parseSemver(versionStr);
  if (!v) return false;
  const tokens = String(rangeStr || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;
  for (const token of tokens) {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
    if (!m) return false;
    const op = m[1] || '=';
    const bound = parseSemver(m[2]);
    if (!bound) return false;
    const cmp = compareSemver(v, bound);
    if (op === '>=' && cmp < 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
  }
  return true;
}

export function computeUpdatedRange(currentRange, targetVersion) {
  const target = parseSemver(targetVersion);
  if (!target) throw new Error(`Invalid target version: ${targetVersion}`);
  const tokens = String(currentRange || '').trim().split(/\s+/);
  const lowerToken = tokens.find((t) => t.startsWith('>=')) || '>=0.3.0-rc.1';
  const nextMinorExclusive = `<${target.major}.${target.minor + 1}.0-0`;
  const nextPatchExclusive = `<${target.major}.${target.minor}.${target.patch + 1}-0`;
  const candidateRange =
    target.patch === 0 ? `${lowerToken} ${nextPatchExclusive}` : `${lowerToken} ${nextMinorExclusive}`;
  if (satisfiesBoundedRange(target.raw, candidateRange)) {
    return candidateRange;
  }
  return `${lowerToken} <=${target.raw}`;
}

function collectJsFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

function runStaticChecks(pkg) {
  const errors = [];
  if (pkg.private !== true) {
    errors.push('package.json must set "private": true for controlled tarball plugin distribution');
  }
  if (Object.keys(pkg.dependencies || {}).length !== 0) {
    errors.push('package.json "dependencies" must be empty (zero runtime npm dependencies invariant)');
  }
  const dshRange = String(pkg.engines?.dsh || '').trim();
  if (!dshRange.includes('0.3.') || (!dshRange.includes('<') && !dshRange.includes('<='))) {
    errors.push(`package.json engines.dsh (${dshRange}) must be an explicit bounded 0.3.x range`);
  }

  const jsFiles = [
    ...collectJsFilesRecursive(path.join(ROOT, 'web')),
    ...collectJsFilesRecursive(path.join(ROOT, 'src/client')),
    path.join(ROOT, 'src/client-entry.js'),
  ];
  const hexColorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(/;
  for (const full of jsFiles) {
    const src = fs.readFileSync(full, 'utf8');
    if (hexColorRe.test(src)) {
      errors.push(`Hardcoded color literal detected in ${path.relative(ROOT, full)} (must use tokens.css semantic variables)`);
    }
    if (src.includes('\u00b7')) {
      errors.push(`Risky U+00B7 middle-dot glyph detected in ${path.relative(ROOT, full)}`);
    }
    if (/<select\b/i.test(src)) {
      errors.push(`Native <select> detected in ${path.relative(ROOT, full)} (must use custom WAI-ARIA listbox)`);
    }
  }

  const clientOut = path.join(ROOT, 'client.js');
  if (!fs.existsSync(clientOut)) {
    errors.push('client.js is missing (run `npm run build:client`)');
  } else if (fs.readFileSync(clientOut, 'utf8') !== buildClientSource()) {
    errors.push('client.js is out of date with web/ or src/client* (run `npm run build:client`)');
  }
  return errors;
}

async function probeNpmRegistry(pkg, includeAlpha) {
  const res = await fetch(NPM_REGISTRY_URL, {
    headers: {
      Accept: 'application/vnd.npm.install-v1+json, application/json',
      'User-Agent':
        'Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)',
    },
  });
  if (!res.ok) {
    throw new Error(`npm registry probe failed with HTTP ${res.status}`);
  }
  const data = await res.json();
  const distTags = data['dist-tags'] || {};
  const tagCandidates = ['latest', 'rc', 'next'];
  if (includeAlpha) tagCandidates.push('alpha', 'canary');

  const versions = [];
  for (const tag of tagCandidates) {
    if (distTags[tag] && parseSemver(distTags[tag])) {
      versions.push(distTags[tag]);
    }
  }
  for (const ver of Object.keys(data.versions || {})) {
    const parsed = parseSemver(ver);
    if (!parsed) continue;
    if (!includeAlpha && parsed.prerelease.some((id) => /alpha|canary|dev/i.test(id))) {
      continue;
    }
    versions.push(parsed.raw);
  }
  const uniqueSorted = Array.from(new Set(versions)).sort(compareSemver);
  const highest = uniqueSorted[uniqueSorted.length - 1] || null;
  const currentRange = pkg.engines?.dsh || '';
  const alreadyCovered = highest ? satisfiesBoundedRange(highest, currentRange) : true;
  return {
    ok: true,
    currentRange,
    distTags,
    candidateVersion: highest,
    alreadyCovered,
    suggestedRange: highest && !alreadyCovered ? computeUpdatedRange(currentRange, highest) : currentRange,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));

  const targetIdx = args.indexOf('--target');
  if (targetIdx !== -1) {
    const targetVer = args[targetIdx + 1];
    if (!targetVer || !parseSemver(targetVer)) {
      console.error(`[dsh-sync:FAIL] Missing or invalid --target semver: ${targetVer || '(empty)'}`);
      process.exit(1);
    }
    const nextRange = computeUpdatedRange(pkg.engines?.dsh, targetVer);
    pkg.engines = { ...pkg.engines, dsh: nextRange };
    fs.writeFileSync(PKG_PATH, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({ ok: true, updatedVersion: targetVer, enginesDsh: nextRange }, null, 2));
    return;
  }

  if (args.includes('--probe-npm')) {
    const includeAlpha = args.includes('--include-alpha');
    const report = await probeNpmRegistry(pkg, includeAlpha);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const errors = runStaticChecks(pkg);
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`[dsh-sync:FAIL] ${err}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        plugin: pkg.name,
        version: pkg.version,
        engines: pkg.engines,
        peerDependencies: pkg.peerDependencies,
        zeroRuntimeDeps: true,
        zeroHardcodedViewColors: true,
      },
      null,
      2
    )
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[dsh-sync:FAIL] ${err?.message || err}`);
    process.exit(1);
  });
}
