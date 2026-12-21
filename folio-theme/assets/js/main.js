(() => {
  'use strict';

  function normalizePathname(rawHref) {
    try {
      const u = new URL(rawHref || '', window.location.origin);
      if (u.origin !== window.location.origin) return '';
      return (u.pathname || '/').replace(/\/+$/, '') || '/';
    } catch {
      return '';
    }
  }

  function applyThemeMode(mode) {
    try { localStorage.setItem('edge_theme_mode', mode); } catch {}
    const prefersDark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = mode === 'dark' || (mode === 'system' && prefersDark);
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.setAttribute('data-theme-mode', mode);
  }

  class FolioHeader extends HTMLElement {
    connectedCallback() {
      if (this._bound) return;
      this._bound = true;
      const openBtn = this.querySelector('.folio-menu-trigger');
      const closeBtn = this.querySelector('.folio-drawer-close');
      const backdrop = this.querySelector('.folio-drawer-backdrop');
      const darkBtn = this.querySelector('.folio-dark-toggle');
      this._backdrop = backdrop;

      const openDrawer = () => {
        if (!backdrop) return;
        if (backdrop.parentElement !== document.body) document.body.appendChild(backdrop);
        backdrop.classList.add('open');
      };
      const closeDrawer = () => backdrop?.classList.remove('open');

      openBtn?.addEventListener('click', openDrawer);
      closeBtn?.addEventListener('click', closeDrawer);
      backdrop?.addEventListener('click', (e) => {
        if (e.target === backdrop || e.target?.closest?.('a[href]')) closeDrawer();
      });
      this._onEsc = (e) => { if (e.key === 'Escape') closeDrawer(); };
      document.addEventListener('keydown', this._onEsc);

      darkBtn?.addEventListener('click', () => {
        if (typeof window.toggleThemeMode === 'function') {
          window.toggleThemeMode();
          return;
        }
        applyThemeMode(document.documentElement.classList.contains('dark') ? 'light' : 'dark');
      });
    }

    disconnectedCallback() {
      this._bound = false;
      if (this._onEsc) document.removeEventListener('keydown', this._onEsc);
      if (this._backdrop && this._backdrop.parentElement === document.body) this._backdrop.remove();
    }
  }

  class FolioFooter extends HTMLElement {
    connectedCallback() {
      const buttons = Array.from(this.querySelectorAll('.folio-theme-pill button[data-mode]'));
      if (buttons.length === 0) return;
      const sync = () => {
        let mode = 'system';
        try { mode = localStorage.getItem('edge_theme_mode') || 'system'; } catch {}
        buttons.forEach((b) => b.setAttribute('aria-pressed', b.getAttribute('data-mode') === mode ? 'true' : 'false'));
      };
      sync();
      if (this._boundPill) return;
      this._boundPill = true;
      buttons.forEach((b) => {
        b.addEventListener('click', () => {
          applyThemeMode(b.getAttribute('data-mode') || 'system');
          sync();
        });
      });
    }
  }

  class FolioToc extends HTMLElement {
    connectedCallback() {
      const nav = this.querySelector('.folio-toc-nav');
      const headings = Array.from(document.querySelectorAll('.folio-prose h2, .folio-prose h3'));
      if (!nav || headings.length === 0) return;
      nav.replaceChildren();
      headings.forEach((h, idx) => {
        if (!h.id) h.id = `sec-${idx + 1}`;
        const a = document.createElement('a');
        a.href = `#${h.id}`;
        a.textContent = h.textContent || '';
        a.className = h.tagName === 'H3' ? 'folio-toc-sub' : 'folio-toc-item';
        a.style.cssText = 'display:block;padding:0.25rem 0;color:var(--folio-muted);text-decoration:none;font-size:0.8125rem;' + (h.tagName === 'H3' ? 'padding-left:0.75rem;' : '');
        nav.appendChild(a);
      });
    }
  }

  for (const [tag, cls] of [
    ['folio-header', FolioHeader],
    ['folio-footer', FolioFooter],
    ['folio-toc', FolioToc],
    ['folio-hero', class extends HTMLElement {}],
    ['folio-archive', class extends HTMLElement {}],
    ['folio-article', class extends HTMLElement {}],
    ['folio-showcase', class extends HTMLElement {}],
    ['folio-sheet', class extends HTMLElement {}]
  ]) {
    if (!customElements.get(tag)) customElements.define(tag, cls);
  }

  const syncPageState = () => {
    const cur = normalizePathname(window.location.pathname);
    document.querySelectorAll('folio-header a[href]').forEach((a) => {
      const p = normalizePathname(a.getAttribute('href') || '');
      if (p && p === cur) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', syncPageState);
    document.addEventListener('htmx:afterSettle', syncPageState);
  }
})();
