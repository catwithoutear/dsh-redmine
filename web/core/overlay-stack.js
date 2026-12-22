/**
 * Returns `true` when a keyboard event occurs during active CJK IME composition (`isComposing` or `keyCode === 229`).
 */
export function isImeComposing(event) {
  if (!event) return false;
  return Boolean(event.isComposing || event.keyCode === 229 || event.which === 229);
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * Single-layer stack controller for dropdown menus, modals, and detail drawers (`INV-6` & `G5`).
 */
export class OverlayStackController {
  constructor(doc = globalThis.document, win = globalThis.window) {
    this.doc = doc;
    this.win = win;
    this.stack = [];

    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onViewportChange = this._handleViewportChange.bind(this);

    if (this.doc && typeof this.doc.addEventListener === 'function') {
      this.doc.addEventListener('keydown', this._onKeyDown, true);
    }
    if (this.win && typeof this.win.addEventListener === 'function') {
      this.win.addEventListener('resize', this._onViewportChange, { passive: true });
      this.win.addEventListener('scroll', this._onViewportChange, true);
    }
  }

  push({ id, containerEl = null, getContainerEl = null, triggerEl = null, onClose, trapFocus = false, dismissOnViewportChange = false }) {
    this.remove(id, { restoreFocus: false });
    const activeTrigger =
      triggerEl || (typeof this.doc?.activeElement?.focus === 'function' ? this.doc.activeElement : null);
    const resolveContainer = typeof getContainerEl === 'function' ? getContainerEl : () => containerEl;
    this.stack.push({
      id,
      resolveContainer,
      triggerEl: activeTrigger,
      onClose,
      trapFocus,
      dismissOnViewportChange,
    });

    const liveContainer = resolveContainer();
    if (trapFocus && liveContainer) {
      const focusables = this._getFocusableElements(liveContainer);
      if (focusables.length > 0) {
        focusables[0].focus();
      }
    }
  }

  _restoreTriggerFocus(entry) {
    if (entry?.triggerEl && typeof entry.triggerEl.focus === 'function') {
      try {
        entry.triggerEl.focus();
      } catch {
        // ignore detached element
      }
    }
  }

  remove(id, { restoreFocus = true } = {}) {
    const idx = this.stack.findIndex((entry) => entry.id === id);
    if (idx === -1) return false;
    const [removed] = this.stack.splice(idx, 1);
    if (restoreFocus) {
      this._restoreTriggerFocus(removed);
    }
    return true;
  }

  /**
   * Pops the topmost overlay, runs `onClose()` teardown first, and then restores focus to `triggerEl`.
   */
  popTop() {
    if (this.stack.length === 0) return false;
    const top = this.stack[this.stack.length - 1];
    this.remove(top.id, { restoreFocus: false });
    if (typeof top.onClose === 'function') {
      top.onClose();
    }
    this._restoreTriggerFocus(top);
    return true;
  }

  topId() {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1].id : null;
  }

  _getFocusableElements(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return [];
    return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter(
      (el) => !el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true'
    );
  }

  _handleKeyDown(event) {
    if (isImeComposing(event)) return;

    if (event.key === 'Escape') {
      if (this.stack.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        this.popTop();
      }
      return;
    }

    if (event.key === 'Tab' && this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1];
      const liveContainer = top.resolveContainer ? top.resolveContainer() : null;
      if (!top.trapFocus || !liveContainer) return;
      const focusables = this._getFocusableElements(liveContainer);
      if (focusables.length === 0) return;

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = this.doc?.activeElement;

      if (event.shiftKey) {
        if (active === first || !liveContainer.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !liveContainer.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  _handleViewportChange(event) {
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      const item = this.stack[i];
      if (item.dismissOnViewportChange) {
        if (event && event.type === 'scroll' && event.target && event.target !== this.win && event.target !== this.doc) {
          const liveContainer = item.resolveContainer ? item.resolveContainer() : null;
          if (liveContainer && typeof liveContainer.contains === 'function' && liveContainer.contains(event.target)) {
            continue;
          }
          // Ignore scroll events from unrelated sibling scrollers (e.g., main kanban stage clamping scrollTop after filtering)
          // that do not contain the dropdown's anchor trigger element.
          if (item.triggerEl && typeof event.target.contains === 'function' && !event.target.contains(item.triggerEl)) {
            continue;
          }
        }
        this.stack.splice(i, 1);
        if (typeof item.onClose === 'function') {
          item.onClose();
        }
        this._restoreTriggerFocus(item);
      }
    }
  }

  dispose() {
    if (this.doc && typeof this.doc.removeEventListener === 'function') {
      this.doc.removeEventListener('keydown', this._onKeyDown, true);
    }
    if (this.win && typeof this.win.removeEventListener === 'function') {
      this.win.removeEventListener('resize', this._onViewportChange);
      this.win.removeEventListener('scroll', this._onViewportChange, true);
    }
    this.stack.length = 0;
  }

  destroy() {
    this.dispose();
  }
}
