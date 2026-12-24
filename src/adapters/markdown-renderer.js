/**
 * Zero-dependency CommonMark Core Subset Renderer & Dual-Format Plain-Text Fallback (`src/adapters/markdown-renderer.js`).
 *
 * Security invariants:
 * - Zero raw HTML passthrough: all non-code input is HTML-escaped BEFORE inline/block markdown parsing.
 * - Strict URL protocol allowlist (`http:` / `https:` ONLY): blocks `javascript:`, `data:`, `vbscript:`, and embedded credentials.
 * - Images `![alt](target)` route exclusively through the same-origin authenticated attachment proxy `/api/redmine/attachments/:id`
 *   (downgrading SVG/SVGZ to download links and external image URLs to safe links, matching Textile security guarantees).
 */
import { sanitizeAttachmentFilename } from './redmine-client.js';
import { OpaqueRegions, escapeHtml, unescapeHtmlEntities } from './rich-text-utils.js';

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

const MAX_LIST_DEPTH = 6;
const ESCAPED_URL_BODY_SRC = '(?:[^\\s\\u0000<&"\'，。；：！？（）【】《》、\\u3000]|&amp;)+';
const BARE_URL_RE = new RegExp(`(?<![\\w/])(https?:\\/\\/${ESCAPED_URL_BODY_SRC})`, 'g');

function isNewerAttachment(candidate, existing) {
  const cTime = String(candidate.createdOnUtc || '');
  const eTime = String(existing.createdOnUtc || '');
  if (cTime && eTime && cTime !== eTime) return cTime > eTime;
  return Number(candidate.id) >= Number(existing.id);
}

function buildAttachmentLookup(attachments) {
  const exactMap = new Map();
  const lowerMap = new Map();
  if (!Array.isArray(attachments)) return { exactMap, lowerMap };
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
    if (!prevExact || isNewerAttachment(normalized, prevExact)) exactMap.set(filename, normalized);
    const lowerKey = filename.toLowerCase();
    const prevLower = lowerMap.get(lowerKey);
    if (!prevLower || isNewerAttachment(normalized, prevLower)) lowerMap.set(lowerKey, normalized);
  }
  return { exactMap, lowerMap };
}

function findAttachment(lookup, rawTarget) {
  if (!lookup || lookup.exactMap.size === 0) return null;
  const unescaped = unescapeHtmlEntities(String(rawTarget || '').trim());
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
  if (SVG_EXT_RE.test(filename) || mime === 'image/svg+xml') return false;
  if (SAFE_INLINE_IMAGE_MIMES.has(mime)) return true;
  return (!mime || mime === 'application/octet-stream') && SAFE_INLINE_IMAGE_EXT_RE.test(filename);
}

/**
 * Validates an external link/image URL strictly against `http:` / `https:` with zero embedded credentials.
 * Returns normalized escaped href string or `null` if rejected (e.g. `javascript:`, `data:`, `vbscript:`).
 */
export function sanitizeSafeHttpHref(rawEscapedUrl) {
  if (!rawEscapedUrl || rawEscapedUrl.includes('\u0000')) return null;
  // Strip optional Markdown title (`url "title"`) and angle brackets (`<url>`)
  let target = unescapeHtmlEntities(String(rawEscapedUrl).trim());
  if (target.startsWith('<') && target.endsWith('>')) {
    target = target.slice(1, -1).trim();
  } else {
    target = target.split(/\s+/, 1)[0];
  }
  // Reject control characters / obfuscated schemes like `java\tscript:`
  if (!target || /[\u0000-\u0020\u007f]/.test(target)) return null;
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return escapeHtml(parsed.href);
}

function isDangerousProtocol(rawTarget) {
  const cleaned = unescapeHtmlEntities(String(rawTarget || ''))
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .trim();
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (!schemeMatch) return false;
  const scheme = schemeMatch[1].toLowerCase();
  return scheme !== 'http' && scheme !== 'https';
}

