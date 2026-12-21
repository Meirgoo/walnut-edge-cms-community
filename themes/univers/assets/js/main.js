// Wrap in an IIFE so hx-boost page transitions re-evaluating this script do not redeclare top-level classes.
(function() {
  'use strict';

  function isZhLocale() {
    return (document.documentElement.lang || '').toLowerCase().startsWith('zh');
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
      this._drawerBackdrop = backdrop;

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

      this._onKeyDown = (e) => {
        if (e.key === 'Escape') closeDrawer();
      };
      document.addEventListener('keydown', this._onKeyDown);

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
        });
      });
    }

    disconnectedCallback() {
      this._bound = false;
      if (this._onKeyDown) {
        document.removeEventListener('keydown', this._onKeyDown);
        this._onKeyDown = null;
      }
      if (this._drawerBackdrop && this._drawerBackdrop.parentElement === document.body) {
        this._drawerBackdrop.remove();
      }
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

      filterBar.replaceChildren();
      filterBar.style.display = '';

      const createBtn = (label, filterVal, isActive) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('data-filter', filterVal);
        btn.className = `univers-filter-btn px-3 py-1.5 rounded-lg transition font-bold text-xs cursor-pointer ${
            isActive
                ? 'univers-pill-active shadow-xs'
                : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
        }`;
        btn.textContent = label;
        return btn;
      };

      const allBtn = createBtn(isZhLocale() ? '全部' : 'All', 'all', true);
      filterBar.appendChild(allBtn);

      const filterBtns = [allBtn];
      categories.forEach(cat => {
        const btn = createBtn(cat, cat, false);
        filterBar.appendChild(btn);
        filterBtns.push(btn);
      });

      filterBtns.forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          const activeFilter = btn.getAttribute('data-filter') || 'all';

          filterBtns.forEach(b => {
            b.className = 'univers-filter-btn px-3 py-1.5 rounded-lg transition font-bold text-xs cursor-pointer text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white';
          });
          btn.className = 'univers-filter-btn px-3 py-1.5 rounded-lg transition font-bold text-xs cursor-pointer univers-pill-active shadow-xs';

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
      if (isMatch) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
  }

  class UniversArticleArchive extends HTMLElement {
    connectedCallback() {
      syncArchiveActiveItems();
      if (this._initDone) return;
      this._initDone = true;
      const items = Array.from(this.querySelectorAll('.univers-archive-item'));
      const filterBar = this.querySelector('.univers-archive-filters');
      const pager = this.querySelector('.univers-archive-pager');
      const hasServerPager = Boolean(this.querySelector('.univers-server-pager'));
      const pageSize = Math.max(1, parseInt(this.getAttribute('data-page-size') || '12', 10) || 12);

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
            btn.className = `px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
                isActive
                    ? 'univers-pill-active'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
            }`;
            btn.addEventListener('click', () => {
              activeCategory = value;
              currentPage = 1;
              btns.forEach(b => {
                const active = b.dataset.val === activeCategory;
                b.className = `px-2.5 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${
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
        const indentClass = level <= 2 ? 'font-semibold' : 'pl-3.5 text-slate-500';
        const anchor = document.createElement('a');
        anchor.setAttribute('href', `#${id}`);
        anchor.className = `univers-link-accent block py-1 text-xs text-slate-600 dark:text-slate-400 transition ${indentClass}`;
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
      const slashOrDash = raw.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})(?:[T\s].*)?$/);
      if (slashOrDash) {
        const y = slashOrDash[1];
        const m = slashOrDash[2].padStart(2, '0');
        const d = slashOrDash[3].padStart(2, '0');
        formatted = `${y}-${m}-${d}`;
      } else {
        const parsed = Date.parse(raw);
        if (!Number.isNaN(parsed)) {
          const dt = new Date(parsed);
          const y = dt.getUTCFullYear();
          const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
          const d = String(dt.getUTCDate()).padStart(2, '0');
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
    const loc = window.__EDGE__?.route?.locale || window.__EDGE__?.route?.resolved_locale || window.__EDGE__?.site?.locale;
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

  let enhancerRaf = null;
  const runPageEnhancers = () => {
    syncDocLangFromEdge();
    syncNavbarActiveLinks();
    if (typeof requestAnimationFrame !== 'function') {
      syncAllUniversTocs();
      syncArchiveActiveItems();
      syncLeftSidebarDrawer();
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
      if (typeof window !== 'undefined') window.addEventListener('pageshow', runPageEnhancers);
    }
  }

  // Register passive layout containers so :not(:defined) cloak styles lift immediately.
  class UniversHero extends HTMLElement {}
  class UniversGrid extends HTMLElement {}
  class UniversFooter extends HTMLElement {
    connectedCallback() {
      const pills = Array.from(this.querySelectorAll('.univers-theme-pill button[data-mode]'));
      if (pills.length === 0) return;
      const syncPressed = () => {
        const stored = (() => { try { return localStorage.getItem('edge_theme_mode') || 'system'; } catch { return 'system'; } })();
        pills.forEach(btn => btn.setAttribute('aria-pressed', btn.getAttribute('data-mode') === stored ? 'true' : 'false'));
      };
      syncPressed();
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
        });
      });
    }
  }
  class UniversArticleView extends HTMLElement {}
  class UniversDatasetViewer extends HTMLElement {}
  class UniversMediaGallery extends HTMLElement {}
  class UniversNoticeBar extends HTMLElement {}
  class UniversProfileCard extends HTMLElement {}
  class UniversTimeline extends HTMLElement {}
  class UniversTextBlock extends HTMLElement {}

  class UniversSocialSidebar extends HTMLElement {
    connectedCallback() {
      if (this._boundCopy) return;
      this._boundCopy = true;
      const copyBtn = this.querySelector('.univers-share-copy, [data-action="copy"]');
      if (copyBtn) {
        copyBtn.addEventListener('click', (e) => {
          e.preventDefault();
          const okMsg = isZhLocale() ? '链接已复制到剪贴板' : 'Link copied to clipboard';
          const errMsg = isZhLocale() ? '复制失败，请手动复制链接' : 'Copy failed';
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(window.location.href).then(() => {
              if (window.showToast) window.showToast(okMsg, 'success');
            }).catch(() => {
              if (window.showToast) window.showToast(errMsg, 'warning');
            });
          }
        });
      }
    }
  }

  const universLayoutComponents = {
    'univers-hero': UniversHero,
    'univers-grid': UniversGrid,
    'univers-footer': UniversFooter,
    'univers-article-view': UniversArticleView,
    'univers-social-sidebar': UniversSocialSidebar,
    'univers-dataset-viewer': UniversDatasetViewer,
    'univers-media-gallery': UniversMediaGallery,
    'univers-notice-bar': UniversNoticeBar,
    'univers-profile-card': UniversProfileCard,
    'univers-timeline': UniversTimeline,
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
