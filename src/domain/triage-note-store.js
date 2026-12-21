import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DomainValidationError } from './transition-validator.js';

const MAX_NOTE_BYTES = 256 * 1024; // 256KB
const VALID_READINESS = new Set(['needs-info', 'diagnose-first', 'plan-ready', 'review-ready', 'no-code']);
const VALID_CHANGE_PROPOSAL = new Set(['yes', 'no', 'unknown']);
const HEADER_RE = /^<!--\s*dsh-redmine-triage:\s*(\{[^\n]*?\})\s*-->\r?\n?/;

/**
 * Strictly validates positive integer `issueId` (rejecting booleans like `true` -> `1`, arrays, floats, or negative numbers).
 */
function assertValidIssueId(issueId) {
  const isStrictInt =
    (typeof issueId === 'number' && Number.isInteger(issueId) && issueId > 0) ||
    (typeof issueId === 'string' && /^[1-9]\d*$/.test(issueId.trim()));
  if (!isStrictInt) {
    throw new DomainValidationError(`非法单据编号: ${String(issueId)}`, {
      statusCode: 400,
      code: 'INVALID_ISSUE_ID',
    });
  }
  const id = Number(issueId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new DomainValidationError(`非法单据编号: ${String(issueId)}`, {
      statusCode: 400,
      code: 'INVALID_ISSUE_ID',
    });
  }
  return id;
}

function parseRawNoteFile(rawText) {
  const text = String(rawText ?? '');
  const match = HEADER_RE.exec(text);
  let readiness = 'diagnose-first';
  let changeProposal = 'unknown';
  let body = text;

  if (match) {
    try {
      const meta = JSON.parse(match[1]);
      if (VALID_READINESS.has(meta.readiness)) readiness = meta.readiness;
      if (VALID_CHANGE_PROPOSAL.has(meta.changeProposal)) changeProposal = meta.changeProposal;
    } catch {
      // Ignore malformed comment metadata and keep body intact
    }
    body = text.slice(match[0].length);
  }
  return { readiness, changeProposal, contentMd: body };
}

function serializeNoteFile({ readiness, changeProposal, contentMd }) {
  const metaJson = JSON.stringify({ readiness, changeProposal });
  return `<!-- dsh-redmine-triage: ${metaJson} -->\n${String(contentMd ?? '')}`;
}

export class TriageNoteStore {
  constructor() {
    /** @type {Map<number, import('../types.js').TriageNoteDto>} */
    this._memoryFallback = new Map();
    this._writeLocks = new Map(); // `${realRoot}:${issueId}` -> Promise
  }

