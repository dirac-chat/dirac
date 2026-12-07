// Single sign-on that Add Account opened in a window of its own comes back
// here, with the login token the homeserver gave and the ID of the sign-on.
// The token leaves this address at once and goes to the tab that waits for
// that sign-on, over a channel of this origin alone; the window then closes.
// Nothing is stored.
(() => {
  const params = new URLSearchParams(window.location.search);
  const loginToken = params.get('loginToken');
  const attempt = params.get('attempt');
  window.history.replaceState(null, '', window.location.pathname);
  if (loginToken && attempt && 'BroadcastChannel' in window) {
    const channel = new BroadcastChannel('dirac-add-account-sso');
    channel.postMessage({ attempt, loginToken });
    channel.close();
  }
  window.close();
})();
