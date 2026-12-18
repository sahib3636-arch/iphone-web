// Ensure cross-origin isolation via COOP/COEP service worker
export async function ensureIsolation() {
  if (globalThis.crossOriginIsolated) return true;
  if (!globalThis.isSecureContext) throw new Error('Open the site via HTTPS or localhost.');
  if (!('serviceWorker' in navigator)) throw new Error('Service worker not supported. Use a modern browser.');

  await navigator.serviceWorker.register(
    new URL('./coi-serviceworker.js', import.meta.url),
    { scope: './', updateViaCache: 'none' }
  );
  await navigator.serviceWorker.ready;

  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Service worker did not take control. Reload the page.')),
        15000
      );
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }

  const key = 'iphone-web-isolation-reload';
  if (sessionStorage.getItem(key) === location.href) {
    throw new Error('Failed to enable isolation. Open in a new tab and allow the service worker.');
  }
  sessionStorage.setItem(key, location.href);
  location.reload();
  return false;
}
