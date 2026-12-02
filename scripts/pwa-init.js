(function () {
    var isNativeAndroid = window.AndroidBridge
        && typeof window.AndroidBridge.isAndroid === 'function'
        && window.AndroidBridge.isAndroid();
    if (!('serviceWorker' in navigator)) return;
    if (isNativeAndroid) {
        navigator.serviceWorker.getRegistrations().then(function (registrations) {
            if (!registrations.length) return;
            return Promise.all(registrations.map(function (reg) {
                var worker = reg.active || reg.waiting || reg.installing;
                var expected = new URL('./sw.js', window.location.href);
                var actual = worker && new URL(worker.scriptURL);
                return actual && actual.origin === expected.origin && actual.pathname === expected.pathname
                    && reg.scope === new URL('./', expected).href ? reg.unregister() : Promise.resolve(false);
            })).then(function (removed) {
                if (removed.some(Boolean)) window.location.reload();
            });
        }).catch(function () {});
        return;
    }

    var userApprovedUpdate = false;
    var activeWaitingWorker = null;

    function showUpdatePrompt(waitingWorker) {
        if (!waitingWorker || typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
        activeWaitingWorker = waitingWorker;
        var banner = document.getElementById('pwaUpdateBanner');
        var applyBtn = document.getElementById('pwaUpdateApplyBtn');
        var laterBtn = document.getElementById('pwaUpdateLaterBtn');
        if (!banner) return;
        banner.hidden = false;
        if (applyBtn && !applyBtn.dataset.bound) {
            applyBtn.dataset.bound = 'true';
            applyBtn.addEventListener('click', function () {
                banner.hidden = true;
                if (activeWaitingWorker && typeof activeWaitingWorker.postMessage === 'function') {
                    userApprovedUpdate = true;
                    activeWaitingWorker.postMessage({ type: 'CACHY_SKIP_WAITING' });
                }
            });
        }
        if (laterBtn && !laterBtn.dataset.bound) {
            laterBtn.dataset.bound = 'true';
            laterBtn.addEventListener('click', function () {
                banner.hidden = true;
            });
        }
    }

    function watchRegistration(reg) {
        if (!reg) return;
        if (reg.waiting && navigator.serviceWorker.controller) {
            showUpdatePrompt(reg.waiting);
        }
        if (typeof reg.addEventListener === 'function') {
            reg.addEventListener('updatefound', function () {
                var installing = reg.installing;
                if (!installing || typeof installing.addEventListener !== 'function') return;
                installing.addEventListener('statechange', function () {
                    if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                        showUpdatePrompt(reg.waiting || installing);
                    }
                });
            });
        }
    }

    // First installation leaves managed covers on nonblocking placeholder; refresh only cover URLs.
    // Only reload the page once when user explicitly approves an update activation.
    navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (!navigator.serviceWorker.controller) return;
        if (userApprovedUpdate) {
            userApprovedUpdate = false;
            if (typeof window.location?.reload === 'function') {
                window.location.reload();
                return;
            }
        }
        var endpoint = new URL('./php/api/cover.php', window.location.href);
        document.querySelectorAll('img[src]').forEach(function (img) {
            try {
                var url = new URL(img.getAttribute('src'), window.location.href);
                if (url.origin !== endpoint.origin || url.pathname !== endpoint.pathname) return;
                if (url.searchParams.has('cm_refresh')) return;
                url.searchParams.set('cm_refresh', '1');
                img.src = url.href;
            } catch (_) {}
        });
    });

    function registerWorker() {
        if (typeof navigator.serviceWorker.register !== 'function') return;
        navigator.serviceWorker.register('./sw.js?v=3.0.0-dev.7.57')
            .then(watchRegistration)
            .catch(function (err) {
                console.warn('[PWA] ServiceWorker registration failed:', err);
            });
    }

    function scheduleRegistration() {
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(registerWorker, { timeout: 1200 });
        } else {
            setTimeout(registerWorker, 0);
        }
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', scheduleRegistration, { once: true });
        } else {
            scheduleRegistration();
        }
    } else if (typeof window.addEventListener === 'function') {
        window.addEventListener('load', registerWorker);
    }
})();
