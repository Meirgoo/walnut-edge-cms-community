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
      if (!nav) return;
      if (headings.length === 0) {
        nav.hidden = true;
        return;
      }
      nav.hidden = false;
      nav.replaceChildren();
      const linkMap = new Map();
      headings.forEach((h, idx) => {
        if (!h.id) h.id = `sec-${idx + 1}`;
        const a = document.createElement('a');
        a.href = `#${h.id}`;
        a.textContent = h.textContent || '';
        a.className = h.tagName === 'H3' ? 'folio-toc-sub' : 'folio-toc-item';
        a.style.cssText = 'display:block;padding:0.25rem 0;color:var(--folio-muted);text-decoration:none;font-size:0.8125rem;' + (h.tagName === 'H3' ? 'padding-left:0.75rem;' : '');
        nav.appendChild(a);
        linkMap.set(h, a);
      });
      if (this._observer) this._observer.disconnect();
      if (typeof window !== 'undefined' && 'IntersectionObserver' in window) {
        const setCurrent = (activeLink) => {
          linkMap.forEach((l) => l.removeAttribute('aria-current'));
          if (activeLink) activeLink.setAttribute('aria-current', 'true');
        };
        const first = linkMap.values().next().value;
        if (first) setCurrent(first);
        this._observer = new window.IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              setCurrent(linkMap.get(entry.target));
              break;
            }
          }
        }, { rootMargin: '-80px 0px -70% 0px' });
        headings.forEach((h) => this._observer.observe(h));
      }
    }

    disconnectedCallback() {
      if (this._observer) {
        this._observer.disconnect();
        this._observer = null;
      }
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

  const syncHeaderHeight = () => {
    const hdr = document.querySelector('.folio-slot-header');
    if (!hdr || typeof hdr.offsetHeight !== 'number' || hdr.offsetHeight <= 0) return;
    document.documentElement?.style?.setProperty('--folio-header-height', `${hdr.offsetHeight}px`);
  };

  const folioMdCache = new Map();
  const mountFolioCopyMd = () => {
    const altLink = document.querySelector('link[rel="alternate"][type="text/markdown"][href]');
    const mdHref = altLink ? altLink.getAttribute('href') : '';
    const aside = document.querySelector('folio-article .folio-article-aside');
    if (!mdHref || !aside || aside.querySelector('.folio-copy-md-btn')) return;
    const isZh = (document.documentElement.lang || '').toLowerCase().startsWith('zh');
    const idle = isZh ? '复制 Markdown' : 'Copy Markdown';
    const done = isZh ? '已复制 MD' : 'Copied MD';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'folio-copy-md-btn';
    btn.textContent = idle;
    btn.addEventListener('click', async () => {
      const fetchMd = async () => {
        if (folioMdCache.has(mdHref)) return folioMdCache.get(mdHref);
        const r = await fetch(mdHref, { headers: { Accept: 'text/markdown' } });
        if (!r.ok) throw new Error('HTTP_' + r.status);
        const txt = await r.text();
        folioMdCache.set(mdHref, txt);
        return txt;
      };
      try {
        if (typeof window.ClipboardItem === 'function' && navigator.clipboard && typeof navigator.clipboard.write === 'function') {
          await navigator.clipboard.write([new window.ClipboardItem({ 'text/plain': fetchMd().then((t) => new Blob([t], { type: 'text/plain' })) })]);
        } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(await fetchMd());
        } else {
          return;
        }
        btn.textContent = done;
        setTimeout(() => { btn.textContent = idle; }, 1800);
      } catch {}
    });
    aside.appendChild(btn);
  };

  const syncPageState = () => {
    syncHeaderHeight();
    mountFolioCopyMd();
    const hdr = document.querySelector('.folio-slot-header');
    if (hdr && typeof window !== 'undefined' && typeof window.ResizeObserver === 'function' && !hdr.__folioHeightObserved) {
      hdr.__folioHeightObserved = true;
      new window.ResizeObserver(syncHeaderHeight).observe(hdr);
    }
    const cur = normalizePathname(window.location.pathname);
    document.querySelectorAll('folio-header a[href]').forEach((a) => {
      const p = normalizePathname(a.getAttribute('href') || '');
      if (p && p === cur) a.setAttribute('aria-current', 'page');
      else if (p && p !== '/' && cur.startsWith(`${p}/`)) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', syncPageState);
    document.addEventListener('htmx:afterSettle', syncPageState);
  }
})();
