import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

import {
  JS_SOURCES,
  buildClientSource,
  validateModuleSyntaxForBundle,
} from '../scripts/build-client.mjs';
import { createRedmineHttpHandler } from '../src/routes.js';
import { RouteSecurityGuard } from '../src/security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const EXPECTED_SLOT_IDS = [
  'conversation.session.header.utilities:dsh-redmine-drawer-trigger',
  'conversation.view:dsh-redmine',
  'forge.change-request.card.actions:dsh-redmine-open-issue',
  'main:dsh-redmine',
  'settings.section:dsh-redmine',
  'sidebar.panellist.trailing:dsh-redmine',
  'sidebar.panellist:dsh-redmine',
  'sidebar.right.pane.tab.title:dsh-redmine/issue-drawer',
  'sidebar.right.pane.tab:dsh-redmine/issue-drawer',
];

function collectJsFilesRecursive(absDir) {
  if (!fs.existsSync(absDir)) return [];
  const results = [];
  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(absDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(full);
    }
  }
  return results;
}

function toPosixRel(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join('/');
}

function getAllFrontendJsRelPaths() {
  const files = [
    ...collectJsFilesRecursive(path.join(ROOT, 'web')),
    ...collectJsFilesRecursive(path.join(ROOT, 'src/client')),
    path.join(ROOT, 'src/client-entry.js'),
  ];
  return files.map(toPosixRel).sort();
}

/**
 * Independent top-level ESM `import` specifier extractor that ignores comments, strings,
 * and template literals so UI HTML templates containing the word `import` never cause false positives.
 */
function extractTopLevelImportSpecifiers(source) {
  const specifiers = [];
  const templateStack = [];
  let mode = 'code';
  let braceDepth = 0;
  let i = 0;

  while (i < source.length) {
    if (mode === 'template') {
      const ch = source[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        braceDepth = templateStack.pop();
        mode = 'code';
        i += 1;
        continue;
      }
      if (ch === '$' && source[i + 1] === '{') {
        braceDepth = 0;
        mode = 'code';
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      templateStack.push(braceDepth);
      mode = 'template';
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth === 0 && templateStack.length > 0) {
        mode = 'template';
      } else if (braceDepth > 0) {
        braceDepth -= 1;
      }
      i += 1;
      continue;
    }

    if (
      templateStack.length === 0 &&
      braceDepth === 0 &&
      source.startsWith('import', i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(source[i - 1])) &&
      !/[A-Za-z0-9_$]/.test(source[i + 6] || '')
    ) {
      // Skip dynamic `import(...)` and `import.meta`
      let j = i + 6;
      while (j < source.length && /\s/.test(source[j])) j += 1;
      if (source[j] !== '(' && source[j] !== '.') {
        let stmtEnd = j;
        while (stmtEnd < source.length) {
          const c = source[stmtEnd];
          if (c === "'" || c === '"') {
            const q = c;
            const strStart = stmtEnd + 1;
            let k = strStart;
            while (k < source.length && source[k] !== q) {
              if (source[k] === '\\') k += 2;
              else k += 1;
            }
            const spec = source.slice(strStart, k);
            // Only treat string as module specifier if at top-level of this import statement (not inside comments)
            const prefix = source.slice(j, stmtEnd).trim();
            if (prefix === '' || /\bfrom$/.test(prefix)) {
              specifiers.push(spec);
              stmtEnd = k + 1;
              break;
            }
            stmtEnd = k + 1;
            continue;
          }
          if (c === ';') {
            stmtEnd += 1;
            break;
          }
          stmtEnd += 1;
        }
        i = stmtEnd;
        continue;
      }
    }

    i += 1;
  }

  return specifiers;
}

function createFakeReact() {
  return {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useCallback: (fn) => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  };
}

