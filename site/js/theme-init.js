(function () {
  try {
    if (localStorage.getItem('memorydock-theme') === 'dark') {
      document.documentElement.dataset.theme = 'dark';
    }
  } catch (e) { /* ignore */ }
})();
