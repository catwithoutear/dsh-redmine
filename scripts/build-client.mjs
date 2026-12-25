#!/usr/bin/env node
/**
 * scripts/build-client.mjs
 * Pure-Node, zero-dependency browser bundle generator for `dsh-redmine` (`client.js`).
 * Combines `web/styles/tokens.css`, `web/core/*`, `web/views/*`, and `src/client-entry.js`
 * into DSH's `window.__ModuleLoader__.load({ id: 'dsh-redmine', factory(require) { ... } })` format.
 *
 * Usage:
 *   node scripts/build-client.mjs          # Build client.js
 *   node scripts/build-client.mjs --check  # Fail if committed client.js is stale
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OUT_FILE = path.join(ROOT, 'client.js');

const CSS_SOURCE = 'web/styles/tokens.css';
export const JS_SOURCES = [
  'web/core/api-client.js',
  'web/core/overlay-stack.js',
  'web/views/workbench/helpers.js',
  'web/views/workbench/filter-menus.js',
  'web/views/workbench/board-views.js',
  'web/views/workbench/detail-drawer.js',
  'web/views/workbench/reconcile-modal.js',
  'web/views/workbench/modals.js',
  'web/views/workbench/shell-dom.js',
  'web/views/workbench/status-pool.js',
  'web/views/workbench/issue-lifecycle.js',
  'web/views/workbench/click-actions.js',
  'web/views/workbench/interactions.js',
  'web/views/workbench.js',
  'web/views/companion-bar.js',
  'src/client/constants.js',
  'src/client/ui-primitives.js',
  'src/client/session-issue-store.js',
  'src/client/config-bridge.js',
  'src/client/activity-monitor.js',
  'src/client/forge-actions.js',
  'src/client/embedded-workbench.js',
  'src/client/settings-profile-card.js',
  'src/client/settings-context-card.js',
  'src/client/settings-update-card.js',
  'src/client/settings-panel.js',
  'src/client/drawer-sections.js',
  'src/client/drawer-closeout-panel.js',
  'src/client/right-sidebar-drawer.js',
  'src/client-entry.js',
];

const NAMED_IMPORT_RE =
  /^[ \t]*import[ \t]*\{(\s*[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*)*\s*,?\s*)\}[ \t]*from[ \t]*(['"])([^'"\r\n]+)\2[ \t]*;?[ \t]*$/;
const INLINE_EXPORT_RE = /^[ \t]*export[ \t]+(?:async[ \t]+function|function|class|const|let|var)\b/;
const CONTROL_FLOW_HEADERS = new Set(['if', 'while', 'for', 'with', 'for await']);
const REGEX_PRECEDING_TOKENS = new Set([
  null,
  '(',
  'control_rparen',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '=',
  '!',
  '&',
  '|',
  '^',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
  '=>',
  '${',
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'await',
  'yield',
  'else',
  'do',
  'new',
  'export',
  'default',
]);

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function skipStringLiteral(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return source.length;
}

function skipRegexLiteral(source, start) {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      i += 1;
      continue;
    }
    if (ch === ']') {
      inClass = false;
      i += 1;
      continue;
    }
    if (ch === '/' && !inClass) {
      i += 1;
      while (i < source.length && /[a-z]/i.test(source[i])) i += 1;
      return i;
    }
    if (ch === '\n' || ch === '\r') return i;
    i += 1;
  }
  return source.length;
}

function findLineStart(source, idx) {
  let i = idx;
  while (i > 0 && source[i - 1] !== '\n') i -= 1;
  return i;
}

function findLineEnd(source, idx) {
  let i = idx;
  while (i < source.length && source[i] !== '\n') i += 1;
  return i;
}

function findImportStatementEnd(source, identEnd) {
  let i = identEnd;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
  if (source[i] !== '{') {
    return findLineEnd(source, identEnd);
  }
  i += 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '}') {
      i += 1;
      break;
    }
    if (ch === "'" || ch === '"') {
      i = skipStringLiteral(source, i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i = findLineEnd(source, i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    i += 1;
  }
  return findLineEnd(source, i);
}

function scanTopLevelModuleDirectives(rel, source) {
  const stripSpans = [];
  const templateStack = [];
  let parenControlStack = [];
  let mode = 'code';
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prevToken = null;
  let i = 0;

  while (i < source.length) {
    if (mode === 'template') {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        const saved = templateStack.pop();
        braceDepth = saved.braceDepth;
        parenDepth = saved.parenDepth;
        bracketDepth = saved.bracketDepth;
        parenControlStack = saved.parenControlStack;
        mode = 'code';
        prevToken = 'template';
        i += 1;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        braceDepth = 0;
        parenDepth = 0;
        bracketDepth = 0;
        parenControlStack = [];
        mode = 'code';
        prevToken = '${';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = source[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i = findLineEnd(source, i + 2);
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      i = skipStringLiteral(source, i);
      prevToken = 'string';
      continue;
    }
    if (ch === '`') {
      templateStack.push({ braceDepth, parenDepth, bracketDepth, parenControlStack });
      mode = 'template';
      i += 1;
      continue;
    }
    if (ch === '/') {
      if (REGEX_PRECEDING_TOKENS.has(prevToken)) {
        i = skipRegexLiteral(source, i);
        prevToken = 'regex';
        continue;
      }
      prevToken = '/';
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      prevToken = '{';
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth === 0 && templateStack.length > 0) {
        mode = 'template';
        i += 1;
        continue;
      }
      if (braceDepth > 0) braceDepth -= 1;
      prevToken = '}';
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenControlStack.push(CONTROL_FLOW_HEADERS.has(prevToken));
      parenDepth += 1;
      prevToken = '(';
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      const isControlHeader = parenControlStack.length > 0 ? parenControlStack.pop() : false;
      prevToken = isControlHeader ? 'control_rparen' : ')';
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      prevToken = '[';
      i += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      prevToken = ']';
      i += 1;
      continue;
    }
    if (ch === '=' && source[i + 1] === '>') {
      prevToken = '=>';
      i += 2;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < source.length && isIdentPart(source[i])) i += 1;
      const word = source.slice(start, i);

      const isTopLevel = templateStack.length === 0 && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
      if (isTopLevel && prevToken !== '.' && (word === 'import' || word === 'export')) {
        const lineStart = findLineStart(source, start);
        const beforeOnLine = source.slice(lineStart, start);
        if (!/^[ \t]*$/.test(beforeOnLine)) {
          const lineEnd = findLineEnd(source, start);
          const snippet = source.slice(lineStart, lineEnd).replace(/\r$/, '').trim();
          throw new Error(`[build-client] Unexpected top-level ${word} mid-line in ${rel}: "${snippet}"`);
        }

        if (word === 'import') {
          const stmtEnd = findImportStatementEnd(source, i);
          const stmt = source.slice(lineStart, stmtEnd).replace(/\r$/, '');
          if (!NAMED_IMPORT_RE.test(stmt)) {
            throw new Error(
              `[build-client] Disallowed import syntax in ${rel}: "${stmt.trim()}" (only unaliased named imports \`import { a, b } from '...';\` with no trailing tokens/comments are allowed)`
            );
          }
          stripSpans.push({ start: lineStart, end: stmtEnd });
          i = stmtEnd;
          prevToken = ';';
          continue;
        }

        const lineEnd = findLineEnd(source, i);
        const lineText = source.slice(lineStart, lineEnd).replace(/\r$/, '');
        if (!INLINE_EXPORT_RE.test(lineText)) {
          throw new Error(
            `[build-client] Disallowed export syntax in ${rel}: "${lineText.trim()}" (only inline export function/async function/class/const/let/var allowed)`
          );
        }
        let prefixEnd = i;
        while (prefixEnd < source.length && (source[prefixEnd] === ' ' || source[prefixEnd] === '\t')) {
          prefixEnd += 1;
        }
        stripSpans.push({ start: start, end: prefixEnd });
        prevToken = 'export';
        continue;
      }

      if (prevToken === '.') {
        prevToken = 'prop';
      } else if (prevToken === 'for' && word === 'await') {
        prevToken = 'for await';
      } else {
        prevToken = word;
      }
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      while (i < source.length && /[0-9a-zA-Z_.$]/.test(source[i])) i += 1;
      prevToken = 'number';
      continue;
    }

    prevToken = ch;
    i += 1;
  }

  return stripSpans;
}

export function validateModuleSyntaxForBundle(rel, source) {
  return scanTopLevelModuleDirectives(rel, source);
}

function stripModuleSyntax(rel, source) {
  const spans = validateModuleSyntaxForBundle(rel, source);
  if (spans.length === 0) return source;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    out += source.slice(cursor, span.start);
    cursor = span.end;
  }
  out += source.slice(cursor);
  return out;
}

export function buildClientSource() {
  const hash = crypto.createHash('sha256');
  const cssRaw = fs.readFileSync(path.join(ROOT, CSS_SOURCE), 'utf8');
  hash.update(`${CSS_SOURCE}\n${cssRaw}\n`);

  const chunks = [];
  for (const rel of JS_SOURCES) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const stripped = stripModuleSyntax(rel, raw).trimEnd();
    hash.update(`${rel}\n${raw}\n`);
    chunks.push(`    // === ${rel} ===\n${stripped}`);
  }

  const digest = hash.digest('hex').slice(0, 16);
  return [
    `// GENERATED BY scripts/build-client.mjs (sha256:${digest}) — DO NOT EDIT DIRECTLY`,
    `window.__ModuleLoader__.load({`,
    `  id: 'dsh-redmine',`,
    `  factory(require) {`,
    `    'use strict';`,
    `    const React = require('react');`,
    `    const TOKENS_CSS = ${JSON.stringify(cssRaw)};`,
    ``,
    ...chunks,
    ``,
    `    return makeClientPlugin(React);`,
    `  },`,
    `});`,
    ``,
  ].join('\n');
}

function main() {
  const checkOnly = process.argv.includes('--check');
  const generated = buildClientSource();

  if (checkOnly) {
    if (!fs.existsSync(OUT_FILE)) {
      console.error('[build-client:FAIL] client.js does not exist; run `npm run build:client`.');
      process.exit(1);
    }
    const existing = fs.readFileSync(OUT_FILE, 'utf8');
    if (existing !== generated) {
      console.error('[build-client:FAIL] client.js is out of date; run `npm run build:client`.');
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, file: 'client.js', bytes: Buffer.byteLength(generated, 'utf8') }));
    return;
  }

  fs.writeFileSync(OUT_FILE, generated, 'utf8');
  console.log(JSON.stringify({ ok: true, built: 'client.js', bytes: Buffer.byteLength(generated, 'utf8') }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