function createFakeClientContext() {
  const registeredSlots = [];
  const registeredRightTabs = [];
  const registeredLocales = [];
  let connectedFormNs = null;
  const disposers = [];

  const ctx = {
    effect: (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') disposers.push(cleanup);
      return cleanup;
    },
    locale: {
      register: (ns, dicts) => {
        registeredLocales.push({ ns, dicts });
        return () => {};
      },
      bind: () => (key) => key,
    },
    layout: {
      selectPanel: () => {},
    },
    inject: (deps, cb) => {
      if (deps.includes('configForms')) {
        cb({
          effect: (fn) => {
            const cleanup = fn();
            if (typeof cleanup === 'function') disposers.push(cleanup);
            return cleanup;
          },
          configForms: {
            get: (ns) => {
              connectedFormNs = ns;
              return {
                getSnapshot: () => ({ status: 'ready', value: {}, writable: true }),
                subscribe: () => () => {},
              };
            },
          },
        });
      }
      if (deps.includes('sidebarRightTabs')) {
        cb({
          effect: (fn) => {
            const cleanup = fn();
            if (typeof cleanup === 'function') disposers.push(cleanup);
            return cleanup;
          },
          sidebarRight: { openTab: () => {}, openResource: () => {} },
          sidebarRightTabs: {
            register: (def) => {
              registeredRightTabs.push(def);
              return () => {};
            },
          },
        });
      }
    },
    slots: {
      inject: (_name, cb) => cb(),
      register: (opts, comp) => {
        registeredSlots.push({ opts, comp });
        return () => {};
      },
    },
  };

  return {
    ctx,
    getSlotIds: () =>
      registeredSlots.map((s) => `${s.opts.name}:${s.opts.id || s.opts.key}`).sort(),
    getRegisteredSlots: () => registeredSlots,
    getRegisteredRightTabs: () => registeredRightTabs,
    getConnectedFormNs: () => connectedFormNs,
    getRegisteredLocales: () => registeredLocales,
    cleanup: () => {
      for (const fn of disposers) {
        try {
          fn();
        } catch {
          // ignore cleanup failure
        }
      }
    },
  };
}

test('M4-1: every frontend module under web/, src/client/, and src/client-entry.js is <= 800 lines', () => {
  const relFiles = getAllFrontendJsRelPaths();
  assert.ok(relFiles.length >= 26, `Expected at least 26 frontend JS modules, got ${relFiles.length}`);

  for (const rel of relFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lineCount = content.endsWith('\n')
      ? content.split(/\r?\n/).length - 1
      : content.split(/\r?\n/).length;
    assert.ok(lineCount > 0, `Expected non-empty frontend file: ${rel}`);
    assert.ok(
      lineCount <= 800,
      `Frontend module ${rel} exceeds 800-line soft limit (${lineCount} lines)`
    );
  }
});

test('M4-2: frontend ESM dependency graph is acyclic and JS_SOURCES is in strict topological DAG order', () => {
  const relFiles = getAllFrontendJsRelPaths();
  const relSet = new Set(relFiles);
  const depsByFile = new Map();

  for (const rel of relFiles) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const specs = extractTopLevelImportSpecifiers(source);
    const resolvedDeps = [];
    for (const spec of specs) {
      assert.ok(
        spec.startsWith('./') || spec.startsWith('../'),
        `Frontend module ${rel} must use relative ESM imports only, found "${spec}"`
      );
      const targetAbs = path.resolve(path.dirname(path.join(ROOT, rel)), spec);
      const targetRel = toPosixRel(targetAbs);
      assert.equal(
        fs.existsSync(targetAbs),
        true,
        `Missing import target "${spec}" (resolved "${targetRel}") imported by ${rel}`
      );
      assert.ok(
        relSet.has(targetRel),
        `Import target "${targetRel}" from ${rel} must belong to the frontend module set`
      );
      resolvedDeps.push(targetRel);
    }
    depsByFile.set(rel, resolvedDeps);
  }

  // DFS 3-color cycle detection
  const color = new Map(); // 0/undefined = unvisited, 1 = visiting, 2 = visited
  const stack = [];
  function visit(node) {
    const state = color.get(node) || 0;
    if (state === 1) {
      const cycleStart = stack.indexOf(node);
      const cycle = [...stack.slice(cycleStart), node].join(' -> ');
      assert.fail(`Circular ESM dependency detected: ${cycle}`);
    }
    if (state === 2) return;
    color.set(node, 1);
    stack.push(node);
    for (const dep of depsByFile.get(node) || []) {
      visit(dep);
    }
    stack.pop();
    color.set(node, 2);
  }
  for (const rel of relFiles) {
    visit(rel);
  }

  // JS_SOURCES exact set equality & strict topological ordering
  assert.equal(
    new Set(JS_SOURCES).size,
    JS_SOURCES.length,
    'JS_SOURCES in scripts/build-client.mjs must not contain duplicates'
  );
  assert.deepEqual(
    [...JS_SOURCES].sort(),
    relFiles,
    'JS_SOURCES must cover every .js module under web/, src/client/, and src/client-entry.js'
  );

  const indexByFile = new Map(JS_SOURCES.map((rel, idx) => [rel, idx]));
  for (const [rel, deps] of depsByFile.entries()) {
    const dependentIdx = indexByFile.get(rel);
    for (const dep of deps) {
      const depIdx = indexByFile.get(dep);
      assert.ok(
        depIdx < dependentIdx,
        `Topological order violation in JS_SOURCES: dependency "${dep}" (index ${depIdx}) must appear before "${rel}" (index ${dependentIdx})`
      );
    }
  }
});

