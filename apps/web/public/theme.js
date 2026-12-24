// Runs before first paint so a saved theme never flashes. External file: the CSP forbids inline scripts.
(() => {
  var t = localStorage.getItem('walquor.theme');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
})();
