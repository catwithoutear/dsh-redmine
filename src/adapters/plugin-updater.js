import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, '../../package.json');

export const PLUGIN_NAME = 'dsh-redmine';
export const DEFAULT_REPOSITORY_URL = 'https://github.com/catwithoutear/dsh-redmine';
export const DEFAULT_UPDATE_MANIFEST_URL =
  'https://raw.githubusercontent.com/catwithoutear/dsh-plugins/main/updates/dsh-redmine.json';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const LOWER_SHA40_RE = /^[0-9a-f]{40}$/;
const SAFE_TAG_RE = /^v?[0-9A-Za-z._-]+$/;
const MAX_NOTES_LENGTH = 8000;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const MAX_MANIFEST_REDIRECTS = 3;

export class PluginUpdateError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'PluginUpdateError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function readLocalPluginVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
}

function parseSemver(input) {
  const m = SEMVER_RE.exec(String(input ?? '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const la = parseSemver(a);
  const rb = parseSemver(b);
  if (!la || !rb) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (la[k] !== rb[k]) return la[k] > rb[k] ? 1 : -1;
  }
  const pa = la.prerelease;
  const pb = rb.prerelease;
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) return Number(pa[i]) > Number(pb[i]) ? 1 : -1;
    if (na) return -1;
    if (nb) return 1;
    return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(latest, current) {
  const cmp = compareSemver(latest, current);
  return cmp !== null && cmp > 0;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

export function normalizeManifestUrl(rawUrl) {
  const candidate = String(rawUrl || process.env.REDMINE_UPDATE_MANIFEST_URL || DEFAULT_UPDATE_MANIFEST_URL).trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new PluginUpdateError('UPDATE_CONFIG_INVALID', '更新清单地址格式不合法', 500);
  }
  if (parsed.username || parsed.password) {
    throw new PluginUpdateError('UPDATE_CONFIG_INVALID', '更新清单地址不得包含内嵌凭据', 500);
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    throw new PluginUpdateError('UPDATE_CONFIG_INVALID', '更新清单地址必须使用 HTTPS', 500);
  }
  return parsed.href;
}

function parseGitSpecOrigin(rawSpec) {
  const text = String(rawSpec || '').trim().replace(/^git\+/i, '');
  if (!text) return null;
  const hashIdx = text.indexOf('#');
  const basePart = hashIdx >= 0 ? text.slice(0, hashIdx) : text;
  const fragment = hashIdx >= 0 ? text.slice(hashIdx + 1) : '';
  const origin = basePart.replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
  if (!origin) return null;
  let subPath = '';
  if (fragment) {
    for (const seg of fragment.split('&')) {
      const m = /^path:(.+)$/i.exec(seg.trim());
      if (m) {
        subPath = m[1].trim().replace(/^\/+|\/+$/g, '');
      }
    }
  }
  return { origin, path: subPath };
}

function isMatchingGitOrigin(installedSpec, targetSpec) {
  const a = parseGitSpecOrigin(installedSpec);
  const b = parseGitSpecOrigin(targetSpec);
  if (!a || !b) return false;
  return a.origin === b.origin && a.path === b.path;
}

export function validateUpdateManifest(raw, expectedRepo = DEFAULT_REPOSITORY_URL) {
  const fail = (reason) => {
    throw new PluginUpdateError('UPDATE_MANIFEST_INVALID', `更新清单无效：${reason}`, 502);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('根结构不是对象');
  if (raw.schema !== 1) fail('不支持的 schema 版本');
  if (raw.name !== PLUGIN_NAME) fail('包名不匹配');
  if (typeof raw.version !== 'string' || !parseSemver(raw.version)) fail('版本号不是合法 SemVer');
  if (typeof raw.commit !== 'string' || !LOWER_SHA40_RE.test(raw.commit)) fail('commit 必须为 40 位小写 SHA');
  if (typeof raw.path !== 'string' || raw.path.trim() !== '') fail('path 必须为空字符串（根目录包）');

  let repoUrl;
  try {
    repoUrl = new URL(String(raw.repository || ''));
  } catch {
    fail('repository 地址非法');
  }
  if (repoUrl.protocol !== 'https:' || repoUrl.username || repoUrl.password) {
    fail('repository 必须为不含凭据的 HTTPS 地址');
  }
  const normalizedRepo = repoUrl.href.replace(/\.git$/i, '').replace(/\/+$/, '');
  const expectedNormalized = String(expectedRepo || DEFAULT_REPOSITORY_URL).replace(/\.git$/i, '').replace(/\/+$/, '');
  if (normalizedRepo.toLowerCase() !== expectedNormalized.toLowerCase()) {
    fail('repository 与受信任仓库不匹配');
  }

  const version = raw.version.trim().replace(/^v/i, '');
  const tag = typeof raw.tag === 'string' && SAFE_TAG_RE.test(raw.tag) ? raw.tag : `v${version}`;
  const publishedAt =
    typeof raw.publishedAt === 'string' && !Number.isNaN(Date.parse(raw.publishedAt)) ? raw.publishedAt : null;
  const notes = typeof raw.notes === 'string' ? raw.notes.trim().slice(0, MAX_NOTES_LENGTH) : '';

  return {
    name: PLUGIN_NAME,
    version,
    tag,
    commit: raw.commit,
    path: '',
    repository: normalizedRepo,
    engines: raw.engines && typeof raw.engines === 'object' ? raw.engines : undefined,
    publishedAt,
    notes,
    releasePageUrl: `${normalizedRepo}/releases/tag/${encodeURIComponent(tag)}`,
  };
}

function createTimeoutSignal(callerSignal) {
  const timeoutSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS)
      : undefined;
  if (callerSignal && timeoutSignal && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return callerSignal || timeoutSignal;
}

async function readResponseTextBounded(res, maxBytes) {
  const contentLength = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new PluginUpdateError('UPDATE_MANIFEST_INVALID', '更新清单体积超出 256KB 上限', 502);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          throw new PluginUpdateError('UPDATE_MANIFEST_INVALID', '更新清单体积超出 256KB 上限', 502);
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new PluginUpdateError('UPDATE_MANIFEST_INVALID', '更新清单体积超出 256KB 上限', 502);
  }
  return text;
}

async function fetchManifest({ manifestUrl, fetchImpl = globalThis.fetch, signal = undefined }) {
  let currentUrl = normalizeManifestUrl(manifestUrl);
  const initialProtocol = new URL(currentUrl).protocol;
  let res = null;
  for (let hop = 0; hop <= MAX_MANIFEST_REDIRECTS; hop += 1) {
    const reqSignal = createTimeoutSignal(signal);
    try {
      res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
        signal: reqSignal,
      });
    } catch (err) {
      throw new PluginUpdateError('UPDATE_FETCH_FAILED', `无法连接更新清单服务：${err?.message || String(err)}`, 502);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      if (hop >= MAX_MANIFEST_REDIRECTS) {
        throw new PluginUpdateError('UPDATE_FETCH_FAILED', '更新清单重定向次数过多', 502);
      }
      const location = res.headers?.get?.('location');
      if (!location) {
        throw new PluginUpdateError('UPDATE_FETCH_FAILED', `更新清单返回空重定向 (HTTP ${res.status})`, 502);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).href;
      } catch {
        throw new PluginUpdateError('UPDATE_FETCH_FAILED', '更新清单重定向地址非法', 502);
      }
      // Enforce same HTTPS/no-creds policy on every redirect hop and forbid HTTPS -> HTTP downgrade (even loopback)
      let validatedNext;
      try {
        validatedNext = normalizeManifestUrl(nextUrl);
      } catch (err) {
        throw new PluginUpdateError('UPDATE_FETCH_FAILED', `已拒绝不安全的更新清单重定向：${err?.message || ''}`, 502);
      }
      if (initialProtocol === 'https:' && new URL(validatedNext).protocol !== 'https:') {
        throw new PluginUpdateError('UPDATE_FETCH_FAILED', '已拒绝不安全的更新清单重定向：禁止从 HTTPS 降级到 HTTP', 502);
      }
      currentUrl = validatedNext;
      continue;
    }
    break;
  }

  if (!res || !res.ok) {
    throw new PluginUpdateError('UPDATE_FETCH_FAILED', `拉取更新清单失败 (HTTP ${res?.status ?? 0})`, 502);
  }
  const rawText = await readResponseTextBounded(res, MAX_MANIFEST_BYTES);
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new PluginUpdateError('UPDATE_MANIFEST_INVALID', '更新清单不是合法 JSON', 502);
  }
  return validateUpdateManifest(data);
}

