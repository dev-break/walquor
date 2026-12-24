// Sends a first visit to the language of the browser. An address with a language is always respected,
// and so is a choice made in the menu. Nothing leaves the browser.
(() => {
  const key = 'walquor-language';
  addEventListener('click', (e) => {
    const link = e.target.closest?.('a[data-language]');
    if (!link) return;
    try {
      localStorage.setItem(key, link.dataset.language);
    } catch {}
  });
  const path = location.pathname;
  if (!('translated' in document.documentElement.dataset) || /^\/(ru|kk)(\/|$)/.test(path)) return;
  let wanted = null;
  try {
    wanted = localStorage.getItem(key);
  } catch {}
  wanted ??= navigator.languages
    ?.map((l) => l.toLowerCase().split('-')[0])
    .find((l) => ['en', 'ru', 'kk'].includes(l));
  if (wanted === 'ru' || wanted === 'kk')
    location.replace(`/${wanted}${path}${location.search}${location.hash}`);
})();
