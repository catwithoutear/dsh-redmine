import { sanitizeAttachmentFilename } from './redmine-client.js';
import {
  escapeHtml,
  unescapeHtmlEntities,
  escapeRedmineCodeBlock,
  OpaqueRegions,
} from './rich-text-utils.js';
import {
  detectRichTextFormat,
  markdownToDualFormatPlainText,
  renderMarkdownToSafeHtml,
} from './markdown-renderer.js';

export { escapeHtml, unescapeHtmlEntities, escapeRedmineCodeBlock, OpaqueRegions };

const ALLOWED_KROKI_TYPES = new Set(['mermaid', 'plantuml', 'graphviz', 'dot', 'ditaa']);
// Null-prototype dictionary prevents prototype-chain lookups (`toString`, `constructor`, `__proto__`)
const KROKI_UPSTREAM_TYPE_MAP = Object.freeze(
  Object.assign(Object.create(null), {
    mermaid: 'mermaid',
    plantuml: 'plantuml',
    graphviz: 'graphviz',
    dot: 'graphviz',
    ditaa: 'ditaa',
  })
);

const SAFE_COLOR_NAMES = new Set([
  'red',
  'green',
  'orange',
  'yellow',
  'purple',
  'gray',
  'grey',
  'blue',
  'teal',
  'navy',
  'brown',
]);

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
]);
const SAFE_INLINE_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;
const ANY_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|avif|svg|svgz)$/i;
const SVG_EXT_RE = /\.svgz?$/i;

const MAX_COLLAPSE_DEPTH = 4;
const MAX_LIST_DEPTH = 6;

// Matches post-Phase-2 escaped URL body: preserves `&amp;` query params while terminating before
// `\u0000` opaque sentinels, whitespace, `<`, raw `&` (e.g. `&quot;`, `&#39;`, `&lt;`, `&gt;`), quotes, and CJK punctuation.
const ESCAPED_URL_BODY_SRC = '(?:[^\\s\\u0000<&"\'，。；：！？（）【】《》、\\u3000]|&amp;)+';
const FULL_SAFE_URL_RE = new RegExp(`^https?:\\/\\/${ESCAPED_URL_BODY_SRC}$`);
const TEXTILE_EXT_LINK_RE = new RegExp(`&quot;((?:(?!&quot;)[^\\n])+)&quot;:(https?:\\/\\/${ESCAPED_URL_BODY_SRC})`, 'g');
const BARE_URL_RE = new RegExp(`(?<![\\w/])(https?:\\/\\/${ESCAPED_URL_BODY_SRC})`, 'g');