async function findInstalledBundle(pluginManager) {
  if (!pluginManager || typeof pluginManager.listBundles !== 'function') {
    return { bundle: null, error: 'manager-unavailable' };
  }
  try {
    const list = await pluginManager.listBundles({ names: [PLUGIN_NAME] });
    const bundle = (Array.isArray(list) ? list : []).find((b) => b?.name === PLUGIN_NAME) || null;
    return { bundle, error: null };
  } catch {
    return { bundle: null, error: 'manager-error' };
  }
}

export function buildGitInstallSpec(manifest) {
  return `git+${manifest.repository}.git#${manifest.commit}`;
}

export async function checkForUpdate({
  currentVersion = readLocalPluginVersion(),
  pluginManager = null,
  manifestUrl = '',
  fetchImpl = globalThis.fetch,
  signal = undefined,
} = {}) {
  const manifest = await fetchManifest({ manifestUrl, fetchImpl, signal });
  const { bundle, error } = await findInstalledBundle(pluginManager);
  const updateAvailable = isNewerVersion(manifest.version, currentVersion);
  const targetSpec = buildGitInstallSpec(manifest);

  let autoUpdateReason = 'ok';
  if (error === 'manager-unavailable' || error === 'manager-error') {
    autoUpdateReason = 'manager-unavailable';
  } else if (!bundle) {
    autoUpdateReason = 'not-installed';
  } else if (typeof pluginManager?.updateBundle !== 'function') {
    autoUpdateReason = 'manager-unavailable';
  } else if (bundle.update !== 'git') {
    autoUpdateReason = 'not-git';
  } else if (!bundle.source || !isMatchingGitOrigin(bundle.source, targetSpec)) {
    autoUpdateReason = 'origin-mismatch';
  }

  const canSelfUpdate = updateAvailable && autoUpdateReason === 'ok';
  return {
    currentVersion,
    latestVersion: manifest.version,
    updateAvailable,
    canSelfUpdate,
    autoUpdateReason,
    installMode: bundle?.update ?? null,
    switchSpec: targetSpec,
    release: {
      version: manifest.version,
      tag: manifest.tag,
      commit: manifest.commit,
      engines: manifest.engines,
      publishedAt: manifest.publishedAt,
      notes: manifest.notes,
      pageUrl: manifest.releasePageUrl,
    },
    checkedAt: new Date().toISOString(),
  };
}

