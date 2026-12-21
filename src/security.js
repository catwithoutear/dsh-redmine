export class SecurityRejectionError extends Error {
  constructor(message, { statusCode = 403, code = 'CSRF_REJECTED' } = {}) {
    super(message);
    this.name = 'SecurityRejectionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

const LOOPBACK_REMOTE_ADDRESSES = new Set([
  '127.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
]);

const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
]);

const STATE_MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Strictly parses and validates an HTTP `Host` header (`hostname` or `[ipv6]`, plus optional `:port` in `1..65535`).
 * Returns `{ valid: boolean, hostname: string, port: string }` (rejecting multiple colons or out-of-range ports).
 */
export function parseAndValidateHostHeader(rawHostHeader) {
  if (Array.isArray(rawHostHeader)) {
    return { valid: false, hostname: '', port: '' };
  }
  const raw = String(rawHostHeader || '').trim().toLowerCase();
  if (!raw || /[\s/@\\]/.test(raw)) {
    return { valid: false, hostname: '', port: '' };
  }

  let hostname = '';
  let portPart = '';

  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return { valid: false, hostname: '', port: '' };
    hostname = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (rest !== '') {
      if (!rest.startsWith(':')) return { valid: false, hostname: '', port: '' };
      portPart = rest.slice(1);
    }
  } else {
    const parts = raw.split(':');
    if (parts.length > 2) return { valid: false, hostname: '', port: '' };
    hostname = parts[0];
    portPart = parts.length === 2 ? parts[1] : '';
  }

  if (!hostname) return { valid: false, hostname: '', port: '' };
  if (portPart !== '') {
    if (!/^\d{1,5}$/.test(portPart)) return { valid: false, hostname: '', port: '' };
    const portNum = Number(portPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { valid: false, hostname: '', port: '' };
    }
  }

  return { valid: true, hostname, port: portPart };
}

export function parseHostHeaderHostname(rawHostHeader) {
  const parsed = parseAndValidateHostHeader(rawHostHeader);
  return parsed.valid ? parsed.hostname : '';
}

export class RouteSecurityGuard {
  /**
   * @param {{
   *   verifyHostSession?: (req: any) => boolean | Promise<boolean>,
   *   allowLoopbackPasswordlessDev?: boolean,
   *   allowedHostnames?: string[],
   *   trustForwardedProto?: boolean,
   * }} [options]
   */
  constructor(options = {}) {
    this.verifyHostSession = options.verifyHostSession || null;
    this.allowLoopbackPasswordlessDev = options.allowLoopbackPasswordlessDev ?? true;
    this.trustForwardedProto = Boolean(options.trustForwardedProto ?? false);
    this.allowedHostnames = new Set([
      ...LOOPBACK_HOSTNAMES,
      ...(options.allowedHostnames || []).map((h) => h.toLowerCase()),
    ]);
  }

  _resolveExpectedProtocol(req) {
    if (this.trustForwardedProto && typeof req.headers?.['x-forwarded-proto'] === 'string') {
      const proto = req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase();
      if (proto === 'https' || proto === 'http') return `${proto}:`;
    }
    if (req.socket?.encrypted || req.protocol === 'https') {
      return 'https:';
    }
    return 'http:';
  }

