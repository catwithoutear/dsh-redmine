import crypto from 'node:crypto';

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

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function unescapeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&#123;/g, '{')
    .replace(/&#125;/g, '}')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Escapes `<pre><code>` block content following Scutech dbackup2 `obsidian-to-redmine-textile.lua` rules.
 */
export function escapeRedmineCodeBlock(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{/g, '&#123;')
    .replace(/\}/g, '&#125;');
}

/**
 * 128-bit cryptographic nonce opaque region store.
 * Strips null bytes up front and restores tokens in reverse order using function replacers
 * `() => original` so `$&`, `$$`, `$'`, and `` $` `` inside C++/Shell/Regex code are never corrupted.
 */
export class OpaqueRegions {
  constructor() {
    this.nonce = crypto.randomBytes(16).toString('hex');
    /** @type {Array<{ token: string, text: string }>} */
    this.entries = [];
  }

  static sanitizeInput(raw) {
    return String(raw ?? '').replace(/\u0000/g, '');
  }

  hide(text) {
    const idx = this.entries.length;
    const token = `\u0000OPAQUE_${this.nonce}_${idx}\u0000`;
    this.entries.push({ token, text: String(text) });
    return token;
  }

  restore(transformed) {
    let out = String(transformed);
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      const { token, text } = this.entries[i];
      const pos = out.indexOf(token);
      if (pos !== -1) {
        out = out.replace(token, () => text);
      }
    }
    return out;
  }
}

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
   * Converts Markdown (or mixed Markdown + Scutech Textile macros) into clean Scutech Redmine Textile.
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
   * Renders Scutech Redmine Textile into sanitized, XSS-safe HTML:
   * - Freeze `<pre><code>` and `<pre>` FIRST so literal `{{kroki(...)}}` code examples never trigger outbound Kroki requests!
   * - Render active `{{kroki(type/svg)}}` blocks exclusively via `<img src="data:image/svg+xml;base64,...">`.
   */
  async renderTextileToSafeHtml(rawTextile) {
    const clean = OpaqueRegions.sanitizeInput(rawTextile).replace(/\r\n/g, '\n');
    const htmlHolders = new OpaqueRegions();
    /** @type {import('../types.js').KrokiFallbackBlockDto[]} */
    const krokiFallbackBlocks = [];
    let krokiIndex = 0;

    // 1. Freeze `<pre><code>...</code></pre>` and `<pre>...</pre>` FIRST (prevents executing macros inside code examples!)
    let stage = clean.replace(
      /<pre>\s*<code(?:\s+class="([^"]*)")?>([\s\S]*?)<\/code>\s*<\/pre>/gi,
      (_m, lang, inner) => {
        const normalizedInner = unescapeHtmlEntities(inner);
        const clsAttr = lang ? ` class="lang-${escapeHtml(lang)}"` : '';
        return htmlHolders.hide(`<pre class="redmine-code-block"><code${clsAttr}>${escapeHtml(normalizedInner.trim())}</code></pre>`);
      }
    );
    stage = stage.replace(/<pre>([\s\S]*?)<\/pre>/gi, (_m, inner) =>
      htmlHolders.hide(`<pre class="redmine-code-block"><code>${escapeHtml(unescapeHtmlEntities(inner).trim())}</code></pre>`)
    );

    // 2. Extract multi-line `{{kroki(type)` or `{{kroki(type/svg)` macros outside `<pre>` blocks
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
          return {
            placeholder: blk.placeholder,
            html: htmlHolders.hide(
              `<figure class="redmine-kroki-figure"><img class="redmine-kroki-img" src="${dataUri}" alt="${escapeHtml(blk.diagramType)} 图表" loading="lazy" /></figure>`
            ),
          };
        }
        krokiFallbackBlocks.push({
          index: blk.idx,
          diagramType: blk.diagramType,
          source: blk.source,
        });
        return {
          placeholder: blk.placeholder,
          html: htmlHolders.hide(
            `<div class="redmine-kroki-fallback" data-diagram-type="${escapeHtml(blk.diagramType)}"><div class="redmine-kroki-fallback-bar">流程图源码（${escapeHtml(blk.diagramType)}）</div><pre><code>${escapeHtml(blk.source)}</code></pre></div>`
          ),
        };
      })
    );

    for (const item of resolvedKroki) {
      stage = stage.replace(item.placeholder, () => item.html);
    }

    // 3. Escape ALL remaining raw HTML characters (`<`, `>`, `&`, `"`, `'`) to guarantee zero XSS
    stage = escapeHtml(stage);

    // 4. Inline formatting on escaped text
    stage = stage.replace(/(?<![\w\\])@([^@\n]+)@(?!\w)/g, (_m, term) =>
      htmlHolders.hide(`<code class="redmine-term">${term}</code>`)
    );

    stage = stage.replace(/%\{color:([#A-Za-z0-9]+)\}([^%\n]+)%/g, (_m, rawColor, label) => {
      const lower = rawColor.toLowerCase();
      const isSafeNamed = SAFE_COLOR_NAMES.has(lower);
      const isSafeHex = /^#[0-9a-f]{3,6}$/i.test(rawColor);
      if (!isSafeNamed && !isSafeHex) {
        return label;
      }
      return htmlHolders.hide(
        `<span class="redmine-semantic-tag" data-color="${escapeHtml(lower)}">${label}</span>`
      );
    });

    // Unescape entities before `encodeURIComponent` so `[[Foo&Bar]]` encodes `&` once (`Foo%26Bar`), not `%26amp%3B`
    stage = stage.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, escapedTarget, escapedLabel) => {
      const rawTarget = unescapeHtmlEntities(escapedTarget);
      const display = escapedLabel || escapedTarget;
      const encodedHref = escapeHtml(encodeURIComponent(rawTarget));
      return htmlHolders.hide(
        `<a href="#wiki:${encodedHref}" class="redmine-wiki-link" data-wiki-page="${escapedTarget}">${display}</a>`
      );
    });

    // Stop external link URL match before any HTML entity (`&quot;`, `&#39;`, `&lt;`, `&gt;`) or whitespace
    stage = stage.replace(/&quot;([^&]+)&quot;:(https?:\/\/[^\s<&"']+)/g, (_m, label, url) =>
      htmlHolders.hide(
        `<a href="${escapeHtml(url)}" class="redmine-ext-link" target="_blank" rel="noopener noreferrer">${label}</a>`
      )
    );

    stage = stage.replace(/(?<![!&\w])#(\d{2,7})\b/g, (_m, idStr) =>
      htmlHolders.hide(
        `<a href="#issue:${idStr}" class="redmine-issue-ref" data-issue-id="${idStr}">#${idStr}</a>`
      )
    );

    stage = stage.replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, '<strong>$1</strong>');

    // 5. Block-level Textile constructs
    const lines = stage.split('\n');
    const outBlocks = [];
    let idx = 0;

    while (idx < lines.length) {
      const line = lines[idx];
      const trimmed = line.trim();
      if (!trimmed) {
        idx += 1;
        continue;
      }

      if (/^\u0000OPAQUE_[0-9a-f]{32}_\d+\u0000$/.test(trimmed)) {
        outBlocks.push(trimmed);
        idx += 1;
        continue;
      }

      const hMatch = /^h([1-4])\.\s+(.+)$/.exec(trimmed);
      if (hMatch) {
        const lvl = hMatch[1];
        outBlocks.push(`<h${lvl} class="redmine-h${lvl}">${hMatch[2]}</h${lvl}>`);
        idx += 1;
        continue;
      }

      if (/^-{3,4}$/.test(trimmed)) {
        outBlocks.push('<hr class="redmine-hr" />');
        idx += 1;
        continue;
      }

      const bqMatch = /^bq\.\s+(.+)$/.exec(trimmed);
      if (bqMatch) {
        outBlocks.push(`<blockquote class="redmine-bq">${bqMatch[1]}</blockquote>`);
        idx += 1;
        continue;
      }

      if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
        const tableRows = [];
        while (idx < lines.length && lines[idx].trim().startsWith('|') && lines[idx].trim().endsWith('|')) {
          const rowRaw = lines[idx].trim().slice(1, -1).split('|');
          const isHeaderRow = rowRaw.every((c) => c.trim().startsWith('_.'));
          if (isHeaderRow) {
            const ths = rowRaw.map((c) => `<th>${c.trim().replace(/^_\.\s*/, '')}</th>`).join('');
            tableRows.push(`<thead><tr>${ths}</tr></thead>`);
          } else {
            const tds = rowRaw.map((c) => `<td>${c.trim()}</td>`).join('');
            tableRows.push(`<tr>${tds}</tr>`);
          }
          idx += 1;
        }
        outBlocks.push(`<div class="redmine-table-wrap"><table class="redmine-table">${tableRows.join('')}</table></div>`);
        continue;
      }

      if (/^\*+\s+/.test(trimmed)) {
        const items = [];
        while (idx < lines.length && /^\*+\s+/.test(lines[idx].trim())) {
          items.push(`<li>${lines[idx].trim().replace(/^\*+\s+/, '')}</li>`);
          idx += 1;
        }
        outBlocks.push(`<ul class="redmine-ul">${items.join('')}</ul>`);
        continue;
      }

      if (/^#+\s+/.test(trimmed)) {
        const items = [];
        while (idx < lines.length && /^#+\s+/.test(lines[idx].trim())) {
          items.push(`<li>${lines[idx].trim().replace(/^#+\s+/, '')}</li>`);
          idx += 1;
        }
        outBlocks.push(`<ol class="redmine-ol">${items.join('')}</ol>`);
        continue;
      }

      outBlocks.push(`<p class="redmine-p">${trimmed}</p>`);
      idx += 1;
    }

    const renderedHtml = htmlHolders.restore(outBlocks.join('\n'));
    return {
      renderedHtml,
      krokiFallbackBlocks,
    };
  }

  async previewMarkdown(markdown, { appendAiNote = false } = {}) {
    const textile = this.markdownToTextile(markdown, { appendAiNote });
    const { renderedHtml, krokiFallbackBlocks } = await this.renderTextileToSafeHtml(textile);
    return {
      textile,
      renderedHtml,
      krokiFallbackBlocks,
    };
  }
}