function parseMarkdownImage(escapedAlt, escapedTargetRaw, attachmentLookup) {
  if (escapedTargetRaw.includes('\u0000') || escapedAlt.includes('\u0000')) {
    return null;
  }
  const strippedTarget = String(escapedTargetRaw || '')
    .trim()
    .replace(/^&lt;([\s\S]+)&gt;$/, '$1')
    .split(/\s+/, 1)[0];

  if (!strippedTarget || isDangerousProtocol(strippedTarget)) {
    return { kind: 'inline', html: `<span class="redmine-missing-img">${escapedAlt || '[blocked image]'}</span>` };
  }

  const matchedAtt = findAttachment(attachmentLookup, strippedTarget);
  if (matchedAtt) {
    const id = matchedAtt.id;
    const safeName = escapeHtml(sanitizeAttachmentFilename(matchedAtt.filename));
    const safeAlt = escapedAlt || safeName;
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

  const safeHref = sanitizeSafeHttpHref(strippedTarget);
  if (safeHref) {
    return {
      kind: 'inline',
      html: `<a href="${safeHref}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${escapedAlt || safeHref}</a>`,
    };
  }

  const unescapedTarget = unescapeHtmlEntities(strippedTarget);
  if (ANY_IMAGE_EXT_RE.test(unescapedTarget)) {
    return {
      kind: 'inline',
      html: `<span class="redmine-missing-img">图片附件未找到：${strippedTarget}</span>`,
    };
  }
  return null;
}

function isMdTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitMdTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += trimmed[i];
  }
  cells.push(cur.trim());
  return cells;
}

function parseMdColumnAlignments(sepLine) {
  return splitMdTableCells(sepLine).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
}

function isMarkdownBlockBoundary(lines, idx, blockTokens) {
  const raw = lines[idx];
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (blockTokens.has(trimmed)) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) return true;
  if (/^&gt;(?: |$)/.test(trimmed)) return true;
  if (/^[ \t]*(?:[-*+]|\d+\.)\s+/.test(raw)) return true;
  if (trimmed.includes('|') && idx + 1 < lines.length && isMdTableSeparator(lines[idx + 1])) return true;
  if (/^!\[[^\]]*\]\([^)\n]+\)$/.test(trimmed)) return true;
  return false;
}

/**
 * Renders CommonMark core subset into sanitized, XSS-safe HTML matching `.rm-prose` / `.redmine-*` classes.
 */
