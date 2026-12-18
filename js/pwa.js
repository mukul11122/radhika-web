(() => {
  'use strict';
  if ('serviceWorker' in navigator)
    window.addEventListener('load', () =>
      navigator.serviceWorker
        .register('/sw.js', { scope: '/', updateViaCache: 'none' })
        .catch(() => {})
    );
  let installEvent = null;
  const standalone = () =>
    window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ios =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const stockButtons = document.querySelectorAll('[data-stock-install]');
  if (stockButtons.length) {
    const dialog = document.getElementById('stock-app-popup');
    const instructions = document.getElementById('stock-app-instructions');
    const confirm = document.getElementById('stock-app-confirm');
    const shareLink = document.getElementById('stock-app-link');
    const copyStatus = document.getElementById('stock-app-copy-status');
    const sessionKey = 'radhika-stock-install-shown';
    let offered = false;
    try { offered = sessionStorage.getItem(sessionKey) === '1'; } catch {}

    function showInstallOffer() {
      confirm.hidden = !installEvent;
      instructions.textContent = installEvent
        ? 'Open the Stock Directory quickly from your home screen or desktop.'
        : ios
          ? 'In Safari, tap Share, choose Add to Home Screen, then tap Add.'
          : 'Look for Install App or Add to Home Screen in your browser menu. If the app is already installed, use Open in app in the address bar or launch it from your device.';
      if (dialog.open) return;
      copyStatus.textContent = '';
      offered = true;
      try { sessionStorage.setItem(sessionKey, '1'); } catch {}
      dialog.showModal();
    }

    function offerOnce() {
      if (!offered && !standalone() && !document.querySelector('dialog[open], input:focus, textarea:focus, select:focus')) {
        showInstallOffer();
      }
    }

    for (const button of stockButtons) {
      button.hidden = standalone();
      button.addEventListener('click', showInstallOffer);
    }
    document.getElementById('stock-app-copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(shareLink.href);
        copyStatus.textContent = 'Install link copied.';
      } catch {
        copyStatus.textContent = 'Use your browser’s copy link option on the link above.';
      }
    };
    window.addEventListener('beforeinstallprompt', event => {
      event.preventDefault();
      installEvent = event;
      if (dialog.open) showInstallOffer();
      else offerOnce();
    });
    window.addEventListener('appinstalled', () => {
      installEvent = null;
      for (const button of stockButtons) button.hidden = true;
      if (dialog.open) dialog.close();
    });
    confirm.onclick = async () => {
      const event = installEvent;
      if (!event) return;
      installEvent = null;
      dialog.close();
      try {
        await event.prompt();
      } catch {
        showInstallOffer();
      }
    };
    if (ios) window.addEventListener('load', offerOnce, { once: true });
    if (!standalone() && new URLSearchParams(location.search).get('install') === '1') showInstallOffer();
    return;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pwa-install';
  button.textContent = 'Install App';
  button.hidden = true;
  document.body.append(button);
  const style = document.createElement('style');
  style.textContent =
    '.pwa-install{position:fixed;right:18px;bottom:18px;z-index:90;background:#1e4fd6;color:white;border:1px solid white;border-radius:10px;padding:12px 18px;font:600 14px system-ui,sans-serif;box-shadow:0 4px 20px #14318f30;cursor:pointer}.pwa-install[hidden]{display:none}.pwa-install:focus-visible{outline:3px solid #8caeff;outline-offset:3px}.pwa-help{margin:auto;max-width:420px;width:calc(100% - 32px);padding:28px;border:0;border-radius:16px;font:15px/1.7 system-ui,sans-serif;color:#243550}.pwa-help::backdrop{background:#12234380}.pwa-help button{padding:10px 16px;background:#1e4fd6;color:white;border:0;border-radius:7px}';
  document.head.append(style);
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvent = e;
    if (!standalone()) button.hidden = false;
  });
  window.addEventListener('appinstalled', () => {
    button.hidden = true;
    installEvent = null;
  });
  if (ios && !standalone()) button.hidden = false;
  button.onclick = async () => {
    if (installEvent) {
      await installEvent.prompt();
      const result = await installEvent.userChoice;
      installEvent = null;
      button.hidden = true;
      return;
    }
    if (ios) {
      const dialog = document.createElement('dialog');
      dialog.className = 'pwa-help';
      dialog.innerHTML =
        '<h2>Install Radhika Agencies</h2><p>In Safari, tap <strong>Share</strong>, then <strong>Add to Home Screen</strong> and tap <strong>Add</strong>.</p><button type="button">Close</button>';
      dialog.querySelector('button').onclick = () => {
        dialog.close();
        dialog.remove();
      };
      document.body.append(dialog);
      dialog.showModal();
    }
  };
})();
