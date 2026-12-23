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
      if (portPart === '') return { valid: false, hostname: '', port: '' };
    }
  } else {
    const parts = raw.split(':');
    if (parts.length > 2) return { valid: false, hostname: '', port: '' };
    hostname = parts[0];
    portPart = parts.length === 2 ? parts[1] : '';
    if (parts.length === 2 && portPart === '') return { valid: false, hostname: '', port: '' };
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

/**
 * Case-insensitive header accessor that also detects duplicate headers (array value or multiple
 * differently-cased keys in mocked/plain request objects). Node's HTTP server already lowercases
 * header names, but direct unit-test requests may use mixed-case keys.
 */
function readHeader(requestHeaders, lowerName) {
  const headers = requestHeaders || {};
  const values = [];
  let arrayEncountered = false;
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === lowerName) {
      if (Array.isArray(value)) {
        arrayEncountered = true;
        for (const item of value) values.push(item);
      } else {
        values.push(value);
      }
    }
  }
  if (values.length === 0) {
    return { present: false, value: undefined, duplicate: false };
  }
  return {
    present: true,
    value: values[0],
    duplicate: arrayEncountered || values.length > 1,
  };
}

/**
 * Node's HTTP parser discards or comma-joins duplicate headers in `req.headers`, so duplicate
 * detection for real requests must also inspect `req.rawHeaders` (alternating name/value pairs).
 */
function countRawHeaderOccurrences(rawHeaders, lowerName) {
  if (!Array.isArray(rawHeaders)) return 0;
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i]).toLowerCase() === lowerName) count += 1;
  }
  return count;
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
    // Support HTTPS reverse proxies that terminate TLS and forward plain HTTP to loopback.
    this.trustForwardedProto = Boolean(options.trustForwardedProto ?? true);
    this.allowedHostnames = new Set([
      ...LOOPBACK_HOSTNAMES,
      ...(options.allowedHostnames || []).map((h) => h.toLowerCase()),
    ]);
  }

  _resolveExpectedProtocol(req) {
    const forwardedProto = readHeader(req.headers, 'x-forwarded-proto');
    if (this.trustForwardedProto && forwardedProto.present && typeof forwardedProto.value === 'string') {
      const proto = forwardedProto.value.split(',')[0].trim().toLowerCase();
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
    const hostHeader = readHeader(headers, 'host');
    if (hostHeader.duplicate || countRawHeaderOccurrences(req.rawHeaders, 'host') > 1) {
      throw new SecurityRejectionError('拒绝重复 Host 请求头', {
        statusCode: 400,
        code: 'INVALID_HOST',
      });
    }
    const rawHost = String(hostHeader.value || '').trim().toLowerCase();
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
      const originHeader = readHeader(headers, 'origin');
      const secFetchSiteHeader = readHeader(headers, 'sec-fetch-site');
      const clientMarkerHeader = readHeader(headers, 'x-dsh-redmine-client');
      const hasDuplicateSecurityHeader =
        originHeader.duplicate ||
        secFetchSiteHeader.duplicate ||
        clientMarkerHeader.duplicate ||
        countRawHeaderOccurrences(req.rawHeaders, 'origin') > 1 ||
        countRawHeaderOccurrences(req.rawHeaders, 'sec-fetch-site') > 1 ||
        countRawHeaderOccurrences(req.rawHeaders, 'x-dsh-redmine-client') > 1;
      if (hasDuplicateSecurityHeader) {
        throw new SecurityRejectionError('拒绝重复安全校验请求头', {
          statusCode: 403,
          code: 'CSRF_REJECTED',
        });
      }

      const hasSecFetchSite = secFetchSiteHeader.present;
      const secFetchSite = hasSecFetchSite
        ? String(secFetchSiteHeader.value ?? '').trim().toLowerCase()
        : '';
      if (hasSecFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        throw new SecurityRejectionError('拒绝 Sec-Fetch-Site 非 same-origin/none 的写请求', {
          statusCode: 403,
          code: 'CSRF_REJECTED',
        });
      }

      let sameOriginProof = secFetchSite === 'same-origin';
      if (originHeader.present) {
        const rawOrigin = String(originHeader.value ?? '').trim();
        if (rawOrigin === '') {
          throw new SecurityRejectionError('非法的 Origin 请求头格式', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }
        if (rawOrigin.toLowerCase() === 'null') {
          throw new SecurityRejectionError('拒绝 Origin: null 的跨源写请求', {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          });
        }
        if (!/^https?:\/\/[^/?#\s]+$/i.test(rawOrigin)) {
          throw new SecurityRejectionError('非法的 Origin 请求头格式', {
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
        if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
          throw new SecurityRejectionError('拒绝非 HTTP(S) 协议的 Origin 写请求', {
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
        if (parsedOrigin.pathname !== '/' || parsedOrigin.search || parsedOrigin.hash) {
          throw new SecurityRejectionError('非法的 Origin 请求头格式', {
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
        sameOriginProof = true;
      }

      const clientMarker = String(clientMarkerHeader.value || '').trim();
      if (!sameOriginProof && clientMarker !== '1') {
        throw new SecurityRejectionError(
          '写请求缺少同源证明（Origin / Sec-Fetch-Site）或客户端头（X-DSH-Redmine-Client: 1）证明',
          {
            statusCode: 403,
            code: 'CSRF_REJECTED',
          }
        );
      }
    }
  }
}
