// Serves the page with COOP/COEP headers on static hosts that do not let us set
// response headers, such as GitHub Pages. The first load registers the worker and
// reloads once; later loads start cross-origin isolated.
(function () {
  'use strict';

  if (typeof window === 'undefined') {
    self.addEventListener('install', () => {
      self.skipWaiting();
    });
    self.addEventListener('activate', (event) => {
      event.waitUntil(self.clients.claim());
    });
    self.addEventListener('fetch', (event) => {
      if (event.request.method !== 'GET') return;
      event.respondWith(
        fetch(event.request)
          .then((response) => {
            if (response.type === 'opaque' || response.type === 'error') return response;
            const headers = new Headers(response.headers);
            // fetch() gives us a decoded body. Drop the origin representation headers so the
            // browser does not try to decode or length-check it a second time.
            headers.delete('content-encoding');
            headers.delete('content-length');
            headers.set('Cross-Origin-Opener-Policy', 'same-origin');
            headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
            headers.set('Cross-Origin-Resource-Policy', 'same-origin');
            return new Response(response.body, {
              status: response.status,
              statusText: response.statusText,
              headers,
            });
          })
          .catch((error) => {
            console.error('[benilla-coi] fetch failed', error);
            return new Response('Network error', {
              status: 502,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            });
          }),
      );
    });
    return;
  }

  const reloadKey = 'benilla.coi.reload';
  let readyPromise = null;
  let failure = null;

  function getReloadFlag() {
    try {
      return sessionStorage.getItem(reloadKey);
    } catch (e) {
      return null;
    }
  }
  function setReloadFlag() {
    try {
      sessionStorage.setItem(reloadKey, '1');
    } catch (e) {}
  }
  function clearReloadFlag() {
    try {
      sessionStorage.removeItem(reloadKey);
    } catch (e) {}
  }

  function start() {
    if (readyPromise) return readyPromise;
    if (window.crossOriginIsolated) {
      clearReloadFlag();
      readyPromise = Promise.resolve(true);
      return readyPromise;
    }
    if (!window.isSecureContext || !('serviceWorker' in navigator)) {
      failure = 'Service workers are unavailable. Host this page over HTTPS.';
      readyPromise = Promise.resolve(false);
      return readyPromise;
    }

    readyPromise = new Promise((resolve) => {
      let done = false;
      const finish = (ok, reason) => {
        if (done) return;
        done = true;
        if (!ok && reason) failure = reason;
        resolve(ok);
      };
      const reloadOnce = () => {
        if (done) return;
        if (getReloadFlag() === '1') {
          finish(false, 'The isolation service worker did not make the page cross-origin isolated.');
          return;
        }
        setReloadFlag();
        window.location.reload();
      };
      const register = () =>
        navigator.serviceWorker.register('./coi-serviceworker.js', { scope: './' });
      register()
        .then(() => {
          if (navigator.serviceWorker.controller) {
            reloadOnce();
            return;
          }
          navigator.serviceWorker.addEventListener('controllerchange', () => reloadOnce(), {
            once: true,
          });
          navigator.serviceWorker.ready
            .then(() => {
              // clients.claim() normally fires controllerchange. Check once in case it did not.
              window.setTimeout(() => {
                if (!done && navigator.serviceWorker.controller) reloadOnce();
              }, 250);
            })
            .catch((error) =>
              finish(
                false,
                `Service worker failed: ${error && error.message ? error.message : error}`,
              ),
            );
          window.setTimeout(() => {
            if (!done) finish(false, 'Timed out waiting for the isolation service worker.');
          }, 15000);
        })
        .catch((error) => {
          finish(
            false,
            `Could not register the isolation service worker: ${error && error.message ? error.message : error}`,
          );
        });
    });
    return readyPromise;
  }

  window.benillaCoi = {
    ready: start,
    get error() {
      return failure;
    },
  };
})();
