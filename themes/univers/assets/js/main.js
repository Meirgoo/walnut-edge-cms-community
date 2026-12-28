// Wrap in an IIFE so hx-boost page transitions re-evaluating this script do not redeclare top-level classes.
(function() {
  'use strict';

  function isZhLocale() {
    return (document.documentElement.lang || '').toLowerCase().startsWith('zh');
  }

  let searchIndexPromise = null;
  let searchItemsCache = null;

  function loadSearchIndex() {
    if (Array.isArray(searchItemsCache)) return Promise.resolve(searchItemsCache);
    if (searchIndexPromise) return searchIndexPromise;
    searchIndexPromise = fetch('/search-index.json', { credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new Error('HTTP_' + res.status);
        return res.json();
      })
      .then((payload) => {
        const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.items) ? payload.items : []);
        searchItemsCache = list;
        return list;
      })
      .catch(() => {
        searchIndexPromise = null;
        return [];
      });
    return searchIndexPromise;
  }

  function buildSearchModal(navEl) {
    const existing = document.getElementById('univers-search-backdrop');
    if (existing) existing.remove();
    const zh = isZhLocale();
    const phText = navEl.getAttribute('data-search-placeholder') || (zh ? '搜索文章、页面或关键词...' : 'Search articles, pages, or keywords...');
    const emptyText = navEl.getAttribute('data-search-empty') || (zh ? '未找到相关内容' : 'No matching content found');
    const escText = 'ESC';

    const backdrop = document.createElement('div');
    backdrop.id = 'univers-search-backdrop';
    backdrop.className = 'univers-search-backdrop hidden';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');

    const dialog = document.createElement('div');
    dialog.className = 'univers-search-dialog';
    const head = document.createElement('div');
    head.className = 'univers-search-head';

    const icon = document.createElement('span');
    icon.className = 'univers-text-muted text-sm font-mono';
    icon.textContent = '/';
    const input = document.createElement('input');
    input.type = 'search';
    input.className = 'univers-search-input';
    input.placeholder = phText;
    input.setAttribute('aria-label', phText);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'px-1.5 py-0.5 rounded border univers-border-base text-[10px] font-mono univers-text-muted cursor-pointer';
    closeBtn.textContent = escText;
    head.append(icon, input, closeBtn);

    const resultsEl = document.createElement('div');
    resultsEl.className = 'univers-search-results';
    dialog.append(head, resultsEl);
    backdrop.appendChild(dialog);

    let activeIndex = -1;
    let currentLinks = [];

    const setActive = (nextIdx) => {
      if (currentLinks.length === 0) { activeIndex = -1; return; }
      activeIndex = ((nextIdx % currentLinks.length) + currentLinks.length) % currentLinks.length;
      currentLinks.forEach((a, i) => a.classList.toggle('is-active', i === activeIndex));
      currentLinks[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
    };

    const renderMatches = (items, rawQuery) => {
      const q = String(rawQuery || '').trim().toLowerCase();
      const docLang = (document.documentElement.lang || '').toLowerCase().split('-')[0];
      const scored = [];
      for (const item of items) {
        if (!item || !item.url) continue;
        const title = String(item.title || '');
        const summary = String(item.summary || '');
        const cat = String(item.category || '');
        const tags = Array.isArray(item.tags) ? item.tags.join(' ') : String(item.tags || '');
        if (q) {
          const hay = (title + '\n' + summary + '\n' + cat + '\n' + tags + '\n' + item.url).toLowerCase();
          if (!hay.includes(q)) continue;
        }
        const itemLang = String(item.locale || '').toLowerCase().split('-')[0];
        const langScore = (docLang && itemLang === docLang) ? 4 : 0;
        const titleScore = (q && title.toLowerCase().includes(q)) ? 2 : 0;
        scored.push({ item, score: langScore + titleScore });
      }
      scored.sort((a, b) => b.score - a.score);
      const top = scored.slice(0, 12).map((entry) => entry.item);

      resultsEl.replaceChildren();
      currentLinks = [];
      activeIndex = -1;
      if (top.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'univers-search-empty';
        empty.textContent = emptyText;
        resultsEl.appendChild(empty);
        return;
      }
      top.forEach((item, idx) => {
        const a = document.createElement('a');
        a.href = item.url;
        a.className = 'univers-search-item';
        const titleEl = document.createElement('div');
        titleEl.className = 'univers-search-item-title';
        titleEl.textContent = item.title || item.url;
        const metaEl = document.createElement('div');
        metaEl.className = 'univers-search-item-meta';
        const badge = document.createElement('span');
        badge.className = 'univers-search-badge';
        badge.textContent = item.type === 'page' ? (zh ? '页面' : 'Page') : (zh ? '文章' : 'Article');
        metaEl.appendChild(badge);
        if (item.category) {
          const catSpan = document.createElement('span');
          catSpan.textContent = item.category;
          metaEl.appendChild(catSpan);
        }
        if (item.summary) {
          const sumSpan = document.createElement('span');
          sumSpan.className = 'truncate';
          sumSpan.textContent = item.summary;
          metaEl.appendChild(sumSpan);
        }
        a.append(titleEl, metaEl);
        a.addEventListener('click', () => backdrop.classList.add('hidden'));
        resultsEl.appendChild(a);
        currentLinks.push(a);
        if (idx === 0) setActive(0);
      });
    };

    const refresh = () => {
      loadSearchIndex().then((items) => renderMatches(items, input.value));
    };

    input.addEventListener('input', refresh);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive(activeIndex + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive(activeIndex - 1);
      } else if (e.key === 'Enter' && activeIndex >= 0 && currentLinks[activeIndex]) {
        e.preventDefault();
        currentLinks[activeIndex].click();
      }
    });
    closeBtn.addEventListener('click', () => backdrop.classList.add('hidden'));
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });

    return {
      backdrop,
      open() {
        if (document.body && backdrop.parentElement !== document.body) {
          document.body.appendChild(backdrop);
        }
        backdrop.classList.remove('hidden');
        input.value = '';
        refresh();
        setTimeout(() => input.focus(), 10);
      },
      close() {
        backdrop.classList.add('hidden');
      },
      isOpen() {
        return !backdrop.classList.contains('hidden');
      }
    };
  }

  function buildOrderedGroupBuckets(links) {
    const tokens = [];
    const groups = new Map();
    links.forEach((a) => {
      const grp = (a.getAttribute('data-group') || '').trim();
      if (!grp) {
        tokens.push({ type: 'link', el: a });
        return;
      }
      if (!groups.has(grp)) {
        const list = [];
        groups.set(grp, list);
        tokens.push({ type: 'group', name: grp, items: list });
      }
      groups.get(grp).push(a);
    });
    return tokens;
  }

  function hydrateNavbarGroups(navRoot) {
    const closeDropdowns = (exceptEl) => {
      navRoot.querySelectorAll('.univers-nav-dropdown[data-open="true"]').forEach((dd) => {
        if (dd === exceptEl) return;
        dd.removeAttribute('data-open');
        dd.querySelector('.univers-nav-dropdown-btn')?.setAttribute('aria-expanded', 'false');
      });
    };

    const desktopNav = navRoot.querySelector('.univers-desktop-nav');
    if (desktopNav && desktopNav.dataset.grouped !== '1') {
      const desktopLinks = Array.from(desktopNav.querySelectorAll(':scope > a'));
      if (desktopLinks.some((a) => (a.getAttribute('data-group') || '').trim())) {
        desktopNav.dataset.grouped = '1';
        const tokens = buildOrderedGroupBuckets(desktopLinks);
        desktopNav.replaceChildren();
        tokens.forEach((tk) => {
          if (tk.type === 'link') {
            desktopNav.appendChild(tk.el);
            return;
          }
          const wrap = document.createElement('div');
          wrap.className = 'univers-nav-dropdown';
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'univers-nav-dropdown-btn';
          btn.setAttribute('aria-expanded', 'false');
          const lbl = document.createElement('span');
          lbl.textContent = tk.name;
          const caret = document.createElement('span');
          caret.className = 'univers-nav-caret';
          caret.textContent = '▾';
          caret.setAttribute('aria-hidden', 'true');
          btn.append(lbl, caret);

          const menu = document.createElement('div');
          menu.className = 'univers-nav-dropdown-menu';
          menu.setAttribute('role', 'menu');
          tk.items.forEach((itemLink) => {
            itemLink.className = 'univers-nav-dropdown-item';
            itemLink.setAttribute('role', 'menuitem');
            itemLink.addEventListener('click', () => closeDropdowns());
            menu.appendChild(itemLink);
          });

          btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const nextOpen = wrap.getAttribute('data-open') !== 'true';
            closeDropdowns(wrap);
            if (nextOpen) wrap.setAttribute('data-open', 'true');
            else wrap.removeAttribute('data-open');
            btn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
          });
          wrap.append(btn, menu);
          desktopNav.appendChild(wrap);
        });
      }
    }

    const drawerNav = navRoot.querySelector('.univers-drawer-content nav');
    if (drawerNav && drawerNav.dataset.grouped !== '1') {
      const drawerLinks = Array.from(drawerNav.querySelectorAll(':scope > a'));
      if (drawerLinks.some((a) => (a.getAttribute('data-group') || '').trim())) {
        drawerNav.dataset.grouped = '1';
        const tokens = buildOrderedGroupBuckets(drawerLinks);
        drawerNav.replaceChildren();
        tokens.forEach((tk) => {
          if (tk.type === 'link') {
            drawerNav.appendChild(tk.el);
            return;
          }
          const grpEl = document.createElement('div');
          grpEl.className = 'univers-drawer-group';
          const titleEl = document.createElement('div');
          titleEl.className = 'univers-drawer-group-title';
          titleEl.textContent = tk.name;
          const listEl = document.createElement('div');
          listEl.className = 'univers-drawer-group-links';
          tk.items.forEach((itemLink) => listEl.appendChild(itemLink));
          grpEl.append(titleEl, listEl);
          drawerNav.appendChild(grpEl);
        });
      }
    }

    return closeDropdowns;
  }

  class UniversNavbar extends HTMLElement {
    connectedCallback() {
      if (this._bound) return;
      this._bound = true;

      const toggleBtn = this.querySelector('.univers-drawer-toggle');
      const closeBtn = this.querySelector('.univers-drawer-close');
      const backdrop = this.querySelector('.univers-drawer-backdrop');
      const content = this.querySelector('.univers-drawer-content');
      const darkToggles = this.querySelectorAll('.univers-dark-toggle');
      const searchTriggers = this.querySelectorAll('.univers-search-trigger');
      const searchEnabled = this.getAttribute('data-search') === '1' || this.getAttribute('data-search-enabled') === 'true';
      this._drawerBackdrop = backdrop;
      const closeDropdowns = hydrateNavbarGroups(this);
      syncNavbarActiveLinks();

      const openDrawer = () => {
        if (!backdrop) return;
        // Portal drawer backdrop to <body> so ancestor header filters cannot clip fixed positioning.
        if (document.body && backdrop.parentElement !== document.body) {
          document.body.appendChild(backdrop);
        }
        backdrop.classList.remove('hidden');
        backdrop.classList.add('active');
        content?.classList.add('active');
      };

      const closeDrawer = () => {
        if (!backdrop) return;
        backdrop.classList.remove('active');
        content?.classList.remove('active');
      };

      if (searchEnabled) {
        this._searchModal = buildSearchModal(this);
        const zh = isZhLocale();
        const searchLabel = this.getAttribute('data-search-label') || (zh ? '搜索' : 'Search');
        searchTriggers.forEach((btn) => {
          if (!btn.children.length && !btn.textContent?.trim()) {
            const svgNs = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(svgNs, 'svg');
            svg.setAttribute('class', 'w-3.5 h-3.5 shrink-0');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.setAttribute('fill', 'none');
            svg.setAttribute('stroke', 'currentColor');
            svg.setAttribute('stroke-width', '2');
            svg.setAttribute('aria-hidden', 'true');
            const c = document.createElementNS(svgNs, 'circle');
            c.setAttribute('cx', '11'); c.setAttribute('cy', '11'); c.setAttribute('r', '8');
            const p = document.createElementNS(svgNs, 'path');
            p.setAttribute('d', 'm21 21-4.3-4.3');
            svg.append(c, p);
            const lbl = document.createElement('span');
            lbl.className = btn.classList.contains('univers-drawer-search') ? 'font-medium' : 'hidden lg:inline font-medium';
            lbl.textContent = searchLabel;
            btn.setAttribute('aria-label', searchLabel);
            btn.append(svg, lbl);
            if (!btn.classList.contains('univers-drawer-search')) {
              const kbd = document.createElement('kbd');
              kbd.className = 'univers-search-kbd';
              kbd.textContent = '\u2318K';
              btn.appendChild(kbd);
            }
          }
          btn.addEventListener('click', (e) => {
            e.preventDefault();
            closeDrawer();
            this._searchModal?.open();
          });
        });
      }

      this._onKeyDown = (e) => {
        if (e.key === 'Escape') {
          closeDrawer();
          closeDropdowns();
          this._searchModal?.close();
          return;
        }
        if (searchEnabled && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
          if (!document.body?.contains(this)) return;
          e.preventDefault();
          closeDrawer();
          closeDropdowns();
          if (this._searchModal?.isOpen()) this._searchModal.close();
          else this._searchModal?.open();
        }
      };
      this._onDocClick = (e) => {
        if (!e.target || !e.target.closest || !e.target.closest('.univers-nav-dropdown')) {
          closeDropdowns();
        }
      };
      document.addEventListener('keydown', this._onKeyDown);
      document.addEventListener('click', this._onDocClick);

      toggleBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        openDrawer();
      });

      closeBtn?.addEventListener('click', (e) => {
        e.preventDefault();
        closeDrawer();
      });

      backdrop?.addEventListener('click', (e) => {
        if (e.target === backdrop || (e.target && e.target.closest && e.target.closest('a[href]'))) {
          closeDrawer();
        }
      });

      darkToggles.forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          // Prefer engine runtime contract so single-scheme themes stay locked.
          if (typeof window.toggleThemeMode === 'function') {
            window.toggleThemeMode();
            return;
          }
          const html = document.documentElement;
          const nextMode = html.classList.contains('dark') ? 'light' : 'dark';
          html.classList.toggle('dark', nextMode === 'dark');
          localStorage.setItem('edge_theme_mode', nextMode);
          html.setAttribute('data-theme-mode', nextMode);
          window.dispatchEvent(new CustomEvent('edge:theme-change', { detail: { mode: nextMode, dark: nextMode === 'dark' } }));
        });
      });
    }

    disconnectedCallback() {
      this._bound = false;
      if (this._onKeyDown) {
        document.removeEventListener('keydown', this._onKeyDown);
        this._onKeyDown = null;
      }
      if (this._onDocClick) {
        document.removeEventListener('click', this._onDocClick);
        this._onDocClick = null;
      }
      if (this._drawerBackdrop && this._drawerBackdrop.parentElement === document.body) {
        this._drawerBackdrop.remove();
      }
      if (this._searchModal?.backdrop && this._searchModal.backdrop.parentElement === document.body) {
        this._searchModal.backdrop.remove();
      }
      this._searchModal = null;
    }
  }
  if (!customElements.get('univers-navbar')) {
    customElements.define('univers-navbar', UniversNavbar);
  }

  function normalizePathname(rawHref) {
    try {
      const u = new URL(rawHref || '', window.location.origin);
      if (u.origin !== window.location.origin) return '';
      return (u.pathname || '/').replace(/\/+$/, '') || '/';
    } catch {
      return '';
    }
  }

  function hydrateCardFeatures(root) {
    const lists = root.querySelectorAll('.univers-card-features[data-features]');
    lists.forEach((ul) => {
      if (ul.dataset.hydrated === '1') return;
      ul.dataset.hydrated = '1';
      const raw = ul.getAttribute('data-features') || '';
      const lines = raw.split(/\r?\n/).map(s => s.replace(/^\s*(?:[-*•✓✔]|\[[xX\s]?\])\s*/, '').trim()).filter(Boolean);
      if (lines.length === 0) {
        ul.remove();
        return;
      }
      ul.replaceChildren();
      lines.forEach((line) => {
        const li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
      });
    });
  }

  class UniversCardsSlider extends HTMLElement {
    connectedCallback() {
      hydrateCardFeatures(this);
      const track = this.querySelector('.univers-carousel-track');
      const prevBtn = this.querySelector('.univers-carousel-prev');
      const nextBtn = this.querySelector('.univers-carousel-next');
      const controls = this.querySelector('.univers-carousel-controls') || prevBtn?.closest('.univers-carousel-controls') || prevBtn?.parentElement;
      const slides = Array.from(this.querySelectorAll('.univers-carousel-slide'));
      if (!track || slides.length === 0) return;

      let currentPage = 0;

      const setupSlider = () => {
        const isDesktop = window.innerWidth >= 768;
        const itemsPerView = isDesktop ? 3 : 1;
        const totalPages = Math.ceil(slides.length / itemsPerView);

        // Hide carousel controls when all slides fit on a single page to prevent empty pagination slots.
        if (totalPages <= 1) {
          if (controls) controls.style.display = 'none';
          slides.forEach(slide => {
            slide.style.display = '';
          });
          track.style.transform = 'none';
          return;
        }

        if (controls) controls.style.display = 'flex';
        if (currentPage >= totalPages) currentPage = 0;

        this._slides = slides;
        this._renderSliderPage = () => {
          const perView = window.innerWidth >= 768 ? 3 : 1;
          const total = Math.max(1, Math.ceil(this._slides.length / perView));
          if (currentPage >= total) currentPage = total - 1;
          const start = currentPage * perView;
          const end = start + perView;
          this._slides.forEach((slide, idx) => {
            slide.style.display = (idx >= start && idx < end) ? '' : 'none';
          });
        };

        this._renderSliderPage();

        if (!this._hasBoundEvents) {
          this._hasBoundEvents = true;
          prevBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            const currentTotalPages = Math.max(1, Math.ceil((this._slides || []).length / (window.innerWidth >= 768 ? 3 : 1)));
            currentPage = (currentPage - 1 + currentTotalPages) % currentTotalPages;
            this._renderSliderPage?.();
          });

          nextBtn?.addEventListener('click', (e) => {
            e.preventDefault();
            const currentTotalPages = Math.max(1, Math.ceil((this._slides || []).length / (window.innerWidth >= 768 ? 3 : 1)));
            currentPage = (currentPage + 1) % currentTotalPages;
            this._renderSliderPage?.();
          });
        }
      };

      setupSlider();

      if (window.matchMedia && !this._hasMediaBound) {
        this._hasMediaBound = true;
        this._mql = window.matchMedia('(min-width: 768px)');
        this._mqlHandler = () => setupSlider();
        if (this._mql.addEventListener) {
          this._mql.addEventListener('change', this._mqlHandler);
        } else if (this._mql.addListener) {
          this._mql.addListener(this._mqlHandler);
        }
      }
    }

    disconnectedCallback() {
      if (this._mql && this._mqlHandler) {
        if (this._mql.removeEventListener) {
          this._mql.removeEventListener('change', this._mqlHandler);
        } else if (this._mql.removeListener) {
          this._mql.removeListener(this._mqlHandler);
        }
        this._mql = null;
        this._mqlHandler = null;
        this._hasMediaBound = false;
      }
    }
  }
  if (!customElements.get('univers-cards-slider')) {
    customElements.define('univers-cards-slider', UniversCardsSlider);
  }

  class UniversConvertBlock extends HTMLElement {
    connectedCallback() {
      if (this._boundSubmit) return;
      this._boundSubmit = true;
      const form = this.querySelector('.univers-convert-form');
      const emailInput = this.querySelector('.univers-convert-input');
      const nameInput = this.querySelector('.univers-convert-name');
      const msgInput = this.querySelector('.univers-convert-message');
      const honeypot = this.querySelector('input[name="_honeypot"]');
      const submitBtn = form?.querySelector('button[type="submit"]');
      const actionType = this.getAttribute('data-action') || 'toast';
      const actionTarget = this.getAttribute('data-target') || '/api/forms/submit/contact';

      const ensureStatusEl = () => {
        if (!form) return null;
        let el = form.querySelector('.univers-form-status');
        if (!el) {
          el = document.createElement('p');
          el.className = 'univers-form-status hidden text-xs font-medium rounded-lg px-3 py-2 border';
          el.setAttribute('role', 'status');
          el.setAttribute('aria-live', 'polite');
          form.appendChild(el);
        }
        return el;
      };

      const setStatus = (type, message) => {
        if (window.showToast) {
          window.showToast(message, type);
        }
        const statusEl = ensureStatusEl();
        if (!statusEl) return;
        statusEl.textContent = message;
        statusEl.setAttribute('data-status', type);
        statusEl.classList.remove('hidden');
      };

      form?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const zh = isZhLocale();
        // Fake success when a bot fills the honeypot field without writing to the database.
        if (honeypot && honeypot.value.trim().length > 0) {
          setStatus('success', zh ? '提交已收到，感谢您的反馈。' : 'Submission received! Thank you for reaching out.');
          form.reset();
          return;
        }

        const email = emailInput?.value?.trim() || '';
        const name = nameInput?.value?.trim() || '';
        const message = msgInput?.value?.trim() || '';
        if (!email) {
          setStatus('error', zh ? '请填写有效的邮箱地址。' : 'Please enter a valid email address.');
          return;
        }

        if (actionType !== 'api') {
          setStatus('success', zh ? `已收到来自 ${name || email} 的留言！` : `Message received from ${name || email}!`);
          form.reset();
          return;
        }

        if (submitBtn) submitBtn.disabled = true;
        try {
          const res = await fetch(actionTarget, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, email, message, source: 'univers-lead-form' })
          });
          let data = null;
          try {
            data = await res.json();
          } catch {}
          if (!res.ok || (data && data.success === false)) {
            const err = new Error(data?.error || data?.message || `HTTP_${res.status}`);
            err.status = res.status;
            throw err;
          }
          setStatus('success', zh ? '提交已收到，感谢您的留言。' : 'Submission received! We will get back to you soon.');
          form.reset();
        } catch (err) {
          const status = err?.status || 0;
          let msg = zh ? '提交失败，请稍后重试。' : 'Submission failed. Please try again later.';
          if (status === 413) {
            msg = zh ? '内容超出大小限制，请精简后重试。' : 'Payload too large. Please shorten your message.';
          } else if (status === 429) {
            msg = zh ? '提交过于频繁，请稍后再试。' : 'Too many requests. Please wait a moment and try again.';
          } else if (status === 403) {
            msg = zh ? '当前站点暂不接收公开提交。' : 'Submissions are currently restricted on this site.';
          }
          setStatus('error', msg);
        } finally {
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }
  }
  if (!customElements.get('univers-convert-block')) {
    customElements.define('univers-convert-block', UniversConvertBlock);
  }

  function renderCategoryPills(filterBar, categories, onSelect) {
    filterBar.replaceChildren();
    filterBar.style.display = '';
    const inactiveCls = 'univers-filter-btn px-3 py-1.5 rounded-lg transition font-bold text-xs cursor-pointer text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white';
    const activeCls = 'univers-filter-btn px-3 py-1.5 rounded-lg transition font-bold text-xs cursor-pointer univers-pill-active shadow-xs';
    const createBtn = (label, filterVal, isActive) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-filter', filterVal);
      btn.className = isActive ? activeCls : inactiveCls;
      btn.textContent = label;
      return btn;
    };
    const allBtn = createBtn(isZhLocale() ? '全部' : 'All', 'all', true);
    const filterBtns = [allBtn];
    filterBar.appendChild(allBtn);
    categories.forEach((cat) => {
      const btn = createBtn(cat, cat, false);
      filterBar.appendChild(btn);
      filterBtns.push(btn);
    });
    filterBtns.forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const activeFilter = btn.getAttribute('data-filter') || 'all';
        filterBtns.forEach((b) => { b.className = inactiveCls; });
        btn.className = activeCls;
        onSelect(activeFilter);
      });
    });
  }

  class UniversStreamBlock extends HTMLElement {
    connectedCallback() {
      const container = this.querySelector('.univers-stream-container') || this.querySelector('.grid');
      const filterBar = this.querySelector('.univers-feed-filter-bar');
      const cards = Array.from(container?.children || this.querySelectorAll('.univers-feed-card, article'));

      if (cards.length === 0) {
        if (filterBar) filterBar.style.display = 'none';
        return;
      }

      const categoriesSet = new Set();
      cards.forEach(card => {
        const cat = (card.getAttribute('data-category') || card.getAttribute('data-progress') || '').trim();
        if (cat && cat !== 'all' && cat !== '全部') {
          categoriesSet.add(cat);
        }
      });

      const categories = Array.from(categoriesSet);

      if (!filterBar || categories.length < 2) {
        if (filterBar) filterBar.style.display = 'none';
        return;
      }

      renderCategoryPills(filterBar, categories, (activeFilter) => {
        cards.forEach(card => {
          if (activeFilter === 'all') {
            card.style.display = '';
            return;
          }
          const cardCat = (card.getAttribute('data-category') || card.getAttribute('data-progress') || '').trim();
          const cardProg = (card.getAttribute('data-progress') || '').trim();
          const isMatch = cardCat === activeFilter || cardProg === activeFilter;
          card.style.display = isMatch ? '' : 'none';
        });
      });
    }
  }
  if (!customElements.get('univers-stream-block')) {
    customElements.define('univers-stream-block', UniversStreamBlock);
  }

  function syncArchiveActiveItems() {
    if (typeof window === 'undefined') return;
    const currentPath = normalizePathname(window.location.href);
    if (!currentPath) return;
    document.querySelectorAll('univers-article-archive .univers-archive-item').forEach((item) => {
      const itemPath = normalizePathname(item.getAttribute('href') || '');
      const isMatch = Boolean(itemPath && itemPath === currentPath);
      item.classList.toggle('is-current', isMatch);
      if (isMatch) {
        item.setAttribute('aria-current', 'page');
        item.closest?.('details.univers-sidebar-group')?.setAttribute('open', '');
      } else {
        item.removeAttribute('aria-current');
      }
    });
  }

  function groupSidebarArchiveItems(archiveEl, listEl, items) {
    if (!listEl || listEl.dataset.sidebarGrouped === '1') return false;
    const catNames = [];
    const seenCats = new Set();
    items.forEach((el) => {
      const cat = (el.getAttribute('data-category') || '').trim();
      if (cat && !seenCats.has(cat)) {
        seenCats.add(cat);
        catNames.push(cat);
      }
    });
    if (catNames.length < 2) return false;

    listEl.dataset.sidebarGrouped = '1';
    const uncategorized = [];
    const buckets = new Map(catNames.map((name) => [name, []]));
    items.forEach((el) => {
      const cat = (el.getAttribute('data-category') || '').trim();
      if (cat && buckets.has(cat)) buckets.get(cat).push(el);
      else uncategorized.push(el);
    });

    listEl.replaceChildren();
    uncategorized.forEach((el) => listEl.appendChild(el));
    let firstGroupDone = false;
    buckets.forEach((groupItems, catName) => {
      const details = document.createElement('details');
      details.className = 'univers-sidebar-group';
      const hasCurrent = groupItems.some((el) => el.classList.contains('is-current'));
      if (!firstGroupDone || hasCurrent) {
        details.open = true;
      }
      firstGroupDone = true;
      const summary = document.createElement('summary');
      summary.className = 'univers-sidebar-group-summary';
      summary.textContent = catName;
      const inner = document.createElement('div');
      inner.className = 'univers-sidebar-group-items';
      groupItems.forEach((el) => inner.appendChild(el));
      details.append(summary, inner);
      listEl.appendChild(details);
    });
    return true;
  }

  class UniversArticleArchive extends HTMLElement {
    connectedCallback() {
      syncArchiveActiveItems();
      if (this._initDone) return;
      this._initDone = true;
      const items = Array.from(this.querySelectorAll('.univers-archive-item'));
      const listEl = this.querySelector('.univers-archive-list');
      const filterBar = this.querySelector('.univers-archive-filters');
      const pager = this.querySelector('.univers-archive-pager');
      const inSidebar = Boolean(this.closest('[data-slot="sidebar_left"], [data-slot="sidebar"]'));
      const hasServerPager = Boolean(this.querySelector('.univers-server-pager'));
      const pageSize = Math.max(1, parseInt(this.getAttribute('data-page-size') || '12', 10) || 12);

      if (inSidebar) {
        groupSidebarArchiveItems(this, listEl, items);
        if (filterBar) filterBar.style.display = 'none';
        if (pager) pager.style.display = 'none';
        return;
      }

      if (hasServerPager) {
        if (filterBar) filterBar.style.display = 'none';
        if (pager) pager.style.display = 'none';
        return;
      }

      if (items.length === 0) {
        if (filterBar) filterBar.style.display = 'none';
        if (pager) pager.style.display = 'none';
        return;
      }

      let activeCategory = 'all';
      let currentPage = 1;

      const categories = Array.from(new Set(
          items.map(el => (el.getAttribute('data-category') || '').trim()).filter(Boolean)
      ));

      const render = () => {
        const matched = items.filter(el => {
          if (activeCategory === 'all') return true;
          return (el.getAttribute('data-category') || '').trim() === activeCategory;
        });

        const totalPages = Math.max(1, Math.ceil(matched.length / pageSize));
        if (currentPage > totalPages) currentPage = 1;

        const start = (currentPage - 1) * pageSize;
        const end = start + pageSize;
        const visibleSet = new Set(matched.slice(start, end));

        items.forEach(el => {
          el.style.display = visibleSet.has(el) ? '' : 'none';
        });

        if (!pager) return;
        pager.replaceChildren();
        if (totalPages <= 1) {
          pager.style.display = 'none';
          return;
        }
        pager.style.display = 'flex';
        const zh = isZhLocale();

        const makePageBtn = (label, disabled, onClick) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.disabled = disabled;
          btn.textContent = label;
          btn.className = `px-3 py-1.5 rounded-lg text-xs font-semibold border univers-border-base transition ${
              disabled
                  ? 'opacity-40 cursor-not-allowed'
                  : 'univers-card-surface hover:border-current cursor-pointer'
          }`;
          if (!disabled) btn.addEventListener('click', onClick);
          return btn;
        };

        const prevBtn = makePageBtn(zh ? '← 上一页' : '← Prev', currentPage <= 1, () => {
          currentPage -= 1;
          render();
        });
        const indicator = document.createElement('span');
        indicator.className = 'text-xs font-mono px-2 text-slate-500';
        indicator.textContent = `${currentPage} / ${totalPages}`;
        const nextBtn = makePageBtn(zh ? '下一页 →' : 'Next →', currentPage >= totalPages, () => {
          currentPage += 1;
          render();
        });

        pager.append(prevBtn, indicator, nextBtn);
      };

      if (filterBar) {
        filterBar.replaceChildren();
        if (categories.length >= 2) {
          filterBar.style.display = 'flex';
          const btns = [];
          const buildFilterBtn = (label, value, isActive) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.textContent = label;
            btn.className = `px-2.5 py-1 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition cursor-pointer ${
                isActive
                    ? 'univers-pill-active'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
            }`;
            btn.addEventListener('click', () => {
              activeCategory = value;
              currentPage = 1;
              btns.forEach(b => {
                const active = b.dataset.val === activeCategory;
                b.className = `px-2.5 py-1 rounded-lg text-xs font-bold whitespace-nowrap shrink-0 transition cursor-pointer ${
                    active
                        ? 'univers-pill-active'
                        : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                }`;
              });
              render();
            });
            btn.dataset.val = value;
            btns.push(btn);
            return btn;
          };

          filterBar.appendChild(buildFilterBtn(isZhLocale() ? '全部' : 'All', 'all', true));
          categories.forEach(c => filterBar.appendChild(buildFilterBtn(c, c, false)));
        } else {
          filterBar.style.display = 'none';
        }
      }

      render();
    }
  }
  if (!customElements.get('univers-article-archive')) {
    customElements.define('univers-article-archive', UniversArticleArchive);
  }

  let activeTocObserver = null;
  let tocSyncTimer = null;

  function scheduleSyncUniversTocs() {
    if (tocSyncTimer) clearTimeout(tocSyncTimer);
    tocSyncTimer = setTimeout(() => {
      tocSyncTimer = null;
      syncAllUniversTocs();
    }, 30);
  }

  function syncAllUniversTocs() {
    if (activeTocObserver) {
      activeTocObserver.disconnect();
      activeTocObserver = null;
    }

    const tocLists = document.querySelectorAll('.univers-toc-list');
    if (!tocLists || tocLists.length === 0) return;

    let headings = document.querySelectorAll('.walnut-article-content h2, .walnut-article-content h3');
    if (!headings || headings.length === 0) {
      headings = document.querySelectorAll('article h2, article h3');
    }

    const linkGroups = new Map();

    tocLists.forEach((tocList) => {
      tocList.replaceChildren();
      if (!headings || headings.length === 0) {
        const emptyEl = document.createElement('div');
        emptyEl.className = 'text-xs text-slate-400 py-1';
        emptyEl.textContent = isZhLocale() ? '暂无章节大纲' : 'No outline available';
        tocList.appendChild(emptyEl);
        return;
      }

      // Build links with textContent so literal angle brackets in headings are never parsed as HTML.
      headings.forEach((h, i) => {
        const id = h.id || `heading-${i}`;
        h.id = id;
        const level = parseInt(h.tagName.substring(1), 10);
        const indentClass = level <= 2 ? 'font-semibold' : 'pl-3.5 opacity-85';
        const anchor = document.createElement('a');
        anchor.setAttribute('href', `#${id}`);
        anchor.className = `univers-link-accent block py-1 text-xs transition ${indentClass}`;
        anchor.textContent = (h.textContent || '').trim();
        anchor.addEventListener('click', (e) => {
          e.preventDefault();
          const targetEl = document.getElementById(id);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        });
        tocList.appendChild(anchor);
        if (!linkGroups.has(id)) linkGroups.set(id, []);
        linkGroups.get(id).push(anchor);
      });
    });

    if (headings.length > 0 && 'IntersectionObserver' in window) {
      const setActive = (id) => {
        linkGroups.forEach((anchors, key) => {
          const isCurrent = key === id;
          anchors.forEach(a => a.classList.toggle('active', isCurrent));
        });
      };

      setActive(headings[0].id);

      activeTocObserver = new IntersectionObserver(
          (entries) => {
            const visible = entries
                .filter(entry => entry.isIntersecting)
                .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
            if (visible.length > 0) {
              setActive(visible[0].target.id);
            }
          },
          { rootMargin: '-88px 0px -68% 0px', threshold: 0 }
      );

      headings.forEach(h => activeTocObserver.observe(h));
    }
  }

  function syncNavbarActiveLinks() {
    const curPath = normalizePathname(window.location.pathname);
    document.querySelectorAll('univers-navbar .univers-desktop-nav a[href], univers-navbar .univers-drawer-content nav a[href]').forEach((a) => {
      const target = normalizePathname(a.getAttribute('href') || '');
      if (target && target === curPath) {
        a.setAttribute('aria-current', 'page');
      } else {
        a.removeAttribute('aria-current');
      }
    });
    document.querySelectorAll('univers-navbar .univers-nav-dropdown').forEach((dd) => {
      const active = Boolean(dd.querySelector('a[aria-current="page"]'));
      if (active) dd.setAttribute('data-active', 'true');
      else dd.removeAttribute('data-active');
    });
  }

  function enhanceExternalLinks() {
    const anchors = document.querySelectorAll('.univers-shell-body a[href^="http://"], .univers-shell-body a[href^="https://"]');
    anchors.forEach((a) => {
      if (a.hasAttribute('target')) return;
      try {
        const url = new URL(a.getAttribute('href') || '', window.location.href);
        if (url.origin !== window.location.origin) {
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
        }
      } catch {}
    });
  }

  class UniversTocSidebar extends HTMLElement {
    connectedCallback() {
      syncAllUniversTocs();
      scheduleSyncUniversTocs();
    }
    disconnectedCallback() {
      if (tocSyncTimer) {
        clearTimeout(tocSyncTimer);
        tocSyncTimer = null;
      }
      if (activeTocObserver && document.querySelectorAll('.univers-toc-list').length === 0) {
        activeTocObserver.disconnect();
        activeTocObserver = null;
      }
    }
  }
  if (!customElements.get('univers-toc-sidebar')) {
    customElements.define('univers-toc-sidebar', UniversTocSidebar);
  }

  function formatUniversDates() {
    const els = document.querySelectorAll('.univers-date');
    els.forEach((el) => {
      if (el.getAttribute('data-formatted') === '1') return;
      const raw = (el.textContent || '').trim();
      if (!raw) return;
      let formatted = '';
      const ymd = raw.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[T\s].*)?$/);
      const mdy = !ymd && raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (ymd) {
        formatted = `${ymd[1]}-${ymd[2].padStart(2, '0')}-${ymd[3].padStart(2, '0')}`;
      } else if (mdy) {
        formatted = `${mdy[3]}-${mdy[1].padStart(2, '0')}-${mdy[2].padStart(2, '0')}`;
      } else {
        const parsed = Date.parse(raw);
        if (!Number.isNaN(parsed)) {
          const dt = new Date(parsed);
          const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
          const y = hasExplicitTz ? dt.getUTCFullYear() : dt.getFullYear();
          const m = String((hasExplicitTz ? dt.getUTCMonth() : dt.getMonth()) + 1).padStart(2, '0');
          const d = String(hasExplicitTz ? dt.getUTCDate() : dt.getDate()).padStart(2, '0');
          formatted = `${y}-${m}-${d}`;
        }
      }
      if (formatted) {
        el.textContent = formatted;
      }
      el.setAttribute('data-formatted', '1');
    });
  }

  const syncDocLangFromEdge = () => {
    const loc = window.__EDGE__?.route?.requested_locale || window.__EDGE__?.route?.locale || window.__EDGE__?.route?.resolved_locale || window.__EDGE__?.site?.locale;
    if (loc && document.documentElement && document.documentElement.lang !== loc) {
      document.documentElement.lang = loc;
    }
  };
  function syncLeftSidebarDrawer() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('.univers-sidebar-left').forEach((aside) => {
      const hasDocNav = Boolean(aside.querySelector('.univers-archive, univers-toc-sidebar')) ||
        Boolean(aside.children.length > 0 && document.querySelector('[data-slot="main"] univers-article-view'));
      if (!hasDocNav) {
        aside.classList.remove('univers-has-mobile-drawer', 'is-mobile-open');
        aside.querySelector('.univers-left-drawer-toggle')?.remove();
        return;
      }
      aside.classList.add('univers-has-mobile-drawer');
      let toggle = aside.querySelector('.univers-left-drawer-toggle');
      if (!toggle) {
        const headingText = (aside.querySelector('.univers-archive h2, .univers-toc-summary span')?.textContent || '').trim() ||
          (isZhLocale() ? '文档目录' : 'Documentation Menu');
        toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'univers-left-drawer-toggle';
        toggle.setAttribute('aria-expanded', 'false');
        const labelSpan = document.createElement('span');
        labelSpan.textContent = headingText;
        const iconSpan = document.createElement('span');
        iconSpan.textContent = '▾';
        iconSpan.setAttribute('aria-hidden', 'true');
        toggle.append(labelSpan, iconSpan);
        toggle.addEventListener('click', () => {
          const open = aside.classList.toggle('is-mobile-open');
          toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
          iconSpan.textContent = open ? '▴' : '▾';
        });
        aside.prepend(toggle);
        aside.addEventListener('click', (e) => {
          if (e.target && typeof e.target.closest === 'function' && e.target.closest('a[href]')) {
            aside.classList.remove('is-mobile-open');
            toggle.setAttribute('aria-expanded', 'false');
            iconSpan.textContent = '▾';
          }
        });
      }
    });
  }

  function enhanceCodeCopyButtons() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    const isZh = String((document.documentElement && document.documentElement.lang) || '').toLowerCase().startsWith('zh');
    const copyText = isZh ? '复制' : 'Copy';
    const copiedText = isZh ? '已复制' : 'Copied';
    const blocks = document.querySelectorAll('.walnut-article-content pre:not(.mermaid), univers-text-block pre:not(.mermaid)');
    blocks.forEach((pre) => {
      if (!pre || !pre.parentNode) return;
      if (pre.dataset && pre.dataset.copyBound === '1') return;
      if (pre.parentElement && pre.parentElement.classList && pre.parentElement.classList.contains('univers-code-wrap')) return;
      if (pre.querySelector && pre.querySelector('code.language-mermaid')) return;
      const wrap = document.createElement('div');
      wrap.className = 'univers-code-wrap';
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'univers-code-copy';
      btn.textContent = copyText;
      btn.setAttribute('aria-label', copyText);
      let resetTimer = null;
      btn.addEventListener('click', async () => {
        const codeEl = pre.querySelector ? pre.querySelector('code') : null;
        const raw = ((codeEl ? codeEl.textContent : pre.textContent) || '').replace(/\u00a0/g, ' ');
        try {
          if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(raw);
          }
          btn.dataset.copied = '1';
          btn.textContent = copiedText;
          if (resetTimer) clearTimeout(resetTimer);
          resetTimer = setTimeout(() => {
            delete btn.dataset.copied;
            btn.textContent = copyText;
          }, 1800);
        } catch {
          // Ignore clipboard permission errors in restricted contexts.
        }
      });
      wrap.appendChild(btn);
      if (pre.dataset) pre.dataset.copyBound = '1';
    });
  }

  function syncNoticeOverflowAll() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('univers-notice-bar').forEach((bar) => {
      const slot = bar.closest('[data-slot]')?.getAttribute('data-slot') || '';
      if (slot === 'sidebar' || slot === 'sidebar_left') {
        bar.removeAttribute('data-overflow');
        return;
      }
      const marquee = bar.querySelector('.univers-notice-marquee');
      const textEl = bar.querySelector('.univers-notice-text');
      if (!marquee || !textEl) return;
      bar.removeAttribute('data-overflow');
      const overflow = textEl.scrollWidth - marquee.clientWidth;
      if (overflow > 4) {
        bar.setAttribute('data-overflow', '1');
        bar.style.setProperty('--univers-notice-shift', `-${Math.ceil(overflow + 10)}px`);
        bar.style.setProperty('--univers-notice-duration', `${Math.max(6, Math.min(22, Math.round(overflow / 26)))}s`);
      } else {
        bar.style.removeProperty('--univers-notice-shift');
        bar.style.removeProperty('--univers-notice-duration');
      }
    });
  }

  let lightboxDialog = null;
  let lightboxImg = null;
  let lightboxCap = null;
  let lightboxPrev = null;
  let lightboxNext = null;
  let lightboxGroup = [];
  let lightboxIndex = 0;

  function ensureLightboxDialog() {
    if (lightboxDialog && document.body?.contains(lightboxDialog)) return lightboxDialog;
    if (typeof document === 'undefined' || !document.body) return null;

    const existing = document.querySelector('dialog.univers-lightbox');
    if (existing) existing.remove();

    const dialog = document.createElement('dialog');
    dialog.className = 'univers-lightbox';
    const zh = isZhLocale();
    dialog.setAttribute('aria-label', zh ? '图片预览' : 'Image preview');

    const shell = document.createElement('div');
    shell.className = 'univers-lightbox-shell';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'univers-lightbox-btn univers-lightbox-close';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', zh ? '关闭预览' : 'Close preview');

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'univers-lightbox-btn univers-lightbox-prev';
    prevBtn.textContent = '‹';
    prevBtn.setAttribute('aria-label', zh ? '上一张' : 'Previous image');

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'univers-lightbox-btn univers-lightbox-next';
    nextBtn.textContent = '›';
    nextBtn.setAttribute('aria-label', zh ? '下一张' : 'Next image');

    const fig = document.createElement('figure');
    fig.className = 'univers-lightbox-figure';
    const img = document.createElement('img');
    img.className = 'univers-lightbox-img';
    img.alt = '';
    const cap = document.createElement('figcaption');
    cap.className = 'univers-lightbox-caption';
    fig.append(img, cap);

    shell.append(closeBtn, prevBtn, nextBtn, fig);
    dialog.appendChild(shell);
    document.body.appendChild(dialog);

    const closeDialog = () => {
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      else dialog.removeAttribute('open');
    };
    const showAt = (idx) => {
      if (lightboxGroup.length === 0) return;
      lightboxIndex = ((idx % lightboxGroup.length) + lightboxGroup.length) % lightboxGroup.length;
      const target = lightboxGroup[lightboxIndex];
      img.src = target.src;
      img.alt = target.caption;
      cap.textContent = target.caption;
      cap.classList.toggle('hidden', !target.caption);
      const multi = lightboxGroup.length > 1;
      prevBtn.style.display = multi ? '' : 'none';
      nextBtn.style.display = multi ? '' : 'none';
    };

    closeBtn.addEventListener('click', closeDialog);
    prevBtn.addEventListener('click', () => showAt(lightboxIndex - 1));
    nextBtn.addEventListener('click', () => showAt(lightboxIndex + 1));
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) closeDialog();
    });
    dialog.addEventListener('keydown', (e) => {
      if (lightboxGroup.length > 1 && e.key === 'ArrowLeft') {
        e.preventDefault();
        showAt(lightboxIndex - 1);
      } else if (lightboxGroup.length > 1 && e.key === 'ArrowRight') {
        e.preventDefault();
        showAt(lightboxIndex + 1);
      }
    });
    dialog._showAt = showAt;

    lightboxDialog = dialog;
    lightboxImg = img;
    lightboxCap = cap;
    lightboxPrev = prevBtn;
    lightboxNext = nextBtn;
    return dialog;
  }

  function resolveLightboxCaption(img) {
    const fig = img.closest('figure');
    if (fig) {
      const figCap = fig.querySelector('figcaption');
      if (figCap) {
        const titleNode = figCap.querySelector('.truncate');
        const txt = (titleNode ? titleNode.textContent : figCap.textContent || '').trim();
        if (txt) return txt;
      }
    }
    return (img.getAttribute('alt') || '').trim();
  }

  function enhanceMediaLightbox() {
    if (typeof document === 'undefined' || !document.body) return;
    const candidates = Array.from(document.querySelectorAll('univers-media-gallery figure img, .walnut-article-content img'))
      .filter((img) => img && img.getAttribute('src') && !img.closest('a[href]'));
    if (candidates.length === 0) return;

    const groups = new Map();
    candidates.forEach((img) => {
      const container = img.closest('univers-media-gallery, .walnut-article-content') || document.body;
      if (!groups.has(container)) groups.set(container, []);
      const groupList = groups.get(container);
      const entryIdx = groupList.length;
      groupList.push({
        src: img.currentSrc || img.getAttribute('src') || '',
        caption: resolveLightboxCaption(img)
      });

      if (img.dataset.lightboxBound === '1') return;
      img.dataset.lightboxBound = '1';
      img.classList.add('univers-zoomable');
      if (!img.hasAttribute('tabindex')) img.setAttribute('tabindex', '0');
      const openFn = () => {
        const dialog = ensureLightboxDialog();
        if (!dialog) return;
        lightboxGroup = groups.get(container) || [];
        if (typeof dialog._showAt === 'function') dialog._showAt(entryIdx);
        if (typeof dialog.showModal === 'function') {
          if (!dialog.open) dialog.showModal();
        } else {
          dialog.setAttribute('open', '');
        }
      };
      img.addEventListener('click', (e) => {
        if (img.closest('a[href]')) return;
        e.preventDefault();
        openFn();
      });
      img.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openFn();
        }
      });
    });
  }

  let enhancerRaf = null;
  const runPageEnhancers = () => {
    syncDocLangFromEdge();
    syncNavbarActiveLinks();
    if (typeof requestAnimationFrame !== 'function') {
      syncAllUniversTocs();
      syncArchiveActiveItems();
      syncLeftSidebarDrawer();
      syncNoticeOverflowAll();
      enhanceMediaLightbox();
      enhanceExternalLinks();
      enhanceCodeCopyButtons();
      formatUniversDates();
      return;
    }
    if (enhancerRaf) cancelAnimationFrame(enhancerRaf);
    enhancerRaf = requestAnimationFrame(() => {
      enhancerRaf = null;
      syncDocLangFromEdge();
      syncNavbarActiveLinks();
      syncAllUniversTocs();
      syncArchiveActiveItems();
      syncLeftSidebarDrawer();
      syncNoticeOverflowAll();
      enhanceMediaLightbox();
      enhanceExternalLinks();
      enhanceCodeCopyButtons();
      formatUniversDates();
    });
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', runPageEnhancers);
    } else {
      runPageEnhancers();
    }
    if (typeof window === 'undefined' || !window.__universEnhancersBound) {
      if (typeof window !== 'undefined') window.__universEnhancersBound = true;
      document.addEventListener('htmx:afterSettle', runPageEnhancers);
      document.addEventListener('htmx:afterSwap', runPageEnhancers);
      document.addEventListener('htmx:load', runPageEnhancers);
      if (typeof window !== 'undefined') {
        window.addEventListener('pageshow', runPageEnhancers);
        if (!window.__universNoticeResizeBound) {
          window.__universNoticeResizeBound = true;
          let noticeResizeTimer = null;
          window.addEventListener('resize', () => {
            if (noticeResizeTimer) clearTimeout(noticeResizeTimer);
            noticeResizeTimer = setTimeout(() => {
              noticeResizeTimer = null;
              syncNoticeOverflowAll();
            }, 120);
          });
        }
      }
    }
  }

  // Register passive layout containers so :not(:defined) cloak styles lift immediately.
  class UniversHero extends HTMLElement {}
  class UniversGrid extends HTMLElement {}
  function hydrateFooterColumns(footerEl) {
    const nav = footerEl.querySelector('.univers-footer-top nav');
    if (!nav || nav.dataset.grouped === '1') return;
    const links = Array.from(nav.querySelectorAll(':scope > a'));
    if (!links.some((a) => (a.getAttribute('data-group') || '').trim())) return;
    nav.dataset.grouped = '1';

    const colMap = new Map();
    const ungrouped = [];
    links.forEach((a) => {
      const grp = (a.getAttribute('data-group') || '').trim();
      if (!grp) {
        ungrouped.push(a);
        return;
      }
      if (!colMap.has(grp)) colMap.set(grp, []);
      colMap.get(grp).push(a);
    });

    nav.className = 'univers-footer-columns';
    footerEl.querySelector('.univers-footer-top')?.classList.add('univers-footer-has-columns');
    nav.replaceChildren();

    const appendColumn = (heading, colLinks) => {
      const colEl = document.createElement('div');
      colEl.className = 'univers-footer-col';
      if (heading) {
        const titleEl = document.createElement('div');
        titleEl.className = 'univers-footer-col-title';
        titleEl.textContent = heading;
        colEl.appendChild(titleEl);
      }
      const listEl = document.createElement('div');
      listEl.className = 'univers-footer-col-list';
      colLinks.forEach((a) => listEl.appendChild(a));
      colEl.appendChild(listEl);
      nav.appendChild(colEl);
    };

    colMap.forEach((colLinks, grpName) => appendColumn(grpName, colLinks));
    if (ungrouped.length > 0) appendColumn('', ungrouped);
  }

  class UniversFooter extends HTMLElement {
    connectedCallback() {
      hydrateFooterColumns(this);
      const pills = Array.from(this.querySelectorAll('.univers-theme-pill button[data-mode]'));
      if (pills.length === 0) return;
      const syncPressed = () => {
        const stored = (() => { try { return localStorage.getItem('edge_theme_mode') || 'system'; } catch { return 'system'; } })();
        pills.forEach(btn => btn.setAttribute('aria-pressed', btn.getAttribute('data-mode') === stored ? 'true' : 'false'));
      };
      syncPressed();
      if (typeof window !== 'undefined' && !this._onThemeChange) {
        this._onThemeChange = syncPressed;
        window.addEventListener('edge:theme-change', this._onThemeChange);
      }
      if (typeof MutationObserver === 'function' && !this._themeObs && document.documentElement) {
        this._themeObs = new MutationObserver(syncPressed);
        this._themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme-mode'] });
      }
      if (this._boundThemePill) return;
      this._boundThemePill = true;
      pills.forEach(btn => {
        btn.addEventListener('click', () => {
          const mode = btn.getAttribute('data-mode') || 'system';
          try { localStorage.setItem('edge_theme_mode', mode); } catch {}
          const prefersDark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
          const applyDark = mode === 'dark' || (mode === 'system' && prefersDark);
          document.documentElement.classList.toggle('dark', applyDark);
          document.documentElement.setAttribute('data-theme-mode', mode);
          syncPressed();
          window.dispatchEvent(new CustomEvent('edge:theme-change', { detail: { mode, dark: applyDark } }));
        });
      });
    }

    disconnectedCallback() {
      if (this._onThemeChange && typeof window !== 'undefined') {
        window.removeEventListener('edge:theme-change', this._onThemeChange);
        this._onThemeChange = null;
      }
      if (this._themeObs) {
        this._themeObs.disconnect();
        this._themeObs = null;
      }
    }
  }
  class UniversArticleView extends HTMLElement {}
  class UniversDatasetViewer extends HTMLElement {
    connectedCallback() {
      const toolbar = this.querySelector('.univers-dataset-toolbar');
      const cards = Array.from(this.querySelectorAll('.univers-dataset-card'));
      const showFilters = this.getAttribute('data-filters') === '1' || this.getAttribute('data-show-filters') === 'true';
      const showSearch = this.getAttribute('data-search') === '1' || this.getAttribute('data-show-search') === 'true';
      if (!toolbar || (!showFilters && !showSearch) || cards.length === 0) {
        if (toolbar) toolbar.replaceChildren();
        return;
      }

      const categories = Array.from(new Set(
        cards.map((c) => (c.getAttribute('data-category') || '').trim()).filter((c) => c && c !== 'all' && c !== '全部')
      ));
      const hasPills = showFilters && categories.length >= 2;
      if (!hasPills && !showSearch) {
        toolbar.replaceChildren();
        return;
      }

      toolbar.replaceChildren();
      let activeCat = 'all';
      let queryText = '';

      let emptyEl = this.querySelector('.univers-dataset-empty');
      if (!emptyEl) {
        emptyEl = document.createElement('div');
        emptyEl.className = 'univers-dataset-empty hidden';
        emptyEl.textContent = this.getAttribute('data-filter-empty') || (isZhLocale() ? '没有符合条件的条目' : 'No matching items');
        this.appendChild(emptyEl);
      }

      const applyFilter = () => {
        let visibleCount = 0;
        cards.forEach((card) => {
          const cat = (card.getAttribute('data-category') || '').trim();
          const catOk = activeCat === 'all' || cat === activeCat;
          const hay = ((card.textContent || '') + ' ' + cat).toLowerCase();
          const textOk = !queryText || hay.includes(queryText);
          const show = catOk && textOk;
          card.style.display = show ? '' : 'none';
          if (show) visibleCount++;
        });
        emptyEl?.classList.toggle('hidden', visibleCount > 0);
      };

      if (showSearch) {
        const searchInput = document.createElement('input');
        searchInput.type = 'search';
        searchInput.className = 'univers-dataset-search';
        const ph = this.getAttribute('data-filter-placeholder') || (isZhLocale() ? '筛选条目关键词...' : 'Filter items...');
        searchInput.placeholder = ph;
        searchInput.setAttribute('aria-label', ph);
        searchInput.addEventListener('input', () => {
          queryText = searchInput.value.trim().toLowerCase();
          applyFilter();
        });
        toolbar.appendChild(searchInput);
      }

      if (hasPills) {
        const pillsWrap = document.createElement('div');
        pillsWrap.className = 'univers-dataset-filters univers-surface-chip';
        renderCategoryPills(pillsWrap, categories, (nextCat) => {
          activeCat = nextCat;
          applyFilter();
        });
        toolbar.appendChild(pillsWrap);
      }
    }
  }
  class UniversMediaGallery extends HTMLElement {}
  class UniversNoticeBar extends HTMLElement {
    connectedCallback() {
      syncNoticeOverflowAll();
    }
  }
  class UniversProfileCard extends HTMLElement {}
  class UniversTextBlock extends HTMLElement {}

  const universLayoutComponents = {
    'univers-hero': UniversHero,
    'univers-grid': UniversGrid,
    'univers-footer': UniversFooter,
    'univers-article-view': UniversArticleView,
    'univers-dataset-viewer': UniversDatasetViewer,
    'univers-media-gallery': UniversMediaGallery,
    'univers-notice-bar': UniversNoticeBar,
    'univers-profile-card': UniversProfileCard,
    'univers-text-block': UniversTextBlock
  };

  for (const [tag, cls] of Object.entries(universLayoutComponents)) {
    if (!customElements.get(tag)) {
      customElements.define(tag, cls);
    }
  }

  // Replace history entry on theme locale switches so browser Back returns to the prior page rather than toggling languages.
  if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__universLocaleReplaceBound) {
    window.__universLocaleReplaceBound = true;
    document.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const target = e.target;
      if (!target || typeof target.closest !== 'function') return;
      const link = target.closest('.univers-locale-pill[href], .walnut-translation-links a[href]');
      if (!link) return;
      if (link.getAttribute('aria-current') === 'page' || link.classList.contains('univers-pill-active') || link.classList.contains('univers-locale-active')) {
        e.preventDefault();
        return;
      }
      const rawHref = link.getAttribute('href');
      if (!rawHref) return;
      document.querySelectorAll('.univers-drawer-backdrop.active, .univers-drawer-content.active').forEach((el) => {
        el.classList.remove('active');
      });
      try {
        const dest = new URL(rawHref, window.location.href);
        if (dest.origin !== window.location.origin) return;
        e.preventDefault();
        window.location.replace(dest.href);
      } catch {
        // Allow native navigation fallback when href cannot be parsed as a URL.
      }
    });
  }
})();
