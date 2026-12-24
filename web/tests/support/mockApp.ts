// A desktop app that a suite plays: what it tells its views, and what they
// ask it. Imported before anything of the client: `?view=` is `window`, `tab`
// or `questions` (the small window of the tray's questions), and the page is
// then one of those to the client.

type Told = { seq: number; questions: object[] };
type Call = { name: string; args: Record<string, unknown> };

const params = new URLSearchParams(window.location.search);
export const playedView = params.get('view') ?? 'window';
const tab = playedView === 'tab';

const heard = new Map<string, Set<(payload: unknown) => void>>();

const app = {
  calls: [] as Call[],
  told: { seq: 0, questions: [] } as Told,
  item: { label: 'Install Update 2.1.0…', enabled: true, version: '2.1.0' } as object | null,
  /** What the next answers to a question are; taken without one. */
  refuses: false,
  /** The build the app serves; `away` while it does not answer. */
  served: undefined as number | 'away' | undefined,
  /** The name this view gave itself. */
  view: tab ? undefined : playedView,
  /** Its answer to a tab that listens is an error, at which a browser gives up. */
  stopHearing: () => undefined as void,
  tell(event: string, payload: unknown) {
    heard.get(event)?.forEach((hear) => hear(payload));
  },
  /** Opens a question in this view, or says what it says now. */
  ask(question: object | undefined) {
    const seq = app.told.seq + 1;
    const views = [app.view];
    app.told = {
      seq,
      questions: question
        ? [
            {
              id: 1,
              rev: seq,
              views,
              answered: false,
              kind: 'plain',
              title: '',
              text: null,
              notes: null,
              yes: null,
              also: null,
              no: 'OK',
              progress: null,
              ...question,
            },
          ]
        : [],
    };
    app.tell('questions-changed', app.told);
    return seq;
  },
  called: (name: string) => app.calls.filter((call) => call.name === name).map(({ args }) => args),
};

const run = (name: string, args: Record<string, unknown> = {}): unknown => {
  app.calls.push({ name, args });
  switch (name) {
    case 'questions':
      return app.told;
    case 'question_answer':
      return !app.refuses;
    case 'updates_item':
      return app.item;
    case 'get_desktop_settings':
      return { callsDisabled: false, proxyUrl: null, activeProxyUrl: null };
    default:
      return null;
  }
};

if (tab) {
  const mark = document.createElement('meta');
  mark.name = 'dirac-host';
  mark.content = 'desktop';
  document.head.append(mark);
  const fetched = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : input,
      window.location.href
    );
    if (pathname.endsWith('/web-build.json')) {
      if (app.served === 'away') throw new TypeError('Failed to fetch');
      return new Response(JSON.stringify({ builtAt: app.served }), {
        headers: { 'content-type': 'application/json' },
      });
    }
    const name = /^\/_dirac\/app\/(.+)$/.exec(pathname)?.[1];
    if (!name) return fetched(input, init);
    const args = JSON.parse(String(init?.body ?? '{}'));
    return new Response(JSON.stringify(run(decodeURIComponent(name), args)));
  };
  window.EventSource = class extends EventTarget {
    static CLOSED = 2;

    readyState = 1;

    onopen?: () => void;

    onerror?: () => void;

    constructor(address: string) {
      super();
      app.view = new URL(address, window.location.href).searchParams.get('view') ?? undefined;
      const source = this as unknown as EventSource;
      [
        'questions-changed',
        'updates-changed',
        'update-installing',
        'desktop-settings-changed',
      ].forEach((event) => {
        const hear = (payload: unknown) =>
          source.onmessage?.({ data: JSON.stringify({ event, payload }) } as MessageEvent);
        heard.set(event, new Set([hear]));
      });
      app.stopHearing = () => {
        this.close();
        this.readyState = 2;
        this.onerror?.();
      };
      window.setTimeout(() => this.onopen?.());
    }

    // eslint-disable-next-line class-methods-use-this
    close() {
      heard.clear();
    }
  } as unknown as typeof EventSource;
} else {
  const callbacks = new Map<number, (event: object) => void>();
  Object.assign(window, {
    __TAURI_INTERNALS__: {
      metadata: {
        currentWindow: { label: playedView === 'questions' ? 'questions' : 'main' },
        currentWebview: { label: playedView === 'questions' ? 'questions' : 'main' },
      },
      transformCallback: (hear: (event: object) => void) => {
        callbacks.set(callbacks.size + 1, hear);
        return callbacks.size;
      },
      unregisterCallback: () => undefined,
      convertFileSrc: (path: string) => path,
      invoke: async (name: string, args: Record<string, unknown> = {}) => {
        if (name === 'plugin:event|listen') {
          const event = String(args.event);
          const hears = heard.get(event) ?? new Set();
          heard.set(event, hears);
          hears.add((payload) => callbacks.get(Number(args.handler))?.({ event, payload }));
          return args.handler;
        }
        return name.startsWith('plugin:event|') ? null : run(name, args);
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => undefined },
  });
}

declare global {
  interface Window {
    playedApp: typeof app;
  }
}
window.playedApp = app;