test('M4-3: client.js matches buildClientSource(), evaluates cleanly under strict mode, registers all 9 slots, and validateModuleSyntaxForBundle enforces strict whitelist', () => {
  const built = buildClientSource();
  const committed = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8');
  assert.equal(committed, built, 'client.js must exactly match buildClientSource() output');

  let loadedEntry = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) {
          loadedEntry = entry;
        },
      },
    },
    globalThis: {},
  };
  vm.runInNewContext(committed, sandbox);
  assert.equal(loadedEntry?.id, 'dsh-redmine');
  assert.equal(typeof loadedEntry?.factory, 'function');

  const fakeReact = createFakeReact();
  const plugin = loadedEntry.factory((id) => {
    if (id === 'react') return fakeReact;
    throw new Error(`Unexpected require('${id}') in client.js`);
  });

  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'layout']);

  const harness = createFakeClientContext();
  try {
    plugin.apply(harness.ctx);
    assert.equal(harness.getConnectedFormNs(), 'dsh-redmine');
    assert.equal(harness.getRegisteredLocales().length, 1);
    assert.equal(harness.getRegisteredRightTabs().length, 1);
    assert.equal(harness.getRegisteredRightTabs()[0].id, 'dsh-redmine/issue-drawer');
    assert.equal(harness.getRegisteredRightTabs()[0].kind, 'dsh-redmine-issue');
    assert.deepEqual(harness.getSlotIds(), EXPECTED_SLOT_IDS);

    for (const { opts, comp } of harness.getRegisteredSlots()) {
      assert.equal(typeof comp, 'function', `Slot ${opts.name} component must be a function`);
    }
  } finally {
    harness.cleanup();
  }

  // Valid module syntax cases (including template literals & comments containing `import` / `export default`)
  const validSnippets = [
    `import { alpha, beta } from './dep.js';\nexport const X = alpha + beta;\n`,
    `import {\n  alpha,\n  beta,\n} from './dep.js'\nexport async function run() { return alpha(); }\n`,
    `export function fn() {}\nexport class Widget {}\nexport let mutable = 1;\nexport var legacy = 2;\n`,
    [
      `import { ok } from './dep.js';`,
      `// import defaultThing from './bad.js'; export default 1;`,
      `/* export * from './x.js'; */`,
      `const tpl = \``,
      `import Foo from './ignored.js';`,
      `\${ok ? 'export default 123;' : 'export { nope };'}`,
      `export default insideTemplate;`,
      `\`;`,
      `const obj = { import: 1, export: 2 };`,
      `const val = obj.import + obj.export;`,
      `export const SAFE = tpl + val;`,
    ].join('\n'),
  ];
  for (const snippet of validSnippets) {
    assert.doesNotThrow(
      () => validateModuleSyntaxForBundle('valid-fixture.js', snippet),
      `Expected valid snippet to pass validateModuleSyntaxForBundle:\n${snippet}`
    );
  }

  // Control-flow `if/while/for/for await/with (...) /regex/` containing `{` must not corrupt brace depth,
  // and must still strip the trailing `export ` prefix cleanly.
  const controlFlowRegexCases = [
    [
      'if (...) /{/g',
      `function f(a, x) {\n  if (a) /{/g.test(x);\n}\nexport const Y = 1;\n`,
      'export ',
    ],
    [
      'while (...) /{/g',
      `function f(a, x) {\n  while (a) /{/g.test(x);\n}\nexport const Z = 1;\n`,
      'export ',
    ],
    [
      'for (;;) /{/g',
      `function f(x) {\n  for (;;) /{/g.test(x);\n}\nexport const Z = 1;\n`,
      'export ',
    ],
    [
      'for await (...) /{/g',
      `async function f(it) {\n  for await (const a of it) /{/g.test(a);\n}\nexport const Z = 1;\n`,
      'export ',
    ],
    [
      'with (...) /{/g',
      `function f(obj, x) {\n  with (obj) /{/g.test(x);\n}\nexport const W = 1;\n`,
      'export ',
    ],
  ];
  for (const [label, snippet, expectedExportToken] of controlFlowRegexCases) {
    const spans = validateModuleSyntaxForBundle('control-flow-regex.js', snippet);
    assert.equal(spans.length, 1, `Expected 1 export span after ${label}`);
    assert.equal(
      snippet.slice(spans[0].start, spans[0].end),
      expectedExportToken,
      `Expected clean export prefix span after ${label}`
    );
  }

  // Disallowed module syntax cases
  const invalidSnippets = [
    ['default import', `import Foo from './foo.js';\n`],
    ['side-effect import', `import './side-effect.js';\n`],
    ['namespace import', `import * as ns from './ns.js';\n`],
    ['aliased import', `import { foo as bar } from './foo.js';\n`],
    ['trailing comment on import line', `import { foo } from './foo.js'; // trailing\n`],
    ['trailing comment on multiline import', `import {\n  foo,\n} from './foo.js'; /* trailing */\n`],
    ['export default function', `export default function main() {}\n`],
    ['export default expression', `export default 42;\n`],
    ['export star', `export * from './foo.js';\n`],
    ['export list', `const a = 1;\nexport { a };\n`],
    ['re-export list', `export { a } from './foo.js';\n`],
    ['mid-line export', `const a = 1; export const b = 2;\n`],
    ['division after parenthesized expr before export default', `const n = (a + b) / 2; const s = '/';\nexport default 1;\n`],
    ['division after obj.if(a) before export default', `const m = obj.if(a) / 2; const s = '/';\nexport default 1;\n`],
  ];
  for (const [label, snippet] of invalidSnippets) {
    assert.throws(
      () => validateModuleSyntaxForBundle('invalid-fixture.js', snippet),
      /build-client/i,
      `Expected validateModuleSyntaxForBundle to reject ${label}`
    );
  }
});

