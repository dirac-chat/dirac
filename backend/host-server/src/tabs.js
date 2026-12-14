// In a browser tab of the desktop app that came over HTTP while the app has
// HTTPS to offer (tabs.rs): asks quietly whether this browser takes the app's
// certificate and, if so, moves the tab there. A browser that does not says
// no to the question, shows nothing, and the tab stays.
//
// It runs in the page a tab opens at (`data-opening`), from which the tab
// goes to the app over HTTPS or else HTTP, and first in the app's page for a
// tab that came another way. Right after the system was told to trust the
// certificate (`data-opening="new"`), a browser that runs refuses it until it
// notices, so it is asked again until then.
(() => {
  const { to, opening } = document.currentScript.dataset;
  // How long the browser has: a Firefox that just started reads the system's
  // certificates before it answers.
  const WITHIN = opening ? 10_000 : 2000;
  const ASK_EVERY = 100;
  // Firefox reads them at its start alone: its no stands until the next one.
  const mayNotice = opening === 'new' && !/firefox/i.test(navigator.userAgent);
  // What this origin keeps is handed over once: from then on the settings
  // changed over there stand. It stays here, as another tab may be using it.
  const MOVED = 'dirac.movedToHttps';
  // A sign-in coming back from its homeserver goes on where it began.
  if (window.top !== window || window.location.search) return;

  // Messages this browser still has to hand to the app are in a database of
  // this origin (`web/src/app/state/outbox/journal.ts`): they go first.
  const sending = async () => {
    const name = 'dirac-submissions';
    if (!(await indexedDB.databases()).some((each) => each.name === name)) return false;
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains('submissions')) {
          db.close();
          resolve(false);
          return;
        }
        const count = db.transaction('submissions').objectStore('submissions').count();
        count.onsuccess = () => {
          db.close();
          resolve(count.result > 0);
        };
        count.onerror = () => {
          db.close();
          reject(count.error);
        };
      };
    });
  };

  const taken = async () => {
    const signal = AbortSignal.timeout(WITHIN);
    for (;;) {
      try {
        await fetch(`${to}/_dirac/secure`, {
          mode: 'no-cors',
          cache: 'no-store',
          credentials: 'omit',
          signal,
        });
        return;
      } catch (refused) {
        if (!mayNotice || signal.aborted) throw refused;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, ASK_EVERY);
      });
    }
  };

  const move = async () => {
    await taken();
    if (await sending()) return false;
    const kept = localStorage.getItem(MOVED) ? {} : { ...localStorage };
    const answer = await fetch('/_dirac/move', { method: 'POST', body: JSON.stringify(kept) });
    if (!answer.ok) return false;
    const address = await answer.text();
    localStorage.setItem(MOVED, '1');
    window.location.replace(address + window.location.hash);
    return true;
  };
  move()
    .catch(() => false)
    .then((moved) => {
      if (!moved && opening) window.location.replace('/');
    });
})();
