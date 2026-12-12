// The page a tab arrives at over HTTPS (tabs.rs): puts what the tab's HTTP
// origin kept in its place here, where nothing is kept yet, and goes on to
// the app.
(() => {
  try {
    const kept = JSON.parse(document.getElementById('kept').textContent);
    Object.entries(kept).forEach(([key, value]) => {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    });
  } finally {
    window.location.replace(`/${window.location.hash}`);
  }
})();