test('M4-4: standalone Node ESM import succeeds for all frontend modules and makeClientPlugin runs without TOKENS_CSS global', async () => {
  assert.equal('TOKENS_CSS' in globalThis, false, 'Precondition: globalThis.TOKENS_CSS must not exist');

  const workbenchMods = collectJsFilesRecursive(path.join(ROOT, 'web/views/workbench')).map(toPosixRel);
  const clientSubMods = collectJsFilesRecursive(path.join(ROOT, 'src/client')).map(toPosixRel);
  const targets = [
    'web/views/workbench.js',
    'web/views/companion-bar.js',
    'src/client-entry.js',
    ...workbenchMods,
    ...clientSubMods,
  ];

  const importedByRel = new Map();
  for (const rel of targets) {
    const mod = await import(pathToFileURL(path.join(ROOT, rel)).href);
    assert.ok(Object.keys(mod).length > 0, `Expected ${rel} to export at least one symbol in Node ESM`);
    importedByRel.set(rel, mod);
  }

  assert.equal(typeof importedByRel.get('web/views/workbench.js').RedmineWorkbenchView, 'function');
  assert.equal(typeof importedByRel.get('web/views/companion-bar.js').RedmineCompanionBar, 'function');

  const { makeClientPlugin } = importedByRel.get('src/client-entry.js');
  assert.equal(typeof makeClientPlugin, 'function');

  const fakeReact = createFakeReact();
  const plugin = makeClientPlugin(fakeReact);
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'layout']);

  const harness = createFakeClientContext();
  try {
    plugin.apply(harness.ctx);
    assert.equal(harness.getConnectedFormNs(), 'dsh-redmine');
    assert.equal(harness.getRegisteredRightTabs().length, 1);
    assert.deepEqual(harness.getSlotIds(), EXPECTED_SLOT_IDS);
  } finally {
    harness.cleanup();
  }
});

