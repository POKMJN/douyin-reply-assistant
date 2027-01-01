(() => {
  try {
    const cached = localStorage.getItem('dra_theme_cache') || 'auto';
    const dark = cached === 'dark' || (cached === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  } catch {}
})();
