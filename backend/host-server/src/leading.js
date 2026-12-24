// In the page over HTTP that says how to open Dirac (page.rs): goes to the
// tabs' address over HTTPS if this browser takes the app's certificate, as it
// may be let in there. A browser that does not stays at the page.
(() => {
  const { to } = document.currentScript.dataset;
  // As long as in tabs.js: a Firefox that just started reads the system's
  // certificates before it answers.
  fetch(`${to}/_dirac/secure`, {
    mode: 'no-cors',
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(10_000),
  }).then(
    () => window.location.replace(`${to}/${window.location.hash}`),
    () => undefined
  );
})();