  /**
   * Enforces `INV-1` & `A2`:
   * 1. Host session authentication, OR strict socket loopback (`127.0.0.1` / `::1`, ignoring `X-Forwarded-For`)
   *    paired with validated `Host` header & allowlist check to prevent DNS Rebinding.
   * 2. Fail-closed CSRF verification on all state-mutating requests (`POST`/`PUT`/`PATCH`/`DELETE`).
   */
  async assertAuthorized(req) {
    const method = String(req.method || 'GET').toUpperCase();
    const headers = req.headers || {};
    if (Array.isArray(headers.host)) {
      throw new SecurityRejectionError('拒绝重复 Host 请求头', {
        statusCode: 400,
        code: 'INVALID_HOST',
      });
    }
    const rawHost = String(headers.host || '').trim().toLowerCase();
    const hostInfo = parseAndValidateHostHeader(rawHost);

    let hostAuthenticated = Boolean(req.dshAuthenticated || req.user || req.authSession);
    if (!hostAuthenticated && typeof this.verifyHostSession === 'function') {
      hostAuthenticated = Boolean(await this.verifyHostSession(req));
    }

    if (!hostAuthenticated) {
      if (!this.allowLoopbackPasswordlessDev) {
        throw new SecurityRejectionError('未检测到有效 DSH 宿主鉴权会话', {
          statusCode: 401,
          code: 'UNAUTHORIZED',
        });
      }
      const remoteAddr = String(req.socket?.remoteAddress || '').trim().toLowerCase();
      if (!LOOPBACK_REMOTE_ADDRESSES.has(remoteAddr)) {
        throw new SecurityRejectionError('非本机回环连接且无宿主鉴权会话', {
          statusCode: 401,
          code: 'UNAUTHORIZED',
        });
      }
      if (!hostInfo.valid || !this.allowedHostnames.has(hostInfo.hostname)) {
        throw new SecurityRejectionError(`拒绝未授权或格式非法的 Host 头 (${rawHost || 'empty'})，防止 DNS Rebinding`, {
          statusCode: 403,
          code: 'FORBIDDEN_HOST',
        });
      }
    } else if (!hostInfo.valid) {
      throw new SecurityRejectionError('请求缺失或包含格式非法的 Host 头', {
        statusCode: 400,
        code: 'INVALID_HOST',
      });
    }

    if (STATE_MUTATING_METHODS.has(method)) {
      if (Array.isArray(headers['x-dsh-redmine-client']) || Array.isArray(headers.origin)) {
        throw new SecurityRejectionError('拒绝重复安全校验请求头', {
          statusCode: 403,
          code: 'CSRF_REJECTED',
        });
      }
      const clientMarker = String(headers['x-dsh-redmine-client'] || '').trim();
      if (clientMarker !== '1') {
        throw new SecurityRejectionError('写请求缺少受信任的 X-Dsh-Redmine-Client 请求头', {
          statusCode: 403,
          code: 'CSRF_REJECTED',
        });
      }

      const rawOrigin = headers.origin !== undefined ? String(headers.origin).trim() : undefined;
      if (rawOrigin !== undefined && rawOrigin !== '') {
        if (rawOrigin.toLowerCase() === 'null') {
          throw new SecurityRejectionError('拒绝 Origin: null 的跨源写请求', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }
        let parsedOrigin;
        try {
          parsedOrigin = new URL(rawOrigin);
        } catch {
          throw new SecurityRejectionError('非法的 Origin 请求头格式', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }
        if (parsedOrigin.username || parsedOrigin.password) {
          throw new SecurityRejectionError('拒绝携带内嵌凭据的 Origin 请求头', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }

        const expectedProtocol = this._resolveExpectedProtocol(req);
        let normalizedExpectedHost = rawHost;
        try {
          normalizedExpectedHost = new URL(`${expectedProtocol}//${rawHost}`).host.toLowerCase();
        } catch {
          normalizedExpectedHost = rawHost;
        }
        if (
          parsedOrigin.protocol !== expectedProtocol ||
          parsedOrigin.host.toLowerCase() !== normalizedExpectedHost
        ) {
          throw new SecurityRejectionError('跨源或跨协议 Origin 与当前宿主不一致，拒绝写操作', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }
      } else {
        const secFetchSite = String(headers['sec-fetch-site'] || '').trim().toLowerCase();
        if (secFetchSite !== 'same-origin') {
          throw new SecurityRejectionError('写请求缺失同源 Origin / Sec-Fetch-Site 证明', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }
      }
    }
  }
}
