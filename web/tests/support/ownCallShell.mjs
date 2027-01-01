// A stand-in for the Android app around one of Dirac's own calls: its native
// part, which has the call, the pictures under the page, and the service that
// says of phone calls. A suite works it through `window.ownShell`.

/** Runs in the page before the app does. */
export const playOwnShell = () => {
  if (window !== window.top) return;
  const callbacks = new Map();
  const listeners = new Map();
  const shell = {
    /** Every start, everything asked since, and what the service was told. */
    starts: [],
    asked: [],
    told: [],
    /** What the page last said of its pictures, and how often. */
    placed: undefined,
    places: 0,
    /** How many pictures were begun: one that was let go is black until the next comes. */
    begun: 0,
    /** How often it said that there are none any more. */
    ends: 0,
    /** How each try goes until one is taken out: `{ code, message }`, or `'silent'`. */
    fails: [],
    call: undefined,
    state: undefined,
  };
  let call;
  let requests = 0;

  const trigger = (plugin, event, message) =>
    listeners.forEach((listener) => {
      if (listener.plugin !== plugin || listener.event !== event) return;
      callbacks.get(listener.id)?.({ index: listener.sent, message });
      listener.sent += 1;
    });

  const me = { id: '@robin:example.org|HERE', userId: '@robin:example.org', deviceId: 'HERE' };
  const person = (fields) => ({
    ...fields,
    own: false,
    microphone: true,
    camera: false,
    share: false,
    speaks: false,
    ...shell.set?.[fields.id],
  });
  /** Tells the page the call as it is, everybody included. */
  const tell = () => {
    const { state } = shell;
    if (!state) return;
    const { microphone, camera, sound } = state.chosen;
    const on = (what) => what && !state.held;
    Object.assign(state, {
      microphone: on(microphone && !state.refused.microphone),
      camera: on(camera && !state.refused.camera),
      sound: on(sound),
    });
    const people = state.people.map((one) =>
      one.own ? { ...one, microphone: state.microphone, camera: state.camera } : one
    );
    trigger('own-calls', 'state', { ...structuredClone(state), people, call: shell.call });
    // eslint-disable-next-line no-use-before-define
    paint();
  };
  shell.change = (fields) => {
    Object.assign(shell.state, fields);
    tell();
  };
  /** Who is in the call, whoever came first at the front; `me` is this device. */
  shell.people = (ids, fields = {}) =>
    shell.change({
      people: ids.map((id) => {
        const [userId, deviceId = 'LAPTOP'] = id.split('|');
        return id === 'me'
          ? { ...person(me), own: true, ...fields.me }
          : { ...person({ id: `${userId}|${deviceId}`, userId, deviceId }), ...fields[id] };
      }),
    });
  /** Changes some of what one of them does. */
  shell.does = (user, fields) =>
    shell.change({
      people: shell.state.people.map((one) =>
        one.userId === user || (user === 'me' && one.own) ? { ...one, ...fields } : one
      ),
    });
  shell.react = (user, emoji) =>
    trigger('own-calls', 'reaction', { call: shell.call, person: `${user}|LAPTOP`, emoji });
  shell.end = (code = '', message = '') => {
    shell.state = undefined;
    trigger('own-calls', 'ended', { call: shell.call, code, message });
  };
  shell.ask = (what) => {
    requests += 1;
    if (call) trigger('call', 'asked', { request: requests, call, what });
  };
  shell.phoneCall = (held) => {
    shell.holds = held;
    shell.ask(held ? 'hold' : 'resume');
  };

  const answers = {
    'plugin:own-calls|start': (args) => {
      const start = { ...args, begin: JSON.parse(args.begin) };
      shell.starts.push(start);
      shell.call = start.call;
      const { microphone, camera, sound, held } = start;
      shell.state = {
        held,
        chosen: { microphone, camera, sound },
        refused: {},
        joined: false,
        ringing: false,
        reconnecting: true,
        arrived: shell.arrived,
        front: true,
        people: [],
      };
      const fails = shell.fails.shift();
      setTimeout(() => {
        if (fails === 'silent') return;
        if (fails) shell.end(fails.code, fails.message);
        else {
          Object.assign(shell.state, { joined: true, reconnecting: false });
          shell.state.ringing = start.begin.ring === 'ring' && !shell.unsent;
          shell.people(shell.there ?? ['me'], shell.does0);
        }
      }, 30);
    },
    'plugin:own-calls|ask': (args) => {
      if (args.call !== shell.call) return;
      const asked = Object.fromEntries(Object.entries(args).filter(([name]) => name !== 'call'));
      shell.asked.push(asked);
      const { state } = shell;
      if (!state) return;
      const { what, on } = asked;
      if (what === 'microphone' || what === 'camera') {
        const { [what]: gone, ...refused } = state.refused;
        state.refused = refused;
        state.chosen[what] = on;
        if (what === 'microphone' && on) state.chosen.sound = true;
        if (on && shell.refuses?.[what]) state.refused[what] = shell.refuses[what];
      }
      if (what === 'sound') {
        state.chosen.sound = on;
        if (!on) state.chosen.microphone = false;
      }
      if (what === 'hold') state.held = on;
      if (what === 'flip') state.front = !state.front;
      if (what === 'hand') shell.does('me', { hand: on ? Date.now() : undefined });
      if (what === 'hear') {
        state.people = state.people.map((one) =>
          one.id === asked.person ? { ...one, muted: !on, volume: asked.volume } : one
        );
      }
      if (what === 'react') {
        trigger('own-calls', 'reaction', { call: shell.call, person: me.id, emoji: asked.emoji });
      }
      if (what === 'close') shell.state = undefined;
      else if (what === 'hangUp') {
        shell.state = undefined;
        if (!shell.hangs) setTimeout(() => shell.end(), 30);
      } else tell();
    },
    'plugin:call|set_call': ({ call: now }) => {
      shell.told.push(now);
      if (now.id === call) return;
      call = now.id;
      shell.ask(shell.holds ? 'hold' : 'resume');
    },
    'plugin:call|end_call': ({ id }) => {
      shell.told.push({ ended: id });
      if (id === call) call = undefined;
    },
    'plugin:call|outputs': () => ({
      outputs: [
        { id: 1, kind: 'earpiece', current: false },
        { id: 2, kind: 'speaker', current: true },
      ],
    }),
    'plugin:notifier|take_tap': () => ({}),
    'plugin:notifier|state': () => ({ permission: 'granted', enabled: true, blocked: [] }),
    'plugin:notifier|downgraded_pushes': () => ({ count: 0, times: [] }),
    'plugin:connectivity|is_metered': () => ({ metered: false }),
  };

  // The pictures: under everything the page paints, as the native ones are.
  let page;
  const layer = document.createElement('div');
  Object.assign(layer.style, { position: 'fixed', inset: 0, zIndex: -1, display: 'none' });
  const paint = () => {
    const { placed, state } = shell;
    layer.style.display = placed?.stage ? 'block' : 'none';
    if (!placed?.stage) return;
    const { x, y, w, h } = placed.stage;
    layer.style.clipPath = `inset(${y}px calc(100% - ${x + w}px) calc(100% - ${y + h}px) ${x}px)`;
    layer.style.background = placed.ground;
    const sends = (id) => {
      const from = id.slice(id.indexOf(':') + 1);
      const one = state?.people.find((who) => (id === 'me' ? who.own : who.id === from));
      if (id === 'me') return state?.camera;
      return id.startsWith('share:') ? one?.share : one?.camera;
    };
    const seen = placed.tiles.filter(
      ({ id }) => sends(id) || layer.querySelector(`[data-id="${id}"]`)
    );
    layer.replaceChildren(
      ...seen.map((tile) => {
        const had = layer.querySelector(`[data-id="${tile.id}"]`);
        const one = had ?? document.createElement('div');
        if (!had) shell.begun += 1;
        one.dataset.id = tile.id;
        Object.assign(one.style, {
          position: 'absolute',
          left: `${tile.x}px`,
          top: `${tile.y}px`,
          width: `${tile.w}px`,
          height: `${tile.h}px`,
          borderRadius: `${tile.radius}px`,
          background: tile.id.startsWith('share:') ? 'rgb(0, 0, 255)' : 'rgb(255, 0, 255)',
        });
        return one;
      })
    );
    const live = seen.map(({ id }) => id);
    if (JSON.stringify(live) === JSON.stringify(shell.live)) return;
    shell.live = live;
    page?.({ data: JSON.stringify({ live }) });
  };
  const bridge = {
    postMessage: (text) => {
      shell.placed = JSON.parse(text);
      shell.places += 1;
      if (!shell.placed.stage) {
        shell.live = undefined;
        shell.ends += 1;
      }
      if (!layer.isConnected) document.documentElement.append(layer);
      queueMicrotask(paint);
    },
    addEventListener: (_, listener) => {
      page = listener;
    },
    removeEventListener: () => {
      page = undefined;
    },
  };

  Object.assign(window, {
    ownShell: shell,
    __diracCallPictures: bridge,
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: (callback) => {
        callbacks.set(callbacks.size + 1, callback);
        return callbacks.size;
      },
      unregisterCallback: (id) => callbacks.delete(id),
      convertFileSrc: (path) => path,
      invoke: async (name, args) => {
        const [plugin, command] = name.replace('plugin:', '').split('|');
        if (command === 'register_listener' || command === 'registerListener') {
          const { event, handler } = args;
          listeners.set(handler.id, { id: handler.id, plugin, event, sent: 0 });
          return null;
        }
        if (command === 'remove_listener') {
          listeners.delete(args.channelId);
          return null;
        }
        return answers[name]?.(args) ?? null;
      },
    },
  });
};

/** What a suite does with it from outside. */
export class OwnShell {
  constructor(view) {
    this.page = view.page;
  }

  /** `does('people', ['me'])` */
  does(method, ...args) {
    return this.page.evaluate(({ name, given }) => window.ownShell[name](...given), {
      name: method,
      given: args,
    });
  }

  read(what) {
    return this.page.evaluate((name) => window.ownShell[name], what);
  }

  set(fields) {
    return this.page.evaluate((given) => {
      Object.assign(window.ownShell, given);
    }, fields);
  }

  /** What was asked of the call since the last time this was called. */
  async asked() {
    return this.page.evaluate(() => window.ownShell.asked.splice(0));
  }

  /** The colors the page shows at these points, pictures and all. */
  async colorsAt(points) {
    const shot = (await this.page.screenshot()).toString('base64');
    return this.page.evaluate(
      async ({ data, at }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const pen = canvas.getContext('2d');
        pen.drawImage(image, 0, 0);
        const scale = image.width / window.innerWidth;
        return at.map(([x, y]) =>
          Array.from(pen.getImageData(x * scale, y * scale, 1, 1).data.slice(0, 3)).join()
        );
      },
      { data: shot, at: points }
    );
  }
}
