/**
 * Persistent local Step Execution Ledger for 2-step safe closeout (`src/domain/closeout-ledger.js` — v0.2.6).
 *
 * Security & durability invariants:
 * - Persists to an independent plugin local state file (`<DSH_HOME || ~/.dsh>/dsh-redmine/closeout-ledger.json`
 *   or an injected test path) — NEVER writes to declarative plugin `Config` or `cordis.patch.yml`.
 * - Keyed strictly by `(instanceBaseUrl, issueId, operationId)`.
 * - Enforces `lstat` symlink/hardlink/FIFO rejection, `0o700` dir / `0o600` file modes, serialized
 *   write locks, and atomic same-directory `wx` temp + `fsync` + `rename`.
 * - Prunes expired records by TTL (14 days for terminal records, 30 days hard ceiling) and supports
 *   explicit manual cleanup.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DomainValidationError } from './transition-validator.js';

export const CLOSEOUT_LEDGER_SCHEMA_VERSION = 1;
export const FINISHED_TTL_MS = 14 * 24 * 3600 * 1000; // 14 days for completed/abandoned records
export const ACTIVE_MAX_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days hard ceiling
const MAX_LEDGER_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const MAX_LEDGER_RECORDS = 500;

const TERMINAL_STATUSES = new Set(['completed', 'abandoned', 'abandoned_compensated']);

export function resolveDefaultCloseoutLedgerPath() {
  const dshHome = String(process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'dsh-redmine', 'closeout-ledger.json');
}

export function makeCloseoutLedgerKey(instanceBaseUrl, issueId, operationId) {
  const base = String(instanceBaseUrl || '').trim();
  const id = Number(issueId);
  const op = String(operationId || '').trim();
  if (!base || !Number.isInteger(id) || id <= 0 || !op) {
    throw new DomainValidationError('非法的结单账本复合键参数', {
      statusCode: 400,
      code: 'INVALID_PARAMS',
    });
  }
  return `${base}::${id}::${op}`;
}

export class CloseoutLedgerStore {
  /**
   * @param {{
   *   ledgerPath?: string,
   *   nowFn?: () => number,
   *   finishedTtlMs?: number,
   *   activeMaxTtlMs?: number,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.ledgerPath = opts.ledgerPath || resolveDefaultCloseoutLedgerPath();
    this.nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => Date.now();
    this.finishedTtlMs = Number.isFinite(Number(opts.finishedTtlMs)) ? Number(opts.finishedTtlMs) : FINISHED_TTL_MS;
    this.activeMaxTtlMs = Number.isFinite(Number(opts.activeMaxTtlMs)) ? Number(opts.activeMaxTtlMs) : ACTIVE_MAX_TTL_MS;
    this._lockChain = Promise.resolve();
  }

  async _withLock(fn) {
    const prev = this._lockChain;
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    this._lockChain = prev.then(() => gate, () => gate);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async _assertSafeNode(targetPath, expectType) {
    let lst;
    try {
      lst = await fs.lstat(targetPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return { exists: false, stats: null };
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new DomainValidationError('结单账本路径包含符号链接，拒绝访问', {
        statusCode: 403,
        code: 'LEDGER_PATH_UNSAFE',
      });
    }
    if (expectType === 'dir' && !lst.isDirectory()) {
      throw new DomainValidationError('结单账本目录被非目录节点占用', {
        statusCode: 403,
        code: 'LEDGER_PATH_UNSAFE',
      });
    }
    if (expectType === 'file') {
      if (!lst.isFile()) {
        throw new DomainValidationError('结单账本目标不是普通文件', {
          statusCode: 403,
          code: 'LEDGER_PATH_UNSAFE',
        });
      }
      if (typeof lst.nlink === 'number' && lst.nlink > 1) {
        throw new DomainValidationError('结单账本检测到多硬链接文件，拒绝读写', {
          statusCode: 403,
          code: 'LEDGER_PATH_UNSAFE',
        });
      }
    }
    return { exists: true, stats: lst };
  }

  _pruneRecords(recordsMap) {
    const now = this.nowFn();
    let pruned = 0;
    for (const [key, rec] of recordsMap.entries()) {
      const updatedAt = Number(rec?.updatedAtMs || rec?.createdAtMs || 0);
      const age = now - updatedAt;
      const ttl = TERMINAL_STATUSES.has(rec?.status) ? this.finishedTtlMs : this.activeMaxTtlMs;
      if (updatedAt > 0 && age > ttl) {
        recordsMap.delete(key);
        pruned += 1;
      }
    }
    // Enforce hard count cap by evicting oldest terminal records first
    if (recordsMap.size > MAX_LEDGER_RECORDS) {
      const ordered = [...recordsMap.entries()].sort((a, b) => {
        const aTerm = TERMINAL_STATUSES.has(a[1]?.status) ? 0 : 1;
        const bTerm = TERMINAL_STATUSES.has(b[1]?.status) ? 0 : 1;
        if (aTerm !== bTerm) return aTerm - bTerm;
        return Number(a[1]?.updatedAtMs || 0) - Number(b[1]?.updatedAtMs || 0);
      });
      while (recordsMap.size > MAX_LEDGER_RECORDS && ordered.length > 0) {
        const [evictKey] = ordered.shift();
        recordsMap.delete(evictKey);
        pruned += 1;
      }
    }
    return pruned;
  }

  async _readAllUnlocked() {
    const dir = path.dirname(this.ledgerPath);
    const dirCheck = await this._assertSafeNode(dir, 'dir');
    if (!dirCheck.exists) {
      return new Map();
    }
    const fileCheck = await this._assertSafeNode(this.ledgerPath, 'file');
    if (!fileCheck.exists) {
      return new Map();
    }
    if (fileCheck.stats.size > MAX_LEDGER_BYTES) {
      throw new DomainValidationError('结单账本文件超过 2MB 安全读取上限', {
        statusCode: 500,
        code: 'LEDGER_TOO_LARGE',
      });
    }
    const rawText = await fs.readFile(this.ledgerPath, 'utf8');
    if (!rawText.trim()) return new Map();
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return new Map();
    }
    const map = new Map();
    const list = Array.isArray(parsed?.records) ? parsed.records : [];
    for (const rec of list) {
      if (rec && typeof rec === 'object' && typeof rec.key === 'string' && rec.key) {
        map.set(rec.key, rec);
      }
    }
    this._pruneRecords(map);
    return map;
  }

  async _writeAllUnlocked(recordsMap) {
    this._pruneRecords(recordsMap);
    const dir = path.dirname(this.ledgerPath);
    const dirCheck = await this._assertSafeNode(dir, 'dir');
    if (!dirCheck.exists) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    }
    await this._assertSafeNode(dir, 'dir');
    await this._assertSafeNode(this.ledgerPath, 'file');

    const payload = JSON.stringify(
      {
        schemaVersion: CLOSEOUT_LEDGER_SCHEMA_VERSION,
        updatedAtMs: this.nowFn(),
        records: [...recordsMap.values()],
      },
      null,
      2
    );
    if (Buffer.byteLength(payload, 'utf8') > MAX_LEDGER_BYTES) {
      throw new DomainValidationError('结单账本写入体积超过 2MB 上限', {
        statusCode: 500,
        code: 'LEDGER_TOO_LARGE',
      });
    }

    const tmpPath = path.join(dir, `.closeout-ledger.${crypto.randomBytes(8).toString('hex')}.tmp`);
    let handle = null;
    try {
      handle = await fs.open(tmpPath, 'wx', 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await this._assertSafeNode(this.ledgerPath, 'file');
      await fs.rename(tmpPath, this.ledgerPath);
    } finally {
      if (handle) await handle.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
    }
  }

  async getByKey(key) {
    return await this._withLock(async () => {
      const map = await this._readAllUnlocked();
      const rec = map.get(String(key));
      return rec ? structuredClone(rec) : null;
    });
  }

  async getByOperationId(instanceBaseUrl, operationId) {
    const base = String(instanceBaseUrl || '').trim();
    const op = String(operationId || '').trim();
    if (!op) return null;
    return await this._withLock(async () => {
      const map = await this._readAllUnlocked();
      for (const rec of map.values()) {
        if (rec.operationId === op && (!base || rec.instanceBaseUrl === base)) {
          return structuredClone(rec);
        }
      }
      return null;
    });
  }

  async listRecords({ instanceBaseUrl = '', issueId = null, includeTerminal = true } = {}) {
    const base = String(instanceBaseUrl || '').trim();
    const iid = issueId !== null && issueId !== undefined && issueId !== '' ? Number(issueId) : 0;
    return await this._withLock(async () => {
      const map = await this._readAllUnlocked();
      const out = [];
      for (const rec of map.values()) {
        if (base && rec.instanceBaseUrl !== base) continue;
        if (iid > 0 && Number(rec.issueId) !== iid) continue;
        if (!includeTerminal && TERMINAL_STATUSES.has(rec.status)) continue;
        out.push(structuredClone(rec));
      }
      out.sort((a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0));
      return out;
    });
  }

  async upsert(record) {
    if (!record || typeof record.key !== 'string' || !record.key) {
      throw new DomainValidationError('缺少有效的结单账本主键', { statusCode: 400, code: 'INVALID_PARAMS' });
    }
    return await this._withLock(async () => {
      const map = await this._readAllUnlocked();
      const now = this.nowFn();
      const existing = map.get(record.key);
      const next = structuredClone({
        ...record,
        createdAtMs: existing?.createdAtMs ?? record.createdAtMs ?? now,
        updatedAtMs: now,
      });
      map.set(record.key, next);
      await this._writeAllUnlocked(map);
      return structuredClone(next);
    });
  }

  /**
   * Manual cleanup of expired, finished, or single operation records.
   */
  async cleanup({ instanceBaseUrl = '', operationId = '', mode = 'finished' } = {}) {
    const base = String(instanceBaseUrl || '').trim();
    const op = String(operationId || '').trim();
    return await this._withLock(async () => {
      const map = await this._readAllUnlocked();
      const before = map.size;
      let removed = 0;
      if (op) {
        for (const [k, rec] of map.entries()) {
          if (rec.operationId === op && (!base || rec.instanceBaseUrl === base)) {
            map.delete(k);
            removed += 1;
          }
        }
      } else if (mode === 'all') {
        for (const [k, rec] of map.entries()) {
          if (!base || rec.instanceBaseUrl === base) {
            map.delete(k);
            removed += 1;
          }
        }
      } else if (mode === 'finished') {
        for (const [k, rec] of map.entries()) {
          if ((!base || rec.instanceBaseUrl === base) && TERMINAL_STATUSES.has(rec.status)) {
            map.delete(k);
            removed += 1;
          }
        }
      }
      // `mode === 'expired'` relies on `_readAllUnlocked` TTL pruning and persists pruned state
      if (removed > 0 || mode === 'expired') {
        await this._writeAllUnlocked(map);
      }
      return { removed, remaining: map.size, before };
    });
  }
}