const COLLAPSE_OPEN_RE = /^[ \t]*\{\{collapse(?:\(([^}\n]{0,120})\))?[ \t]*$/;
const COLLAPSE_CLOSE_RE = /^[ \t]*\}\}[ \t]*$/;
const MULTILINE_MACRO_OPEN_RE = /^[ \t]*\{\{[A-Za-z_]\w*(?:\(|(?=\s|$))/;
const HEADING_BLOCK_RE = /^h([1-6])(?:\([^)\n]{0,60}\)|\{[^}\n]{0,120}\}|\[[^\]\n]{0,30}\]|&lt;|&gt;|=|-)*\.\s+(.+)$/;
const HR_BLOCK_RE = /^-{3,4}$/;
const BQ_BLOCK_RE = /^bq(?:\([^)\n]{0,60}\)|\{[^}\n]{0,120}\}|&lt;|&gt;|=)*\.\s+(.+)$/;
const MAIL_QUOTE_RE = /^&gt;(?: (.*)|$)/;
const LIST_BLOCK_RE = /^([*#]+)\s+(.+)$/;
const P_PREFIX_RE = /^p(?:&lt;|&gt;|=)?\.\s+/;

const INLINE_BOLD_RE = /(?<![A-Za-z0-9_*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![A-Za-z0-9_*])/g;
const INLINE_EM_RE =
  /(?<=^|[\s([{"'（【「《，。；：、>;])(?<!_)_([^\s_](?:[^_\n]*?[^\s_])?)_(?!_)(?=$|[\s.,;:!?)\]}"'）】」》，。；：、<&])/g;
const INLINE_DEL_RE =
  /(?<=^|[\s([{"'（【「《，。；：、>;])(?<!-)-([^\s-](?:[^-\n]*?[^\s-])?)-(?!-)(?=$|[\s.,;:!?)\]}"'）】」》，。；：、<&])/g;
const INLINE_INS_RE =
  /(?<=^|[\s([{"'（【「《，。；：、>;])(?<!\+)\+([^\s+](?:[^+\n]*?[^\s+])?)\+(?!\+)(?=$|[\s.,;:!?)\]}"'）】」》，。；：、<&])/g;

function isMarkdownTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitMarkdownTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function isNewerAttachment(candidate, existing) {
  const cTime = String(candidate.createdOnUtc || '');
  const eTime = String(existing.createdOnUtc || '');
  if (cTime && eTime && cTime !== eTime) {
    return cTime > eTime;
  }
  return Number(candidate.id) >= Number(existing.id);
}

function buildAttachmentLookup(attachments) {
  const exactMap = new Map();
  const lowerMap = new Map();
  if (!Array.isArray(attachments)) {
    return { exactMap, lowerMap };
  }
  for (const att of attachments) {
    const id = Number(att?.id);
    const filename = typeof att?.filename === 'string' ? att.filename.trim() : '';
    if (!Number.isInteger(id) || id <= 0 || !filename) continue;
    const normalized = {
      id,
      filename,
      contentType: String(att.contentType || att.content_type || ''),
      createdOnUtc: String(att.createdOnUtc || att.created_on || ''),
    };
    const prevExact = exactMap.get(filename);
    if (!prevExact || isNewerAttachment(normalized, prevExact)) {
      exactMap.set(filename, normalized);
    }
    const lowerKey = filename.toLowerCase();
    const prevLower = lowerMap.get(lowerKey);
    if (!prevLower || isNewerAttachment(normalized, prevLower)) {
      lowerMap.set(lowerKey, normalized);
    }
  }
  return { exactMap, lowerMap };
}

function findAttachment(lookup, escapedTarget) {
  if (!lookup || lookup.exactMap.size === 0) return null;
  const unescaped = unescapeHtmlEntities(escapedTarget);
  const direct = lookup.exactMap.get(unescaped) || lookup.lowerMap.get(unescaped.toLowerCase());
  if (direct) return direct;
  if (unescaped.includes('%')) {
    try {
      const decoded = decodeURIComponent(unescaped);
      return lookup.exactMap.get(decoded) || lookup.lowerMap.get(decoded.toLowerCase()) || null;
    } catch {
      return null;
    }
  }
  return null;
}

function isSafeInlineRasterAttachment(att) {
  const filename = String(att?.filename || '').trim();
  const mime = String(att?.contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (SVG_EXT_RE.test(filename) || mime === 'image/svg+xml') {
    return false;
  }
  if (SAFE_INLINE_IMAGE_MIMES.has(mime)) {
    return true;
  }
  return (!mime || mime === 'application/octet-stream') && SAFE_INLINE_IMAGE_EXT_RE.test(filename);
}

function parseTextileImageToken(rawInner, attachmentLookup) {
  if (!rawInner || rawInner.includes('\u0000') || rawInner.includes('\n') || rawInner.includes('!')) {
    return null;
  }
  let body = rawInner;
  // 1. Optional alignment modifier (escaped `<`/`>`/`=`)
  body = body.replace(/^(?:&lt;|&gt;|=)/, '');
  // 2. Optional Textile style/class modifier + Redmine clipboard plugin optional `.` and spaces
  body = body.replace(/^(?:\{[^}\n]{1,120}\}|\([^)\n]{1,60}\))\.?[ \t]*/, '');
  if (!body) return null;

  // 3. Optional trailing `(alt text)` (already post-Phase-2 escaped; never double-escape)
  let escapedTarget = body;
  let capturedEscapedAlt = '';
  const altMatch = /^([^\s][\s\S]*?)\(([^)\n]{1,200})\)$/.exec(body);
  if (altMatch && !/\s$/.test(altMatch[1])) {
    escapedTarget = altMatch[1];
    capturedEscapedAlt = altMatch[2];
  }

  if (!escapedTarget || /^\s|\s$/.test(escapedTarget)) {
    return null;
  }

  const matchedAtt = findAttachment(attachmentLookup, escapedTarget);
  if (matchedAtt) {
    const id = matchedAtt.id;
    const safeName = escapeHtml(sanitizeAttachmentFilename(matchedAtt.filename));
    const safeAlt = capturedEscapedAlt || safeName;
    if (isSafeInlineRasterAttachment(matchedAtt)) {
      return {
        kind: 'raster',
        innerHtml: `<a class="redmine-inline-img-link" href="/api/redmine/attachments/${id}" download="${safeName}" data-action="preview-image" data-image-src="/api/redmine/attachments/${id}" data-image-name="${safeName}" data-image-alt="${safeAlt}" title="点击预览大图：${safeName}"><img class="redmine-inline-img" src="/api/redmine/attachments/${id}" alt="${safeAlt}" loading="lazy" /></a>`,
      };
    }
    return {
      kind: 'inline',
      html: `<a class="redmine-attachment-ref" href="/api/redmine/attachments/${id}" download="${safeName}">${safeAlt}</a>`,
    };
  }

  if (FULL_SAFE_URL_RE.test(escapedTarget) && /^https?:\/\/[^/?#]/i.test(escapedTarget)) {
    return {
      kind: 'inline',
      html: `<a href="${escapedTarget}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${capturedEscapedAlt || escapedTarget}</a>`,
    };
  }

  const unescapedTarget = unescapeHtmlEntities(escapedTarget);
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(unescapedTarget) && ANY_IMAGE_EXT_RE.test(unescapedTarget)) {
    return {
      kind: 'inline',
      html: `<span class="redmine-missing-img">图片附件未找到：${escapedTarget}</span>`,
    };
  }

  return null;
}

function tryParseStandaloneRasterImageLine(trimmed, attachmentLookup) {
  if (
    trimmed.length < 3 ||
    !trimmed.startsWith('!') ||
    !trimmed.endsWith('!') ||
    trimmed.indexOf('!', 1) !== trimmed.length - 1
  ) {
    return null;
  }
  const parsed = parseTextileImageToken(trimmed.slice(1, -1), attachmentLookup);
  if (parsed && parsed.kind === 'raster') {
    return `<figure class="redmine-inline-figure">${parsed.innerHtml}</figure>`;
  }
  return null;
}

function replaceTextileImages(escapedLine, attachmentLookup, htmlHolders) {
  if (!escapedLine.includes('!')) return escapedLine;
  let out = '';
  let i = 0;
  const len = escapedLine.length;
  while (i < len) {
    const openIdx = escapedLine.indexOf('!', i);
    if (openIdx === -1) {
      out += escapedLine.slice(i);
      break;
    }
    if (openIdx > i) {
      out += escapedLine.slice(i, openIdx);
    }
    if (openIdx > 0 && /[A-Za-z0-9_]/.test(escapedLine[openIdx - 1])) {
      out += '!';
      i = openIdx + 1;
      continue;
    }
    const closeIdx = escapedLine.indexOf('!', openIdx + 1);
    if (closeIdx === -1) {
      out += escapedLine.slice(openIdx);
      break;
    }
    if (closeIdx + 1 < len && /[A-Za-z0-9_]/.test(escapedLine[closeIdx + 1])) {
      out += escapedLine.slice(openIdx, closeIdx);
      i = closeIdx;
      continue;
    }
    const parsed = parseTextileImageToken(escapedLine.slice(openIdx + 1, closeIdx), attachmentLookup);
    if (!parsed) {
      // Resume at `closeIdx` so a preceding `!` never swallows the opening `!` of a subsequent `!img.png!`
      out += escapedLine.slice(openIdx, closeIdx);
      i = closeIdx;
      continue;
    }
    if (parsed.kind === 'raster') {
      out += htmlHolders.hide(`<span class="redmine-inline-img-wrap">${parsed.innerHtml}</span>`);
    } else {
      out += htmlHolders.hide(parsed.html);
    }
    i = closeIdx + 1;
  }
  return out;
}

function trimTrailingUrlPunctuation(escapedUrl) {
  let end = escapedUrl.length;
  while (end > 0) {
    const ch = escapedUrl[end - 1];
    if (ch === ';' && escapedUrl.slice(0, end).endsWith('&amp;')) {
      break;
    }
    if (/[.,;:!?\]]/.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')') {
      const slice = escapedUrl.slice(0, end);
      let opens = 0;
      let closes = 0;
      for (let k = 0; k < slice.length; k += 1) {
        if (slice[k] === '(') opens += 1;
        else if (slice[k] === ')') closes += 1;
      }
      if (closes > opens) {
        end -= 1;
        continue;
      }
    }
    break;
  }
  return {
    url: escapedUrl.slice(0, end),
    suffix: escapedUrl.slice(end),
  };
}

function splitTableRowCells(rowInner) {
  const cells = [];
  let start = 0;
  let inWiki = false;
  let inCode = false;
  let closeCodeAt = -1;
  const len = rowInner.length;

  for (let i = 0; i < len; i += 1) {
    if (inWiki) {
      if (rowInner[i] === ']' && rowInner[i + 1] === ']') {
        inWiki = false;
        i += 1;
      }
      continue;
    }
    if (inCode) {
      if (i === closeCodeAt) {
        inCode = false;
        closeCodeAt = -1;
      }
      continue;
    }

    if (rowInner[i] === '[' && rowInner[i + 1] === '[' && rowInner.indexOf(']]', i + 2) !== -1) {
      inWiki = true;
      i += 1;
      continue;
    }

    if (rowInner[i] === '@' && (i === 0 || !/[\w\\]/.test(rowInner[i - 1]))) {
      const nextAt = rowInner.indexOf('@', i + 1);
      if (nextAt > i + 1 && (nextAt + 1 >= len || !/\w/.test(rowInner[nextAt + 1]))) {
        inCode = true;
        closeCodeAt = nextAt;
        continue;
      }
    }

    if (rowInner[i] === '|') {
      cells.push(rowInner.slice(start, i));
      start = i + 1;
    }
  }
  cells.push(rowInner.slice(start));
  return cells;
}

function findClosingCollapseIndex(lines, startIdx) {
  if (!COLLAPSE_OPEN_RE.test(lines[startIdx])) return -1;
  let nest = 1;
  for (let end = startIdx + 1; end < lines.length; end += 1) {
    const cur = lines[end];
    if (COLLAPSE_CLOSE_RE.test(cur)) {
      nest -= 1;
      if (nest === 0) return end;
    } else if (MULTILINE_MACRO_OPEN_RE.test(cur) && !cur.includes('}}')) {
      nest += 1;
    }
  }
  return -1;
}

function isTableLine(trimmed) {
  return trimmed.length >= 2 && trimmed.startsWith('|') && trimmed.endsWith('|');
}

function isBlockBoundaryLine(lines, idx, attachmentLookup, blockOpaqueTokens, depth) {
  const line = lines[idx];
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (blockOpaqueTokens.has(trimmed)) return true;
  if (depth < MAX_COLLAPSE_DEPTH && findClosingCollapseIndex(lines, idx) !== -1) return true;
  if (HEADING_BLOCK_RE.test(trimmed)) return true;
  if (HR_BLOCK_RE.test(trimmed)) return true;
  if (BQ_BLOCK_RE.test(trimmed)) return true;
  if (MAIL_QUOTE_RE.test(trimmed)) return true;
  if (isTableLine(trimmed)) return true;
  if (LIST_BLOCK_RE.test(trimmed)) return true;
  if (tryParseStandaloneRasterImageLine(trimmed, attachmentLookup) !== null) return true;
  return false;
}

/**
 * Ensures every Textile `h1.`..`h4.` heading has a blank line before (if not start of doc) and after it.
 */
export function ensureTextileHeadingBlankLines(text) {
  const lines = String(text).split('\n');
  const out = [];
  const headingRe = /^h[1-4]\.\s+\S/;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const isHeading = headingRe.test(line);
    if (isHeading && out.length > 0 && out[out.length - 1].trim() !== '') {
      out.push('');
    }
    out.push(line);
    if (isHeading && i + 1 < lines.length && lines[i + 1].trim() !== '') {
      out.push('');
    }
  }
  return out.join('\n');
}

export class TextileMacroCodec {
  /**
   * @param {{ krokiBaseUrl?: string, fetchImpl?: typeof fetch, krokiTimeoutMs?: number, krokiMaxBytes?: number }} [options]
   */
  constructor(options = {}) {
    const rawKroki = options.krokiBaseUrl ? String(options.krokiBaseUrl).trim() : '';
    this.krokiBaseUrl = rawKroki ? (rawKroki.endsWith('/') ? rawKroki : `${rawKroki}/`) : undefined;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.krokiTimeoutMs = options.krokiTimeoutMs ?? 3000;
    this.krokiMaxBytes = options.krokiMaxBytes ?? 2 * 1024 * 1024;
  }

  /**
   * Converts Markdown (or mixed Markdown + Redmine Textile macros) into clean Redmine Textile.
   */
  markdownToTextile(rawMarkdown, { appendAiNote = false } = {}) {
    const cleanInput = OpaqueRegions.sanitizeInput(rawMarkdown).replace(/\r\n/g, '\n');
    const opaque = new OpaqueRegions();

    const lines = cleanInput.split('\n');
    const stage1Lines = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      const fenceMatch = /^ {0,3}(`{3,}|~{3,})([A-Za-z0-9_+-]*)[ \t]*$/.exec(line);
      if (fenceMatch) {
        const fenceChars = fenceMatch[1];
        const lang = fenceMatch[2].trim().toLowerCase();
        const closeRe = new RegExp(`^ {0,3}${fenceChars[0]}{${fenceChars.length},}[ \\t]*$`);
        let end = i + 1;
        while (end < lines.length && !closeRe.test(lines[end])) {
          end += 1;
        }
        if (end < lines.length) {
          const body = lines.slice(i + 1, end).join('\n');
          if (ALLOWED_KROKI_TYPES.has(lang)) {
            const krokiMacroType = lang === 'graphviz' ? 'dot/svg' : `${lang}/svg`;
            stage1Lines.push(opaque.hide(`{{kroki(${krokiMacroType})\n${body}\n}}`));
          } else if (lang) {
            stage1Lines.push(
              opaque.hide(`<pre><code class="${escapeHtml(lang)}">\n${escapeRedmineCodeBlock(body)}\n</code></pre>`)
            );
          } else {
            stage1Lines.push(opaque.hide(`<pre><code>\n${escapeRedmineCodeBlock(body)}\n</code></pre>`));
          }
          i = end + 1;
          continue;
        }
      }

      if (/^ {0,3}<pre\b/i.test(line)) {
        let end = i;
        while (end < lines.length && !/<\/pre>/i.test(lines[end])) {
          end += 1;
        }
        if (end < lines.length) {
          const block = lines.slice(i, end + 1).join('\n');
          stage1Lines.push(opaque.hide(block));
          i = end + 1;
          continue;
        }
      }

      const macroStartMatch = /^ {0,3}\{\{[A-Za-z_]\w*(?:\(|(?=\s|\}\}))/.exec(line);
      if (macroStartMatch) {
        if (line.includes('}}')) {
          const replaced = line.replace(/\{\{[A-Za-z_]\w*(?:\([^}\n]*\))?\}\}/g, (m) => opaque.hide(m));
          stage1Lines.push(replaced);
          i += 1;
          continue;
        }
        let end = i + 1;
        let depth = 1;
        while (end < lines.length && depth > 0) {
          const cur = lines[end];
          if (cur.trim() === '}}') {
            depth -= 1;
            if (depth === 0) break;
          } else if (/^ {0,3}\{\{[A-Za-z_]\w*(?:\(|(?=\s))/.test(cur) && !cur.includes('}}')) {
            depth += 1;
          }
          end += 1;
        }
        if (depth === 0 && end < lines.length) {
          const macroBlock = lines.slice(i, end + 1).join('\n');
          stage1Lines.push(opaque.hide(macroBlock));
          i = end + 1;
          continue;
        }
      }

      stage1Lines.push(line);
      i += 1;
    }

    let working = stage1Lines.join('\n');

    working = working.replace(/\{\{[A-Za-z_]\w*(?:\([^}\n]*\))?\}\}/g, (m) => opaque.hide(m));
    working = working.replace(/\[\[[^\]]+\]\]/g, (m) => opaque.hide(m));
    working = working.replace(/%\{color:[^}\n]+\}[^%\n]+%/g, (m) => opaque.hide(m));
    working = working.replace(/(?<![\w\\])@[^@\n]+@(?!\w)/g, (m) => opaque.hide(m));

    working = working.replace(/(`+)([^`\n]+?)\1/g, (_m, _ticks, inner) => {
      const trimmed = inner.trim();
      if (!trimmed) return inner;
      if (trimmed.includes('@') || trimmed.includes('{{') || trimmed.includes('%{')) {
        return opaque.hide(`<code>${escapeRedmineCodeBlock(trimmed)}</code>`);
      }
      return opaque.hide(`@${trimmed}@`);
    });

    const wLines = working.split('\n');
    const convertedLines = [];
    let li = 0;
    while (li < wLines.length) {
      const cur = wLines[li];

      if (cur.trim().includes('|') && li + 1 < wLines.length && isMarkdownTableSeparator(wLines[li + 1])) {
        const headers = splitMarkdownTableRow(cur);
        convertedLines.push(`|_. ${headers.join(' |_. ')} |`);
        li += 2;
        while (li < wLines.length && wLines[li].trim().startsWith('|')) {
          const cells = splitMarkdownTableRow(wLines[li]);
          convertedLines.push(`| ${cells.join(' | ')} |`);
          li += 1;
        }
        continue;
      }

      const hMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(cur);
      if (hMatch) {
        const level = hMatch[1].length;
        convertedLines.push(`h${level}. ${hMatch[2]}`);
        li += 1;
        continue;
      }

      const bqMatch = /^>\s?(.*)$/.exec(cur);
      if (bqMatch) {
        convertedLines.push(`bq. ${bqMatch[1]}`);
        li += 1;
        continue;
      }

      const ulMatch = /^(\s*)-\s+(.+)$/.exec(cur);
      if (ulMatch) {
        const depth = Math.min(4, Math.floor(ulMatch[1].length / 2) + 1);
        convertedLines.push(`${'*'.repeat(depth)} ${ulMatch[2]}`);
        li += 1;
        continue;
      }

      const olMatch = /^(\s*)\d+\.\s+(.+)$/.exec(cur);
      if (olMatch) {
        const depth = Math.min(4, Math.floor(olMatch[1].length / 2) + 1);
        convertedLines.push(`${'#'.repeat(depth)} ${olMatch[2]}`);
        li += 1;
        continue;
      }

      convertedLines.push(cur);
      li += 1;
    }

    working = convertedLines.join('\n');

    working = working.replace(/!\[[^\]]*\]\(([^)\s]+)\)/g, (_m, target) => opaque.hide(`!${target}!`));
    // Sanitize quotes inside Markdown link labels so Textile `"Label":url` syntax cannot break
    working = working.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s"]+)(?:"[^)]*)?\)/g, (_m, label, url) => {
      const safeLabel = label.replace(/"/g, "'");
      return `"${safeLabel}":${url}`;
    });

    working = working.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
    working = working.replace(/~~([^~\n]+)~~/g, '-$1-');

    working = ensureTextileHeadingBlankLines(working);
    let finalTextile = opaque.restore(working);

    if (appendAiNote) {
      finalTextile = `${finalTextile.trimEnd()}\n\n---\n_由 DSH Redmine 助手根据会话上下文辅助整理_`;
    }
    return finalTextile;
  }

  /**
   * Requests Kroki SVG rendering with strict SSRF/XSS guardrails:
   * - Null-prototype `Object.hasOwn` lookup prevents `toString`/`__proto__` prototype pollution
   * - Trailing-slash normalized `krokiBaseUrl`, `redirect: 'error'`, `3000ms` timeout, `2MB` byte stream cap
   * - Strict media-type token match `=== 'image/svg+xml'`
   */
  async _fetchKrokiDataUri(diagramType, diagramSource) {
    if (!this.krokiBaseUrl || !Object.hasOwn(KROKI_UPSTREAM_TYPE_MAP, diagramType)) {
      return null;
    }
    const upstreamType = KROKI_UPSTREAM_TYPE_MAP[diagramType];
    const targetUrl = new URL(`${upstreamType}/svg`, this.krokiBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Kroki timeout')), this.krokiTimeoutMs);
    try {
      const res = await this.fetchImpl(targetUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Accept: 'image/svg+xml',
        },
        body: diagramSource,
        redirect: 'error',
        signal: controller.signal,
      });

      if (!res.ok) return null;
      const rawContentType = String(res.headers.get('content-type') || '').toLowerCase();
      const mediaTypeToken = rawContentType.split(';')[0].trim();
      if (mediaTypeToken !== 'image/svg+xml') {
        return null;
      }

      const chunks = [];
      let total = 0;
      if (res.body) {
        for await (const chunk of res.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > this.krokiMaxBytes) {
            return null;
          }
          chunks.push(buf);
        }
      }
      const svgBuffer = Buffer.concat(chunks);
      if (svgBuffer.length === 0) return null;
      return `data:image/svg+xml;base64,${svgBuffer.toString('base64')}`;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Renders Redmine Textile into sanitized, XSS-safe HTML:
   * - Phase 1: Freeze `<pre><code>`, `<pre>`, `{{kroki(...)}}`, then single-line `<code>` blocks FIRST
   *   (tracking Phase-1 block tokens separately from inline tokens).
   * - Phase 2: Escape ALL remaining raw HTML characters (`<`, `>`, `&`, `"`, `'`) to guarantee zero XSS.
   * - Phase 3: Parse block constructs (`{{collapse}}`, headings, rules, blockquotes, tables, nested lists,
   *   standalone raster images, and soft-break paragraphs) BEFORE inline formatting.
   * - Phase 4: Format inline constructs (`@term@`, `%{color}%`, Textile images, `[[Wiki]]`, links, `#issue`,
   *   CJK-safe emphasis) while rejecting `\u0000` opaque sentinels in all attribute captures.
   *
   * @param {string} rawTextile
   * @param {{ attachments?: Array<{ id: number, filename: string, contentType?: string, createdOnUtc?: string }> }} [options]
   */
  async renderTextileToSafeHtml(rawTextile, options = {}) {
    const clean = OpaqueRegions.sanitizeInput(rawTextile).replace(/\r\n?/g, '\n');
    const htmlHolders = new OpaqueRegions();
    const blockOpaqueTokens = new Set();
    const attachmentLookup = buildAttachmentLookup(options.attachments);
    /** @type {import('../types.js').KrokiFallbackBlockDto[]} */
    const krokiFallbackBlocks = [];
    let krokiIndex = 0;

    // 1. Freeze `<pre><code>...</code></pre>` and `<pre>...</pre>` FIRST (prevents executing macros inside code examples!)
    let stage = clean.replace(
      /<pre>\s*<code(?:\s+class="([^"]*)")?>([\s\S]*?)<\/code>\s*<\/pre>/gi,
      (_m, lang, inner) => {
        const normalizedInner = unescapeHtmlEntities(inner);
        const clsAttr = lang ? ` class="lang-${escapeHtml(lang)}"` : '';
        const tok = htmlHolders.hide(
          `<pre class="redmine-code-block"><code${clsAttr}>${escapeHtml(normalizedInner.trim())}</code></pre>`
        );
        blockOpaqueTokens.add(tok);
        return tok;
      }
    );
    stage = stage.replace(/<pre>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
      const tok = htmlHolders.hide(
        `<pre class="redmine-code-block"><code>${escapeHtml(unescapeHtmlEntities(inner).trim())}</code></pre>`
      );
      blockOpaqueTokens.add(tok);
      return tok;
    });

    // 2. Extract multi-line `{{kroki(type)` or `{{kroki(type/svg)` macros outside `<pre>` blocks
    //    BEFORE single-line `<code>` freezing so diagram HTML labels (`<code>foo</code>`) stay intact!
    const krokiBlocks = [];
    stage = stage.replace(
      /\{\{kroki\(\s*([A-Za-z0-9_-]+)(?:\/[A-Za-z0-9_-]+)?\s*\)[ \t]*\n([\s\S]*?)\n[ \t]*\}\}/g,
      (_match, rawType, body) => {
        const idx = krokiIndex++;
        const rawLower = String(rawType).trim().toLowerCase();
        const normalizedType = Object.hasOwn(KROKI_UPSTREAM_TYPE_MAP, rawLower)
          ? KROKI_UPSTREAM_TYPE_MAP[rawLower]
          : rawLower;
        const placeholder = `\u0000KROKI_PENDING_${htmlHolders.nonce}_${idx}\u0000`;
        krokiBlocks.push({ idx, diagramType: normalizedType, source: body, placeholder });
        return placeholder;
      }
    );

    const resolvedKroki = await Promise.all(
      krokiBlocks.map(async (blk) => {
        const dataUri = await this._fetchKrokiDataUri(blk.diagramType, blk.source);
        if (dataUri) {
          const tok = htmlHolders.hide(
            `<figure class="redmine-kroki-figure"><img class="redmine-kroki-img" src="${dataUri}" alt="${escapeHtml(blk.diagramType)} 图表" loading="lazy" /></figure>`
          );
          blockOpaqueTokens.add(tok);
          return { placeholder: blk.placeholder, html: tok };
        }
        krokiFallbackBlocks.push({
          index: blk.idx,
          diagramType: blk.diagramType,
          source: blk.source,
        });
        const tok = htmlHolders.hide(
          `<div class="redmine-kroki-fallback" data-diagram-type="${escapeHtml(blk.diagramType)}"><div class="redmine-kroki-fallback-bar">流程图源码（${escapeHtml(blk.diagramType)}）</div><pre><code>${escapeHtml(blk.source)}</code></pre></div>`
        );
        blockOpaqueTokens.add(tok);
        return { placeholder: blk.placeholder, html: tok };
      })
    );

    for (const item of resolvedKroki) {
      stage = stage.replace(item.placeholder, () => item.html);
    }

    // 2b. Freeze attribute-free single-line inline `<code>...</code>` AFTER Kroki extraction (NOT in `blockOpaqueTokens`)
    stage = stage.replace(/<code>([^\n]*?)<\/code>/gi, (_m, inner) => {
      const normalizedInner = unescapeHtmlEntities(inner);
      return htmlHolders.hide(`<code class="redmine-term">${escapeHtml(normalizedInner)}</code>`);
    });

    // 3. Escape ALL remaining raw HTML characters (`<`, `>`, `&`, `"`, `'`) to guarantee zero XSS
    stage = escapeHtml(stage);

    // 4. Inline formatter (operates on post-Phase-2 escaped text; never double-escapes post-Phase-2 captures)
    const formatInline = (escapedLine) => {
      if (!escapedLine) return '';
      let s = escapedLine;

      // 4.1 `@term@`
      s = s.replace(/(?<![\w\\])@([^@\n]+)@(?!\w)/g, (_m, term) =>
        htmlHolders.hide(`<code class="redmine-term">${term}</code>`)
      );

      // 4.2 `%{color:xxx}label%`
      s = s.replace(/%\{color:([#A-Za-z0-9]+)\}([^%\n]+)%/g, (_m, rawColor, label) => {
        const lower = rawColor.toLowerCase();
        const isSafeNamed = SAFE_COLOR_NAMES.has(lower);
        const isSafeHex = SAFE_HEX_COLOR_RE.test(rawColor);
        if (!isSafeNamed && !isSafeHex) {
          return label;
        }
        return htmlHolders.hide(
          `<span class="redmine-semantic-tag" data-color="${escapeHtml(lower)}">${label}</span>`
        );
      });

      // 4.3 Textile inline images via O(N) cursor scanner
      s = replaceTextileImages(s, attachmentLookup, htmlHolders);

      // 4.4 `[[target|label]]` (target excludes `\u0000` and `\n`; unescape once before encodeURIComponent)
      s = s.replace(/\[\[([^\]|\u0000\n]+)(?:\|([^\]\n]+))?\]\]/g, (_m, escapedTarget, escapedLabel) => {
        const rawTarget = unescapeHtmlEntities(escapedTarget);
        const display = escapedLabel || escapedTarget;
        const encodedHref = escapeHtml(encodeURIComponent(rawTarget));
        return htmlHolders.hide(
          `<a href="#wiki:${encodedHref}" class="redmine-wiki-link" data-wiki-page="${escapedTarget}">${display}</a>`
        );
      });

      // 4.5 Textile external links `"label":https://...`
      s = s.replace(TEXTILE_EXT_LINK_RE, (match, label, rawUrl) => {
        const { url, suffix } = trimTrailingUrlPunctuation(rawUrl);
        if (!/^https?:\/\/[^/?#]/i.test(url)) return match;
        return (
          htmlHolders.hide(
            `<a href="${url}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${label}</a>`
          ) + suffix
        );
      });

      // 4.6 Bare URLs `https?://...`
      s = s.replace(BARE_URL_RE, (match, rawUrl) => {
        const { url, suffix } = trimTrailingUrlPunctuation(rawUrl);
        if (!/^https?:\/\/[^/?#]/i.test(url)) return match;
        return (
          htmlHolders.hide(
            `<a href="${url}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${url}</a>`
          ) + suffix
        );
      });

      // 4.7 Issue references `#12345`
      s = s.replace(/(?<![!&\w])#(\d{2,7})\b/g, (_m, idStr) =>
        htmlHolders.hide(
          `<a href="#issue:${idStr}" class="redmine-issue-ref" data-issue-id="${idStr}">#${idStr}</a>`
        )
      );

      // 4.8 CJK-safe emphasis with self-delimiter guards
      s = s.replace(INLINE_BOLD_RE, '<strong>$1</strong>');
      s = s.replace(INLINE_EM_RE, '<em>$1</em>');
      s = s.replace(INLINE_DEL_RE, '<del>$1</del>');
      s = s.replace(INLINE_INS_RE, '<ins>$1</ins>');

      return s;
    };

    // 5. Recursive block-level parser (runs BEFORE `formatInline`)
    const renderBlocks = (lines, depth = 0) => {
      const outBlocks = [];
      let idx = 0;

      while (idx < lines.length) {
        const line = lines[idx];
        const trimmed = line.trim();
        if (!trimmed) {
          idx += 1;
          continue;
        }

        // Step 1: Closed `{{collapse(...) ... }}`
        if (depth < MAX_COLLAPSE_DEPTH) {
          const closeIdx = findClosingCollapseIndex(lines, idx);
          if (closeIdx !== -1) {
            const openMatch = COLLAPSE_OPEN_RE.exec(lines[idx]);
            const summaryTitle = openMatch?.[1]?.trim() || '展开详情';
            const bodyHtml = renderBlocks(lines.slice(idx + 1, closeIdx), depth + 1);
            outBlocks.push(
              `<details class="redmine-collapse"><summary class="redmine-collapse-summary">${summaryTitle}</summary><div class="redmine-collapse-body">${bodyHtml}</div></details>`
            );
            idx = closeIdx + 1;
            continue;
          }
        }

        // Step 2: Standalone Phase-1 block opaque placeholder (`<pre>`, `{{kroki}}`)
        if (blockOpaqueTokens.has(trimmed)) {
          outBlocks.push(trimmed);
          idx += 1;
          continue;
        }

        // Step 3: Headings `h1.`–`h6.`
        const hMatch = HEADING_BLOCK_RE.exec(trimmed);
        if (hMatch) {
          const lvl = hMatch[1];
          outBlocks.push(`<h${lvl} class="redmine-h${lvl}">${formatInline(hMatch[2])}</h${lvl}>`);
          idx += 1;
          continue;
        }

        // Step 4: Horizontal rule
        if (HR_BLOCK_RE.test(trimmed)) {
          outBlocks.push('<hr class="redmine-hr" />');
          idx += 1;
          continue;
        }

        // Step 5a: Textile `bq.` blockquote (absorbs continuation lines until block boundary)
        const bqMatch = BQ_BLOCK_RE.exec(trimmed);
        if (bqMatch) {
          const bqLines = [formatInline(bqMatch[1])];
          idx += 1;
          while (idx < lines.length && !isBlockBoundaryLine(lines, idx, attachmentLookup, blockOpaqueTokens, depth)) {
            bqLines.push(formatInline(lines[idx].trim()));
            idx += 1;
          }
          outBlocks.push(`<blockquote class="redmine-bq">${bqLines.join('<br />')}</blockquote>`);
          continue;
        }

        // Step 5b: Mail-style `> ` blockquote
        if (MAIL_QUOTE_RE.test(trimmed)) {
          const quoteLines = [];
          while (idx < lines.length) {
            const qm = MAIL_QUOTE_RE.exec(lines[idx].trim());
            if (!qm) break;
            quoteLines.push(formatInline(qm[1] ?? ''));
            idx += 1;
          }
          outBlocks.push(`<blockquote class="redmine-bq">${quoteLines.join('<br />')}</blockquote>`);
          continue;
        }

        // Step 6: Tables with pipe-aware `splitTableRowCells`
        if (isTableLine(trimmed)) {
          const headRows = [];
          const bodyRows = [];
          let inHead = true;
          while (idx < lines.length && isTableLine(lines[idx].trim())) {
            const rawCells = splitTableRowCells(lines[idx].trim().slice(1, -1));
            const isHeaderRow = rawCells.length > 0 && rawCells.every((c) => /^_\.(?:\s|$)/.test(c.trim()));
            if (isHeaderRow && inHead && bodyRows.length === 0) {
              const ths = rawCells
                .map((c) => `<th>${formatInline(c.trim().replace(/^_\.\s*/, ''))}</th>`)
                .join('');
              headRows.push(`<tr>${ths}</tr>`);
            } else {
              inHead = false;
              const tds = rawCells
                .map((c) => {
                  const ct = c.trim();
                  if (/^_\.(?:\s|$)/.test(ct)) {
                    return `<th>${formatInline(ct.replace(/^_\.\s*/, ''))}</th>`;
                  }
                  const alignMatch = /^(&lt;|&gt;|=)\.(?:\s+|$)([\s\S]*)$/.exec(ct);
                  if (alignMatch) {
                    const cls =
                      alignMatch[1] === '&lt;'
                        ? ' class="redmine-align-left"'
                        : alignMatch[1] === '&gt;'
                          ? ' class="redmine-align-right"'
                          : ' class="redmine-align-center"';
                    return `<td${cls}>${formatInline(alignMatch[2])}</td>`;
                  }
                  return `<td>${formatInline(ct)}</td>`;
                })
                .join('');
              bodyRows.push(`<tr>${tds}</tr>`);
            }
            idx += 1;
          }
          const headHtml = headRows.length > 0 ? `<thead>${headRows.join('')}</thead>` : '';
          const bodyHtml = bodyRows.length > 0 ? `<tbody>${bodyRows.join('')}</tbody>` : '';
          outBlocks.push(
            `<div class="redmine-table-wrap"><table class="redmine-table">${headHtml}${bodyHtml}</table></div>`
          );
          continue;
        }

        // Step 7: Multi-level nested lists (`*` / `#`) using `markerLen` stack for strict HTML5 validity
        if (LIST_BLOCK_RE.test(trimmed)) {
          const parts = [];
          /** @type {Array<{ tag: 'ul' | 'ol', liOpen: boolean, markerLen: number }>} */
          const stack = [];
          const tagOf = (ch) => (ch === '*' ? 'ul' : 'ol');

          while (idx < lines.length) {
            const lm = LIST_BLOCK_RE.exec(lines[idx].trim());
            if (!lm) break;
            const rawMarkers = lm[1].slice(0, MAX_LIST_DEPTH);
            const itemText = lm[2];

            let common = 0;
            while (
              common < stack.length &&
              stack[common].markerLen <= rawMarkers.length &&
              stack[common].tag === tagOf(rawMarkers[stack[common].markerLen - 1])
            ) {
              common += 1;
            }

            while (stack.length > common) {
              const popped = stack.pop();
              if (popped.liOpen) parts.push('</li>');
              parts.push(`</${popped.tag}>`);
            }

            const topLen = stack.length > 0 ? stack[stack.length - 1].markerLen : 0;
            if (rawMarkers.length > topLen) {
              const nextTag = tagOf(rawMarkers[rawMarkers.length - 1]);
              stack.push({ tag: nextTag, liOpen: false, markerLen: rawMarkers.length });
              parts.push(`<${nextTag} class="redmine-${nextTag}">`);
            } else if (stack.length > 0 && stack[stack.length - 1].liOpen) {
              parts.push('</li>');
              stack[stack.length - 1].liOpen = false;
            }

            parts.push(`<li>${formatInline(itemText)}`);
            stack[stack.length - 1].liOpen = true;
            idx += 1;
          }

          while (stack.length > 0) {
            const popped = stack.pop();
            if (popped.liOpen) parts.push('</li>');
            parts.push(`</${popped.tag}>`);
          }
          outBlocks.push(parts.join(''));
          continue;
        }

        // Step 8: Standalone raster image line -> `<figure class="redmine-inline-figure">`
        const standaloneFigure = tryParseStandaloneRasterImageLine(trimmed, attachmentLookup);
        if (standaloneFigure !== null) {
          outBlocks.push(standaloneFigure);
          idx += 1;
          continue;
        }

        // Step 9: Paragraphs with `<br />` soft breaks (always consumes starting line first)
        const firstLine = trimmed.replace(P_PREFIX_RE, '');
        const pLines = [formatInline(firstLine)];
        idx += 1;
        while (idx < lines.length && !isBlockBoundaryLine(lines, idx, attachmentLookup, blockOpaqueTokens, depth)) {
          pLines.push(formatInline(lines[idx].trim()));
          idx += 1;
        }
        outBlocks.push(`<p class="redmine-p">${pLines.join('<br />')}</p>`);
      }

      return outBlocks.join('\n');
    };

    const blocksHtml = renderBlocks(stage.split('\n'), 0);
    const renderedHtml = htmlHolders.restore(blocksHtml);
    return {
      renderedHtml,
      krokiFallbackBlocks,
    };
  }

  /**
   * Read-path dispatcher supporting `format: 'auto' | 'textile' | 'markdown'`.
   */
  async renderRichText(rawText, { format = 'auto', attachments = [] } = {}) {
    const mode = String(format || 'auto').trim().toLowerCase();
    if (mode === 'markdown') {
      return await renderMarkdownToSafeHtml(rawText, { attachments });
    }
    if (mode === 'textile') {
      return await this.renderTextileToSafeHtml(rawText, { attachments });
    }
    const detected = detectRichTextFormat(rawText);
    if (detected === 'markdown') {
      return await renderMarkdownToSafeHtml(rawText, { attachments });
    }
    return await this.renderTextileToSafeHtml(rawText, { attachments });
  }

  /**
   * Write-path formatter: NEVER sniffs single issue content.
   * Strictly follows explicit `textFormatting` (`'textile'` | `'markdown'`), and emits dual-format-compatible
   * plain text with a configuration hint when `textFormatting` is still `'auto'`.
   */
  formatOutgoingText(rawMarkdown, { textFormatting = 'auto', appendAiNote = false } = {}) {
    const mode = String(textFormatting || 'auto').trim().toLowerCase();
    if (mode === 'textile') {
      return {
        text: this.markdownToTextile(rawMarkdown, { appendAiNote }),
        formatUsed: 'textile',
        formatWarning: '',
      };
    }
    if (mode === 'markdown') {
      const clean = OpaqueRegions.sanitizeInput(rawMarkdown).replace(/\r\n?/g, '\n').trim();
      const text = appendAiNote && clean ? `${clean}\n\n---\n_由 AI 辅助整理_` : clean;
      return {
        text,
        formatUsed: 'markdown',
        formatWarning: '',
      };
    }
    return {
      text: markdownToDualFormatPlainText(rawMarkdown, { appendAiNote }),
      formatUsed: 'plain',
      formatWarning:
        '当前正文格式为自动识别（auto），写路径已回退为双格式兼容纯文本以防语法错乱；建议在设置页或 Profile 中显式配置 textile 或 markdown。',
    };
  }

  async previewMarkdown(markdown, { appendAiNote = false, attachments = [], textFormatting = 'textile' } = {}) {
    const mode = String(textFormatting || 'textile').trim().toLowerCase();
    if (mode === 'markdown') {
      const formatted = this.formatOutgoingText(markdown, { textFormatting: 'markdown', appendAiNote });
      const { renderedHtml, krokiFallbackBlocks } = await renderMarkdownToSafeHtml(formatted.text, { attachments });
      return {
        textile: formatted.text,
        formattedText: formatted.text,
        formatUsed: 'markdown',
        renderedHtml,
        krokiFallbackBlocks,
      };
    }
    if (mode === 'auto') {
      const formatted = this.formatOutgoingText(markdown, { textFormatting: 'auto', appendAiNote });
      const renderedHtml = `<p class="redmine-p">${escapeHtml(formatted.text).replace(/\n/g, '<br />')}</p>`;
      return {
        textile: formatted.text,
        formattedText: formatted.text,
        formatUsed: 'plain',
        formatWarning: formatted.formatWarning,
        renderedHtml,
        krokiFallbackBlocks: [],
      };
    }
    const textile = this.markdownToTextile(markdown, { appendAiNote });
    const { renderedHtml, krokiFallbackBlocks } = await this.renderTextileToSafeHtml(textile, { attachments });
    return {
      textile,
      formattedText: textile,
      formatUsed: 'textile',
      renderedHtml,
      krokiFallbackBlocks,
    };
  }
}