export async function applyPluginUpdate({
  currentVersion = readLocalPluginVersion(),
  expectedVersion = '',
  pluginManager = null,
  manifestUrl = '',
  fetchImpl = globalThis.fetch,
  signal = undefined,
} = {}) {
  const expected = String(expectedVersion || '').trim().replace(/^v/i, '');
  if (!expected) {
    throw new PluginUpdateError(
      'UPDATE_VERSION_REQUIRED',
      '缺少升级目标版本确认参数 (expectedVersion)，请先检查更新后再执行升级。',
      400
    );
  }
  const manifest = await fetchManifest({ manifestUrl, fetchImpl, signal });
  if (expected !== manifest.version) {
    throw new PluginUpdateError(
      'UPDATE_VERSION_CHANGED',
      `升级目标版本已变化：期望 ${expected}，最新为 ${manifest.version}，请重新检查更新。`,
      409
    );
  }
  if (!isNewerVersion(manifest.version, currentVersion)) {
    throw new PluginUpdateError(
      'UPDATE_NOOP',
      `当前版本 v${currentVersion} 已是最新（v${manifest.version}），无需升级。`,
      409
    );
  }

  const { bundle, error } = await findInstalledBundle(pluginManager);
  if (error || typeof pluginManager?.updateBundle !== 'function') {
    throw new PluginUpdateError('UPDATE_UNAVAILABLE', '当前 DSH 环境未提供 pluginManager.updateBundle 服务。', 503);
  }
  if (!bundle) {
    throw new PluginUpdateError('UPDATE_NOT_INSTALLED', '当前 Profile 中未找到 dsh-redmine 安装记录。', 409);
  }
  if (bundle.update !== 'git') {
    throw new PluginUpdateError(
      'UPDATE_NOT_GIT',
      '当前插件通过本地 .tgz / 目录安装，请先在 DSH「发现」页通过 catwithoutear/dsh-plugins 索引重新安装，之后即可支持一键在线升级。',
      409
    );
  }

  const spec = buildGitInstallSpec(manifest);
  if (!bundle.source || !isMatchingGitOrigin(bundle.source, spec)) {
    throw new PluginUpdateError('UPDATE_ORIGIN_MISMATCH', '已安装插件的 Git 来源与受信任仓库不一致，已中止升级。', 409);
  }

  let rawResult;
  try {
    rawResult = await pluginManager.updateBundle(PLUGIN_NAME, manifest.version, { spec });
  } catch (err) {
    throw new PluginUpdateError('UPDATE_FAILED', `在线升级失败：${err?.message || String(err)}`, 502);
  }

  const outcome = rawResult?.result ?? rawResult;
  const application = outcome?.application ?? 'failed';
  const updated = application === 'applied' || application === 'restart-required';
  const errDetail = outcome?.error?.diagnostic || outcome?.error?.code || null;

  return {
    updated,
    fromVersion: currentVersion,
    toVersion: manifest.version,
    application,
    restartRequired: application === 'restart-required',
    step: rawResult?.step ?? null,
    restored: rawResult?.restore?.application ?? null,
    error: updated
      ? null
      : {
          code: typeof outcome?.error?.code === 'string' ? outcome.error.code : 'UPDATE_FAILED',
          message: errDetail ? String(errDetail).slice(0, 600) : '升级未成功，宿主已保留或恢复旧版本。',
        },
  };
}
