/* Pre-paint theme & self-hosted font base path (external script for strict CSP). */
try {
  window.EXCALIDRAW_ASSET_PATH = new URL('./', document.baseURI).href;
  var ch = localStorage.getItem('ev.channel') || 'amber';
  if (['amber', 'phosphor', 'ice', 'blood'].indexOf(ch) !== -1) {
    document.documentElement.dataset.ch = ch;
  }
} catch (e) {}