export async function renderMarkdownToSafeHtml(rawMarkdown, options = {}) {
  const clean = OpaqueRegions.sanitizeInput(rawMarkdown).replace(/\r\n?/g, '\n');
  const htmlHolders = new OpaqueRegions();
  const blockTokens = new Set();
  const attachmentLookup = buildAttachmentLookup(options.attachments);

  // Phase 1: Freeze fenced code blocks & inline code spans BEFORE HTML-escaping remaining text
  const rawLines = clean.split('\n');
  const stageLines = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})([A-Za-z0-9_+-]*)[ \t]*$/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2].trim().toLowerCase();
      const bodyLines = [];
      i += 1;
      while (i < rawLines.length) {
        const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(rawLines[i])) {
          i += 1;
          break;
        }
        bodyLines.push(rawLines[i]);
        i += 1;
      }
      const langAttr = lang && /^[a-z0-9_+-]+$/.test(lang) ? ` class="language-${lang}"` : '';
      const codeHtml = `<pre class="redmine-code-block"><code${langAttr}>${escapeHtml(bodyLines.join('\n'))}</code></pre>`;
      const tok = htmlHolders.hide(codeHtml);
      blockTokens.add(tok);
      stageLines.push(tok);
      continue;
    }

    // Freeze inline backtick code spans (supports single/double backticks) before escaping the rest of the line
    let lineOut = '';
    let pos = 0;
    while (pos < line.length) {
      const bt = line.indexOf('`', pos);
      if (bt === -1) {
        lineOut += escapeHtml(line.slice(pos));
        break;
      }
      if (bt > pos) {
        lineOut += escapeHtml(line.slice(pos, bt));
      }
      let ticks = 1;
      while (bt + ticks < line.length && line[bt + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      const closeIdx = line.indexOf(delim, bt + ticks);
      if (closeIdx === -1) {
        lineOut += escapeHtml(line.slice(bt));
        break;
      }
      const innerCode = line.slice(bt + ticks, closeIdx);
      lineOut += htmlHolders.hide(`<code class="redmine-term">${escapeHtml(innerCode)}</code>`);
      pos = closeIdx + ticks;
    }
    stageLines.push(lineOut);
    i += 1;
  }

  const formatInline = (escapedText) => {
    let s = escapedText;

    // 1. Images `![alt](url)`
    s = s.replace(/!\[([^\]]*)\]\(([^)\n]+)\)/g, (full, altText, targetRaw) => {
      const parsed = parseMarkdownImage(altText, targetRaw, attachmentLookup);
      if (!parsed) return full;
      const html = parsed.kind === 'raster' ? parsed.innerHtml : parsed.html;
      return htmlHolders.hide(html);
    });

    // 2. Links `[label](url)` with strict http(s) protocol allowlist
    s = s.replace(/\[([^\]]+)\]\(([^)\n]+)\)/g, (full, labelText, urlRaw) => {
      if (urlRaw.includes('\u0000')) return full;
      if (labelText.includes('\u0000') && htmlHolders.restore(labelText).includes('<a ')) {
        return full;
      }
      const safeHref = sanitizeSafeHttpHref(urlRaw);
      if (!safeHref) {
        return htmlHolders.hide(`<span class="redmine-blocked-link">${labelText}</span>`);
      }
      return htmlHolders.hide(
        `<a href="${safeHref}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${labelText}</a>`
      );
    });

    // 3. Wiki links `[[Page|Label]]`
    s = s.replace(/\[\[([^\]|\n\u0000]+)(?:\|([^\]\n\u0000]+))?\]\]/g, (_m, page, label) => {
      const pageClean = String(page).trim();
      const display = label ? String(label).trim() : pageClean;
      return htmlHolders.hide(
        `<a href="#wiki:${pageClean}" class="redmine-wiki-link" data-wiki-page="${pageClean}">${display}</a>`
      );
    });

    // 4. Bare `https?://` auto-links
    s = s.replace(BARE_URL_RE, (rawUrl) => {
      const safeHref = sanitizeSafeHttpHref(rawUrl);
      if (!safeHref) return rawUrl;
      return htmlHolders.hide(
        `<a href="${safeHref}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${rawUrl}</a>`
      );
    });

    // 5. Issue reference `#12345`
    s = s.replace(/(^|[^A-Za-z0-9_&#])#(\d{1,8})\b/g, (_m, lead, idNum) => {
      return `${lead}${htmlHolders.hide(`<span class="redmine-issue-ref">#${idNum}</span>`)}`;
    });

    // 6. Strong, emphasis, and strikethrough
    s = s.replace(/\*\*([^\s*](?:[^*\n]*?[^\s*])?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^\s_](?:[^_\n]*?[^\s_])?)__/g, '<strong>$1</strong>');
    s = s.replace(/~~([^\s~](?:[^~\n]*?[^\s~])?)~~/g, '<del>$1</del>');
    s = s.replace(/(?<!\*)\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g, '<em>$1</em>');
    s = s.replace(
      /(?<=^|[\s([{"'（【「《，。；：、>;])(?<!_)_([^\s_](?:[^_\n]*?[^\s_])?)_(?!_)(?=$|[\s.,;:!?)\]}"'）】」》，。；：、<&])/g,
      '<em>$1</em>'
    );

    return s;
  };

  // Phase 3: Block parser
  const outBlocks = [];
  let idx = 0;
  while (idx < stageLines.length) {
    const rawLine = stageLines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed) {
      idx += 1;
      continue;
    }

    if (blockTokens.has(trimmed)) {
      outBlocks.push(trimmed);
      idx += 1;
      continue;
    }

    // ATX Headings `#`..`######`
    const hm = /^(#{1,6})\s+(.+?)(?:\s+#+)?$/.exec(trimmed);
    if (hm) {
      const lvl = hm[1].length;
      outBlocks.push(`<h${lvl} class="redmine-h${lvl}">${formatInline(hm[2])}</h${lvl}>`);
      idx += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      outBlocks.push('<hr class="redmine-hr" />');
      idx += 1;
      continue;
    }

    // Standalone image line -> `<figure class="redmine-inline-figure">`
    const standaloneImg = /^!\[([^\]]*)\]\(([^)\n]+)\)$/.exec(trimmed);
    if (standaloneImg) {
      const parsed = parseMarkdownImage(standaloneImg[1], standaloneImg[2], attachmentLookup);
      if (parsed && parsed.kind === 'raster') {
        outBlocks.push(`<figure class="redmine-inline-figure">${parsed.innerHtml}</figure>`);
        idx += 1;
        continue;
      }
    }

    // Blockquotes `> ...`
    if (/^&gt;(?: |$)/.test(trimmed)) {
      const qLines = [];
      while (idx < stageLines.length) {
        const qm = /^&gt;(?: (.*)|$)/.exec(stageLines[idx].trim());
        if (!qm) break;
        qLines.push(formatInline(qm[1] ?? ''));
        idx += 1;
      }
      outBlocks.push(`<blockquote class="redmine-bq">${qLines.join('<br />')}</blockquote>`);
      continue;
    }

    // Pipe tables
    if (trimmed.includes('|') && idx + 1 < stageLines.length && isMdTableSeparator(stageLines[idx + 1])) {
      const headerCells = splitMdTableCells(trimmed);
      const alignments = parseMdColumnAlignments(stageLines[idx + 1]);
      idx += 2;
      const headHtml = `<thead><tr>${headerCells
        .map((c, ci) => {
          const al = alignments[ci] ? ` class="redmine-align-${alignments[ci]}"` : '';
          return `<th${al}>${formatInline(c)}</th>`;
        })
        .join('')}</tr></thead>`;
      const bodyRows = [];
      while (idx < stageLines.length && stageLines[idx].trim() && stageLines[idx].includes('|')) {
        const rowCells = splitMdTableCells(stageLines[idx]);
        bodyRows.push(
          `<tr>${rowCells
            .map((c, ci) => {
              const al = alignments[ci] ? ` class="redmine-align-${alignments[ci]}"` : '';
              return `<td${al}>${formatInline(c)}</td>`;
            })
            .join('')}</tr>`
        );
        idx += 1;
      }
      const bodyHtml = bodyRows.length > 0 ? `<tbody>${bodyRows.join('')}</tbody>` : '';
      outBlocks.push(`<div class="redmine-table-wrap"><table class="redmine-table">${headHtml}${bodyHtml}</table></div>`);
      continue;
    }

    // Nested unordered, ordered, and task lists
    if (/^([ \t]*)(?:([-*+])|(\d+)\.)\s+(.+)$/.test(rawLine)) {
      const parts = [];
      const stack = []; // { tag: 'ul'|'ol', indent: number, liOpen: boolean }
      while (idx < stageLines.length) {
        const lm = /^([ \t]*)(?:([-*+])|(\d+)\.)\s+(.+)$/.exec(stageLines[idx]);
        if (!lm) break;
        const indent = Math.min(MAX_LIST_DEPTH - 1, Math.floor(lm[1].replace(/\t/g, '  ').length / 2));
        const tag = lm[3] ? 'ol' : 'ul';
        let itemText = lm[4];

        // Task list item `- [ ]` / `- [x]`
        let taskPrefix = '';
        const tm = /^\[([ xX])\]\s+([\s\S]*)$/.exec(itemText);
        if (tm && tag === 'ul') {
          const checked = tm[1].toLowerCase() === 'x';
          taskPrefix = `<input type="checkbox" disabled${checked ? ' checked' : ''} aria-label="${checked ? '已完成' : '未完成'}" /> `;
          itemText = tm[2];
        }

        while (stack.length > 0 && stack[stack.length - 1].indent > indent) {
          const popped = stack.pop();
          if (popped.liOpen) parts.push('</li>');
          parts.push(`</${popped.tag}>`);
        }
        if (stack.length > 0 && stack[stack.length - 1].indent === indent && stack[stack.length - 1].tag !== tag) {
          const popped = stack.pop();
          if (popped.liOpen) parts.push('</li>');
          parts.push(`</${popped.tag}>`);
        }
        if (stack.length === 0 || stack[stack.length - 1].indent < indent) {
          stack.push({ tag, indent, liOpen: false });
          parts.push(`<${tag} class="redmine-${tag}">`);
        } else if (stack[stack.length - 1].liOpen) {
          parts.push('</li>');
          stack[stack.length - 1].liOpen = false;
        }

        parts.push(`<li>${taskPrefix}${formatInline(itemText)}`);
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

    // Paragraph with soft line breaks
    const pLines = [formatInline(trimmed)];
    idx += 1;
    while (idx < stageLines.length && !isMarkdownBlockBoundary(stageLines, idx, blockTokens)) {
      pLines.push(formatInline(stageLines[idx].trim()));
      idx += 1;
    }
    outBlocks.push(`<p class="redmine-p">${pLines.join('<br />')}</p>`);
  }

  return {
    renderedHtml: htmlHolders.restore(outBlocks.join('\n')),
    krokiFallbackBlocks: [],
  };
}

/**
 * Read-path-only heuristic distinguishing Redmine Textile vs CommonMark Markdown when `textFormatting === 'auto'`.
 * NEVER used on write paths!
 */
export function detectRichTextFormat(rawText) {
  const s = String(rawText || '');
  if (!s.trim()) return 'textile';
  let textileScore = 0;
  let markdownScore = 0;

  if (/^h[1-6](?:\([^)\n]+\)|\{[^}\n]+\})?\.\s+/m.test(s)) textileScore += 3;
  if (/^bq\.\s+/m.test(s)) textileScore += 2;
  if (/\{\{(?:kroki|collapse|toc|include)\b/i.test(s)) textileScore += 3;
  if (/<pre(?:\s|>)/i.test(s)) textileScore += 2;
  if (/!(?:\{[^}\n]+\}\.?|[<>=])?[^!\n]+\.(?:png|jpe?g|gif|webp)!/i.test(s)) textileScore += 2;
  if (/"[^"\n]+":https?:\/\//.test(s)) textileScore += 2;

  if (/^#{1,6}\s+\S/m.test(s)) markdownScore += 3;
  if (/^ {0,3}(?:`{3,}|~{3,})/m.test(s)) markdownScore += 3;
  if (/!\[[^\]]*\]\([^)\n]+\)/.test(s)) markdownScore += 3;
  if (/\[[^\]]+\]\(https?:\/\/[^)\n]+\)/.test(s)) markdownScore += 2;
  if (/\*\*[^*\n]+\*\*/.test(s)) markdownScore += 1;
  if (/^[-*+]\s+\[[ xX]\]\s+/m.test(s)) markdownScore += 2;

  return markdownScore > textileScore ? 'markdown' : 'textile';
}

/**
 * Converts Markdown input into safe dual-format-compatible plain text for write paths when
 * `textFormatting` is still `'auto'` (preventing Textile vs CommonMark syntax corruption).
 */
export function markdownToDualFormatPlainText(rawMarkdown, { appendAiNote = false } = {}) {
  const clean = OpaqueRegions.sanitizeInput(rawMarkdown).replace(/\r\n?/g, '\n').trim();
  if (!clean) return '';
  const lines = clean.split('\n');
  const out = [];
  let inFence = false;
  for (const line of lines) {
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(`    ${line}`);
      continue;
    }
    let plain = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt, url) => (alt ? `${alt} (${url})` : url))
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/__([^_]+)__/g, '$1')
      .replace(/~~([^~]+)~~/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
    out.push(plain);
  }
  if (appendAiNote) {
    out.push('', '---', '由 AI 辅助整理');
  }
  return out.join('\n').trim();
}
