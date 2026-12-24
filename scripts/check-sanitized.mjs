#!/usr/bin/env node
/**
 * scripts/check-sanitized.mjs
 * Layered sanitization & de-hardcoding CI gate for `dsh-redmine`.
 * Contains ZERO plaintext proprietary domains, company names, or internal project codenames.
 *
 * Scans:
 * - Production surface (`src/`, `web/`, `locale/`, `scripts/`, `package.json`, `README.md`, `.env.example`):
 *   1. Blocks literal `cf_<digits>` hardcoded custom field keys.
 *   2. Blocks non-empty hardcoded DEFAULT_BASE_URL / DEFAULT_PROJECT_KEY or non-zero DEFAULT_PROJECT_ID.
 *   3. Blocks non-allowlisted external URLs / SCP git remotes.
 *   4. Blocks proprietary legacy tokens via one-way SHA-256 token hashes.
 * - Test surface (`test/`):
 *   1. Blocks non-allowlisted external URLs / SCP git remotes.
 *   2. Blocks proprietary legacy tokens via one-way SHA-256 token hashes.
 *   (Allows synthetic dynamic `cf_${id}` fixtures and allowlisted `*.example.com` / loopback hosts.)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// One-way SHA-256 (first 16 hex chars) digests of lowercased proprietary tokens — zero plaintext stored in repo.
const BLOCKED_TOKEN_HASHES = new Set([
  '8ca7853e749f25ee',
  '6cb1f028befabe4a',
  'e61be4e9919ce30d',
  '42830416db909c24',
  '3877842b768c7c34',
  '38d77812511e8d9f',
  'd60832f461c08b54',
  '8277a9550af65dc1',
  'e4b03c0be6011a92',
]);

// Explicitly allowed public / synthetic / documentation hostnames
const ALLOWED_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  '::1',
  'example.com',
  'www.example.com',
  'redmine.example.com',
  'gitlab.example.com',
  'kroki.example.com',
  'evil.example.com',
  'attacker.example.com',
  'other.example.com',
  'cdn.example.com',
  'example.org',
  'example.net',
  'test.local',
  'kroki.internal',
  'kroki.io',
  'github.com',
  'raw.githubusercontent.com',
  'api.github.com',
  'registry.npmjs.org',
  'redmine.org',
  'www.redmine.org',
  'www.w3.org',
  'developers.google.com',
]);

const ALLOWED_HOST_SUFFIXES = [
  '.example',
  '.example.com',
  '.example.org',
  '.example.net',
  '.test',
  '.invalid',
  '.localhost',
];

const LITERAL_CF_RE = /\bcf_\d+\b/g;
const HARDCODED_BASE_URL_RE = /\bDEFAULT_BASE_URL\s*=\s*['"`]([^'"`\s]+)['"`]/g;
const HARDCODED_PROJECT_ID_RE = /\bDEFAULT_PROJECT_ID\s*=\s*([1-9]\d*)\b/g;
const HARDCODED_PROJECT_KEY_RE = /\bDEFAULT_PROJECT_KEY\s*=\s*['"`]([^'"`\s]+)['"`]/g;
const URL_LITERAL_RE = /\bhttps?:\/\/([^\s'"`<>()[\]{},;\\]+)/gi;
const SCP_GIT_RE = /\b[A-Za-z0-9._-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,}):[^\s'"`<>]+/g;

function hashToken16(token) {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

export function isAllowedHost(rawHost) {
  const host = String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (!host) return true;
  if (ALLOWED_HOSTS.has(host)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    // Allow loopback / RFC 5737 TEST-NET / RFC 1918 lab IPs used in unit tests
    return (
      host.startsWith('127.') ||
      host.startsWith('192.0.2.') ||
      host.startsWith('198.51.100.') ||
      host.startsWith('203.0.113.') ||
      host.startsWith('10.') ||
      host.startsWith('169.254.') ||
      host.startsWith('192.168.') ||
      host === '0.0.0.0'
    );
  }
  for (const suffix of ALLOWED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  // Ignore template placeholders like <host>, ${host}, bare $, or ellipsis ...
  if (!host || host === '$' || /^\.+$/.test(host) || host.includes('${') || host.includes('<') || host.includes('>')) return true;
  return false;
}

function collectFilesRecursive(absDir, exts) {
  if (!fs.existsSync(absDir)) return [];
  const results = [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      results.push(...collectFilesRecursive(full, exts));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (exts.has(ext)) results.push(full);
    }
  }
  return results;
}

function extractHostFromUrlMatch(afterProto) {
  if (!afterProto || afterProto.startsWith('${') || afterProto.startsWith('<')) return '';
  try {
    const cleaned = afterProto.replace(/[.,;:!?)\]}]+$/, '');
    const parsed = new URL(`http://${cleaned}`);
    return parsed.hostname;
  } catch {
    const hostPort = afterProto.split(/[/?#]/, 1)[0];
    const atIdx = hostPort.lastIndexOf('@');
    const withoutAuth = atIdx >= 0 ? hostPort.slice(atIdx + 1) : hostPort;
    if (withoutAuth.startsWith('[')) {
      const endBracket = withoutAuth.indexOf(']');
      return endBracket > 0 ? withoutAuth.slice(0, endBracket + 1) : withoutAuth;
    }
    return withoutAuth.split(':')[0];
  }
}

export function scanContentForViolations(relPath, content, { tier = 'production' } = {}) {
  const violations = [];
  const lines = content.split(/\r?\n/);

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const lineNo = lineIdx + 1;

    // 1. One-way hashed proprietary token scan (ASCII word segments + CJK 2-char bigrams)
    const asciiTokens = line.match(/[A-Za-z0-9_]+/g) || [];
    for (const tok of asciiTokens) {
      const low = tok.toLowerCase();
      if (BLOCKED_TOKEN_HASHES.has(hashToken16(low))) {
        violations.push(`${relPath}:${lineNo}: blocked legacy proprietary token detected`);
      }
      // Also check sub-parts split on `_` and CamelCase boundaries
      const expanded = tok.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
      if (expanded.includes('_')) {
        for (const sub of expanded.split('_')) {
          if (sub && BLOCKED_TOKEN_HASHES.has(hashToken16(sub))) {
            violations.push(`${relPath}:${lineNo}: blocked legacy proprietary token segment detected`);
          }
        }
      }
    }
    const cjkRuns = line.match(/[\u4e00-\u9fff]{2,}/g) || [];
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i += 1) {
        if (BLOCKED_TOKEN_HASHES.has(hashToken16(run.slice(i, i + 2)))) {
          violations.push(`${relPath}:${lineNo}: blocked legacy proprietary CJK token detected`);
        }
      }
    }

    // 2. Non-allowlisted external URLs and SCP-style git remotes
    URL_LITERAL_RE.lastIndex = 0;
    let urlMatch;
    while ((urlMatch = URL_LITERAL_RE.exec(line)) !== null) {
      const host = extractHostFromUrlMatch(urlMatch[1]);
      if (host && !isAllowedHost(host)) {
        violations.push(`${relPath}:${lineNo}: non-allowlisted external URL host "${host}"`);
      }
    }
    SCP_GIT_RE.lastIndex = 0;
    let scpMatch;
    while ((scpMatch = SCP_GIT_RE.exec(line)) !== null) {
      const host = scpMatch[1];
      if (host && !isAllowedHost(host)) {
        violations.push(`${relPath}:${lineNo}: non-allowlisted git remote host "${host}"`);
      }
    }

    // 3. Production-only structural hardcoding checks
    if (tier === 'production') {
      LITERAL_CF_RE.lastIndex = 0;
      let cfMatch;
      while ((cfMatch = LITERAL_CF_RE.exec(line)) !== null) {
        violations.push(`${relPath}:${lineNo}: hardcoded custom field key "${cfMatch[0]}" in production code`);
      }

      HARDCODED_BASE_URL_RE.lastIndex = 0;
      if (HARDCODED_BASE_URL_RE.test(line)) {
        violations.push(`${relPath}:${lineNo}: non-empty hardcoded DEFAULT_BASE_URL in production code`);
      }
      HARDCODED_PROJECT_ID_RE.lastIndex = 0;
      if (HARDCODED_PROJECT_ID_RE.test(line)) {
        violations.push(`${relPath}:${lineNo}: non-zero hardcoded DEFAULT_PROJECT_ID in production code`);
      }
      HARDCODED_PROJECT_KEY_RE.lastIndex = 0;
      if (HARDCODED_PROJECT_KEY_RE.test(line)) {
        violations.push(`${relPath}:${lineNo}: non-empty hardcoded DEFAULT_PROJECT_KEY in production code`);
      }
    }
  }

  return violations;
}

export function runSanitizationAudit(rootDir = ROOT) {
  const prodExts = new Set(['.js', '.mjs', '.ts', '.json', '.html', '.css', '.md']);
  const prodFiles = [
    ...collectFilesRecursive(path.join(rootDir, 'src'), prodExts),
    ...collectFilesRecursive(path.join(rootDir, 'web'), prodExts),
    ...collectFilesRecursive(path.join(rootDir, 'locale'), prodExts),
    ...collectFilesRecursive(path.join(rootDir, 'scripts'), prodExts),
    path.join(rootDir, 'package.json'),
    path.join(rootDir, 'README.md'),
    path.join(rootDir, '.env.example'),
  ].filter((f) => fs.existsSync(f));

  const testFiles = collectFilesRecursive(path.join(rootDir, 'test'), new Set(['.js', '.mjs', '.json']));

  const violations = [];
  for (const absPath of prodFiles) {
    const rel = path.relative(rootDir, absPath).split(path.sep).join('/');
    const content = fs.readFileSync(absPath, 'utf8');
    violations.push(...scanContentForViolations(rel, content, { tier: 'production' }));
  }
  for (const absPath of testFiles) {
    const rel = path.relative(rootDir, absPath).split(path.sep).join('/');
    const content = fs.readFileSync(absPath, 'utf8');
    violations.push(...scanContentForViolations(rel, content, { tier: 'test' }));
  }

  return {
    ok: violations.length === 0,
    productionFilesScanned: prodFiles.length,
    testFilesScanned: testFiles.length,
    violations,
  };
}

function main() {
  const report = runSanitizationAudit(ROOT);
  if (!report.ok) {
    for (const v of report.violations) {
      console.error(`[check-sanitized:FAIL] ${v}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    JSON.stringify(
      {
        ok: true,
        productionFilesScanned: report.productionFilesScanned,
        testFilesScanned: report.testFilesScanned,
        violations: 0,
      },
      null,
      2
    )
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
