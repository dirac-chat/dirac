// The list of licenses (licenses.html), from licenses.json, which the web
// client's build writes (web/licenses/plugin.mjs). A browser shows the page in
// a tab of its own. In the apps, whose window has no tabs, the client shows it
// in a frame over itself (src/app/components/licenses-view), so that a call
// goes on; the frame asks the client to open links and to close it.
(() => {
  const root = document.documentElement;
  const framed = window.parent !== window;
  const toClient = (message) =>
    window.parent.postMessage({ type: 'dirac-licenses', ...message }, window.location.origin);

  // The theme: the client's own where it shows the page, else as index.html
  // finds it for the first paint.
  const showTheme = (dark) => {
    root.classList.toggle('dark-theme', dark);
    root.classList.toggle('light-theme', !dark);
  };
  const storedTheme = () => {
    const system = window.matchMedia('(prefers-color-scheme: dark)').matches;
    let settings;
    try {
      settings = JSON.parse(localStorage.getItem('settings'));
    } catch {
      // Without storage the system decides.
    }
    const follows = settings?.useSystemTheme !== false;
    const id = follows ? settings?.[system ? 'darkThemeId' : 'lightThemeId'] : settings.themeId;
    if (id === 'dark-theme' || id === 'butter-theme') return true;
    if (id === 'light-theme' || id === 'silver-theme') return false;
    return follows && system;
  };
  if (framed) {
    root.classList.add('framed');
    const client = window.parent.document.documentElement;
    const follow = () => showTheme(client.classList.contains('dark-theme'));
    follow();
    new MutationObserver(follow).observe(client, { attributes: true, attributeFilter: ['class'] });
  } else {
    showTheme(storedTheme());
  }

  const WHERE = {
    client: 'client',
    web: 'web client',
    desktop: 'desktop app',
    android: 'Android app',
    calls: 'calls (Element Call)',
  };

  const element = (tag, className, text) => {
    const made = document.createElement(tag);
    if (className) made.className = className;
    if (text !== undefined) made.textContent = text;
    return made;
  };

  /** What an opened entry shows; made when it is opened, since most never are. */
  const about = (entry, texts) => {
    const box = element('div', 'about');
    box.append(element('p', 'where', `In the ${entry.in.map((app) => WHERE[app]).join(', ')}`));
    if (entry.source) {
      const line = element('p');
      const link = element('a', '', entry.source);
      link.href = entry.source;
      line.append(link);
      box.append(line);
    }
    const remark = {
      repository: 'The package comes without its license text. This is from its repository.',
      standard:
        'The package comes without its license text. This is the standard text of the license it names.',
    }[entry.from];
    if (remark) box.append(element('p', '', remark));
    if (entry.texts.length === 0) {
      box.append(element('p', '', 'The package comes without its license text.'));
    }
    entry.texts.forEach((number) => box.append(element('pre', '', texts[number])));
    return box;
  };

  const item = (entry, texts) => {
    const line = element('li');
    const details = element('details');
    const summary = element('summary');
    summary.append(element('span', 'name', entry.name));
    if (entry.version) summary.append(' ', element('span', 'version', entry.version));
    summary.append(element('span', 'license', entry.license ?? 'No license named'));
    details.append(summary);
    details.addEventListener('toggle', () => {
      if (details.open && details.childElementCount === 1) details.append(about(entry, texts));
    });
    line.append(details);
    return line;
  };

  const start = () => {
    const [filter, count, again, list, partial] = [
      'filter',
      'count',
      'again',
      'list',
      'partial',
    ].map((id) => document.getElementById(id));

    const show = ({ packages, texts, partial: parts = [] }) => {
      const items = packages.map((entry) => ({
        words: `${entry.name}\n${entry.license ?? ''}`.toLowerCase(),
        line: item(entry, texts),
      }));
      const apply = () => {
        const wanted = filter.value.trim().toLowerCase();
        const found = items.filter(({ words }) => words.includes(wanted));
        list.replaceChildren(...found.map(({ line }) => line));
        count.textContent = wanted
          ? `${found.length} of ${items.length}`
          : `${items.length} entries`;
      };
      filter.addEventListener('input', apply);
      filter.disabled = false;
      partial.hidden = !parts.includes('android');
      apply();
    };

    const load = async () => {
      again.hidden = true;
      count.textContent = 'Loading';
      try {
        const answer = await fetch('/legal/licenses.json');
        if (!answer.ok) throw new Error(`answered ${answer.status}`);
        show(await answer.json());
      } catch {
        count.textContent = "The list couldn't be loaded.";
        again.hidden = false;
      }
    };
    again.addEventListener('click', load);
    load();

    document.addEventListener('click', (event) => {
      const link = event.target.closest?.('a[href]');
      if (!link || link.origin === window.location.origin) return;
      if (framed) {
        event.preventDefault();
        toClient({ open: link.href });
      } else if (window.__TAURI_INTERNALS__) {
        event.preventDefault();
        window.__TAURI_INTERNALS__
          .invoke('plugin:opener|open_url', { url: link.href })
          .catch(() => undefined);
      } else {
        link.target = '_blank';
        link.rel = 'noreferrer noopener';
      }
    });
    if (framed) {
      document.addEventListener('keydown', (event) => {
        // In a filter with text, Escape empties it first.
        if (event.key !== 'Escape' || (event.target === filter && filter.value)) return;
        event.preventDefault();
        toClient({ close: true });
      });
    }
  };
  document.addEventListener('DOMContentLoaded', start);
})();