test('M4-5: static /redmine-workbench/ route serves workbench.js and every workbench/*.js submodule with 200, JS MIME type, and nosniff', async () => {
  const handler = createRedmineHttpHandler({
    config: { apiKey: 'test-static-secret' },
    guardrails: {},
    projections: {},
    securityGuard: new RouteSecurityGuard(),
  });

  const workbenchSubfiles = collectJsFilesRecursive(path.join(ROOT, 'web/views/workbench')).map(toPosixRel);
  assert.ok(workbenchSubfiles.length >= 10, 'Expected workbench submodules under web/views/workbench/');

  const moduleRelPaths = ['web/views/workbench.js', ...workbenchSubfiles];
  for (const rel of moduleRelPaths) {
    const urlPath = `/redmine-workbench/${rel.slice('web/'.length)}`;
    let statusCode = 0;
    const respHeaders = {};
    const chunks = [];
    const req = {
      method: 'GET',
      url: urlPath,
      headers: { host: '127.0.0.1:3000' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {},
    };
    const res = {
      writableEnded: false,
      setHeader(k, v) {
        respHeaders[k.toLowerCase()] = v;
      },
      writeHead(code, hdrs = {}) {
        statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          respHeaders[k.toLowerCase()] = v;
        }
      },
      end(buf) {
        if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf)));
        this.writableEnded = true;
      },
    };

    const handled = await handler(req, res);
    assert.equal(handled, true, `Expected static handler to handle ${urlPath}`);
    assert.equal(statusCode, 200, `Expected HTTP 200 for ${urlPath}`);
    assert.equal(respHeaders['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(respHeaders['x-content-type-options'], 'nosniff');
    const diskBody = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(Buffer.concat(chunks).toString('utf8'), diskBody);
  }
});

test('M4-6: npm pack whitelist, network-write hygiene, and bannedJargon/UI hygiene parity across all split modules', () => {
  const packJsonRaw = execFileSync('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  const packMeta = JSON.parse(packJsonRaw);
  const packEntry = Array.isArray(packMeta) ? packMeta[0] : Object.values(packMeta)[0];
  assert.ok(packEntry && Array.isArray(packEntry.files), 'npm pack --json must return file manifest');
  const packedSet = new Set(packEntry.files.map((f) => f.path));

  const workbenchFiles = collectJsFilesRecursive(path.join(ROOT, 'web/views/workbench')).map(toPosixRel);
  const clientFiles = collectJsFilesRecursive(path.join(ROOT, 'src/client')).map(toPosixRel);
  const expectedPacked = [
    'client.js',
    'web/views/workbench.js',
    'web/views/companion-bar.js',
    'src/client-entry.js',
    ...workbenchFiles,
    ...clientFiles,
  ];
  for (const rel of expectedPacked) {
    assert.equal(packedSet.has(rel), true, `Expected npm pack manifest to include ${rel}`);
  }

  // Zero direct network calls outside web/core/api-client.js
  const noNetworkFiles = [
    ...collectJsFilesRecursive(path.join(ROOT, 'web/views')).map(toPosixRel),
    ...clientFiles,
    'src/client-entry.js',
  ];
  const directNetworkRe = /\bfetch\s*\(|\bXMLHttpRequest\b|\bsendBeacon\b/;
  for (const rel of noNetworkFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      directNetworkRe.test(content),
      false,
      `Forbidden direct network call (fetch/XMLHttpRequest/sendBeacon) detected in ${rel}`
    );
  }

  // T-16c & sync-dsh-version UI hygiene parity across all workbench/*.js and src/client/*.js modules
  const bannedJargon = ['正交契约拓扑树', '批量水合', 'OpaqueRegions', '(PUT)', '(POST)'];
  const hexColorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\(/;
  const hygieneFiles = [
    ...workbenchFiles,
    ...clientFiles,
    'web/views/workbench.js',
    'src/client-entry.js',
  ];
  for (const rel of hygieneFiles) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const phrase of bannedJargon) {
      assert.equal(content.includes(phrase), false, `Forbidden jargon "${phrase}" found in ${rel}`);
    }
    assert.equal(content.includes('\u00b7'), false, `Forbidden U+00B7 middle-dot found in ${rel}`);
    assert.equal(hexColorRe.test(content), false, `Hardcoded #hex/rgb() color literal found in ${rel}`);
    assert.equal(/<select\b/i.test(content), false, `Forbidden native <select> found in ${rel}`);
  }
});
