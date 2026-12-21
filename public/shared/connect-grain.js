(function() {
    'use strict';

    var root = document.getElementById('grain-handoff-root');
    if (!root) return;

    var isValid = root.getAttribute('data-valid') === '1';
    var grainUrl = root.getAttribute('data-grain-url') || '';
    var intentUrl = root.getAttribute('data-intent-url') || '';
    var copiedLabel = root.getAttribute('data-copied-text') || 'Copied';

    var openBtn = document.getElementById('grain-open-app-btn');
    var fallbackLink = document.getElementById('grain-scheme-fallback-link');
    var copyBtn = document.getElementById('grain-copy-code-btn');
    var copyLabel = document.getElementById('grain-copy-code-label');
    var codeEl = document.getElementById('grain-handoff-code');

    var ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    var isAndroid = !/iPhone|iPad|iPod/i.test(ua) && /Android/i.test(ua);

    if (isValid && grainUrl.indexOf('grain://connect/callback') === 0) {
        if (openBtn) {
            if (isAndroid && intentUrl.indexOf('intent://connect/callback') === 0) {
                openBtn.setAttribute('href', intentUrl);
                if (fallbackLink) {
                    fallbackLink.setAttribute('href', grainUrl);
                    fallbackLink.classList.remove('hidden');
                }
            } else {
                openBtn.setAttribute('href', grainUrl);
            }
        }
        setTimeout(function() {
            root.setAttribute('data-auto-launched', '1');
            try {
                window.location.href = grainUrl;
            } catch {}
        }, 150);
    }

    if (copyBtn && codeEl) {
        copyBtn.addEventListener('click', function() {
            var codeText = String(codeEl.textContent || '').trim();
            if (!codeText) return;
            var markCopied = function() {
                if (!copyLabel) return;
                var prev = copyLabel.textContent;
                copyLabel.textContent = copiedLabel;
                setTimeout(function() {
                    if (copyLabel && prev) copyLabel.textContent = prev;
                }, 1500);
            };
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                navigator.clipboard.writeText(codeText).then(markCopied).catch(function() {});
            } else {
                try {
                    var ta = document.createElement('textarea');
                    ta.value = codeText;
                    ta.setAttribute('readonly', '');
                    ta.style.position = 'fixed';
                    ta.style.opacity = '0';
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    document.body.removeChild(ta);
                    markCopied();
                } catch {}
            }
        });
    }
})();