  async _withFileLock(lockKey, fn) {
    const prev = this._writeLocks.get(lockKey) || Promise.resolve();
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const chained = prev.then(() => gate, () => gate);
    this._writeLocks.set(lockKey, chained);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this._writeLocks.get(lockKey) === chained) {
        this._writeLocks.delete(lockKey);
      }
    }
  }

  /**
   * Checks `lstat` (rejecting symlinks, hardlinks `nlink > 1`, FIFOs/devices, and mismatched file/dir types)
   * and verifies `realpath` containment under `realRoot`.
   */
  async _verifyPathUnderRoot(realRoot, targetPath, { expectType = 'any' } = {}) {
    let lst;
    try {
      lst = await fs.lstat(targetPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, stats: null };
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      throw new DomainValidationError('检测到符号链接路径越界风险，拒绝访问排查笔记', {
        statusCode: 403,
        code: 'SYMLINK_ESCAPE_REJECTED',
      });
    }

    if (expectType === 'dir' && !lst.isDirectory()) {
      throw new DomainValidationError('排查笔记目录路径被非目录节点占用', {
        statusCode: 403,
        code: 'INVALID_PATH_TYPE',
      });
    }

    if (expectType === 'file') {
      if (!lst.isFile()) {
        throw new DomainValidationError('排查笔记目标不是普通文件（拒绝目录或管道设备）', {
          statusCode: 403,
          code: 'INVALID_PATH_TYPE',
        });
      }
      if (typeof lst.nlink === 'number' && lst.nlink > 1) {
        throw new DomainValidationError('检测到多硬链接文件，拒绝读取或覆盖以防跨目录越权', {
          statusCode: 403,
          code: 'HARDLINK_ESCAPE_REJECTED',
        });
      }
    }

    const resolved = await fs.realpath(targetPath);
    if (resolved !== realRoot && !resolved.startsWith(`${realRoot}${path.sep}`)) {
      throw new DomainValidationError('排查笔记路径越出当前会话工作区根目录', {
        statusCode: 403,
        code: 'WORKSPACE_PATH_ESCAPE',
      });
    }
    return { exists: true, stats: lst, realPath: resolved };
  }

  /**
   * Reads `.changes/{issueId}/research.md` with pre-open `lstat` + hardlink + size + `realpath` guards (`A4`).
   */
  async readNote(issueId, { workspaceRoot = null } = {}) {
    const id = assertValidIssueId(issueId);

    if (!workspaceRoot) {
      const mem = this._memoryFallback.get(id);
      if (mem) return { ...mem };
      return {
        issueId: id,
        storageMode: 'memory_fallback',
        readiness: 'diagnose-first',
        changeProposal: 'unknown',
        contentMd: '',
        updatedAtMs: null,
      };
    }

    const realRoot = await fs.realpath(workspaceRoot);
    const changesDir = path.join(realRoot, '.changes');
    const cCheck = await this._verifyPathUnderRoot(realRoot, changesDir, { expectType: 'dir' });
    if (!cCheck.exists) {
      return {
        issueId: id,
        storageMode: 'workspace',
        readiness: 'diagnose-first',
        changeProposal: 'unknown',
        contentMd: '',
        updatedAtMs: null,
      };
    }

    const issueDir = path.join(changesDir, String(id));
    const iCheck = await this._verifyPathUnderRoot(realRoot, issueDir, { expectType: 'dir' });
    if (!iCheck.exists) {
      return {
        issueId: id,
        storageMode: 'workspace',
        readiness: 'diagnose-first',
        changeProposal: 'unknown',
        contentMd: '',
        updatedAtMs: null,
      };
    }

    const filePath = path.join(issueDir, 'research.md');
    const fCheck = await this._verifyPathUnderRoot(realRoot, filePath, { expectType: 'file' });
    if (!fCheck.exists) {
      return {
        issueId: id,
        storageMode: 'workspace',
        readiness: 'diagnose-first',
        changeProposal: 'unknown',
        contentMd: '',
        updatedAtMs: null,
      };
    }

    if (fCheck.stats.size > MAX_NOTE_BYTES) {
      throw new DomainValidationError('本地排查笔记文件超过 256KB 安全读取上限', {
        statusCode: 400,
        code: 'NOTE_TOO_LARGE',
      });
    }

    const raw = await fs.readFile(fCheck.realPath, 'utf8');
    const parsed = parseRawNoteFile(raw);
    return {
      issueId: id,
      storageMode: 'workspace',
      readiness: parsed.readiness,
      changeProposal: parsed.changeProposal,
      contentMd: parsed.contentMd,
      updatedAtMs: Math.round(fCheck.stats.mtimeMs),
    };
  }

  /**
   * Atomically writes `.changes/{issueId}/research.md` with pre-`mkdir` `lstat`/hardlink/`realpath` guards,
   * `256KB` size enforcement, and same-directory temp file + `rename`.
   */
  async writeNote(issueId, { readiness = 'diagnose-first', changeProposal = 'unknown', contentMd = '' }, { workspaceRoot = null } = {}) {
    const id = assertValidIssueId(issueId);
    if (!VALID_READINESS.has(readiness)) {
      throw new DomainValidationError(`非法分诊就绪状态: ${readiness}`, {
        statusCode: 400,
        code: 'INVALID_READINESS',
      });
    }
    if (!VALID_CHANGE_PROPOSAL.has(changeProposal)) {
      throw new DomainValidationError(`非法变更提案标记: ${changeProposal}`, {
        statusCode: 400,
        code: 'INVALID_CHANGE_PROPOSAL',
      });
    }

    const serialized = serializeNoteFile({ readiness, changeProposal, contentMd });
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > MAX_NOTE_BYTES) {
      throw new DomainValidationError('排查笔记内容超过 256KB 上限', {
        statusCode: 400,
        code: 'NOTE_TOO_LARGE',
      });
    }

    if (!workspaceRoot) {
      const dto = {
        issueId: id,
        storageMode: 'memory_fallback',
        readiness,
        changeProposal,
        contentMd: String(contentMd ?? ''),
        updatedAtMs: Date.now(),
      };
      this._memoryFallback.set(id, dto);
      if (this._memoryFallback.size > 500) {
        const firstKey = this._memoryFallback.keys().next().value;
        if (firstKey !== undefined) this._memoryFallback.delete(firstKey);
      }
      return { ...dto };
    }

    const realRoot = await fs.realpath(workspaceRoot);
    return await this._withFileLock(`${realRoot}:${id}`, async () => {
      const changesDir = path.join(realRoot, '.changes');
      const preChanges = await this._verifyPathUnderRoot(realRoot, changesDir, { expectType: 'dir' });
      if (!preChanges.exists) {
        await fs.mkdir(changesDir, { mode: 0o755 });
      }
      await this._verifyPathUnderRoot(realRoot, changesDir, { expectType: 'dir' });

      const issueDir = path.join(changesDir, String(id));
      const preIssueDir = await this._verifyPathUnderRoot(realRoot, issueDir, { expectType: 'dir' });
      if (!preIssueDir.exists) {
        await fs.mkdir(issueDir, { mode: 0o755 });
      }
      const verifiedIssueDir = await this._verifyPathUnderRoot(realRoot, issueDir, { expectType: 'dir' });

      const finalPath = path.join(verifiedIssueDir.realPath, 'research.md');
      await this._verifyPathUnderRoot(realRoot, finalPath, { expectType: 'file' });

      const tmpName = `.research.md.${crypto.randomBytes(8).toString('hex')}.tmp`;
      const tmpPath = path.join(verifiedIssueDir.realPath, tmpName);
      let handle = null;
      try {
        handle = await fs.open(tmpPath, 'wx', 0o644);
        await handle.writeFile(serialized, 'utf8');
        await handle.sync();
        await handle.close();
        handle = null;

        await this._verifyPathUnderRoot(realRoot, finalPath, { expectType: 'file' });
        await fs.rename(tmpPath, finalPath);
      } finally {
        if (handle) {
          await handle.close().catch(() => {});
        }
        await fs.unlink(tmpPath).catch(() => {});
      }

      const st = await fs.lstat(finalPath);
      return {
        issueId: id,
        storageMode: 'workspace',
        readiness,
        changeProposal,
        contentMd: String(contentMd ?? ''),
        updatedAtMs: Math.round(st.mtimeMs),
      };
    });
  }
}
