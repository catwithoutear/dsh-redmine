/**
 * Shared HTML escaping and cryptographic opaque-region helpers for Redmine rich-text codecs.
 * Kept as a leaf module so `textile-macro-codec.js` and `markdown-renderer.js` have zero circular imports.
 */
import crypto from 'node:crypto';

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
 * Escapes `<pre><code>` block content following Redmine Textile code-block rules.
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
    const token = `\u0000OPAQUE${this.nonce}X${idx}\u0000`;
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
