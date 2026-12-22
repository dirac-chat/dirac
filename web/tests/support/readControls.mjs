// Runs in the page, before the app. Holds, at the worker boundary, the
// backend's timeline updates for a room and the page's `timeline.markRead`
// requests, and lets a suite take the window's focus away and give it back,
// while the real app, backend and homeserver run on. Everything is reached
// through `window.readControls`.
export function installReadControls() {
  /** Timeline subscriptions by transport: subscription ID to room ID. */
  const subscriptions = new WeakMap();
  /** Rooms whose timeline updates are held, with what is held, in order. */
  const heldRooms = new Map();
  /** `timeline.markRead` requests waiting while reads are held. */
  let heldReads;
  let failing = 0;
  let failDelay = 50;
  let failMatrix;
  let heldMethods = ['timeline.markRead'];
  /** The page's own listener of each transport, to answer it. */
  const listeners = new WeakMap();
  const reads = [];
  /** The last unread state the page was given for each room. */
  const unread = new Map();
  const noteUnread = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 6) return;
    if (Array.isArray(value)) {
      value.forEach((entry) => noteUnread(entry, depth + 1));
      return;
    }
    if (typeof value.roomId === 'string' && value.unread && typeof value.unread === 'object') {
      const { messages, provisional, dot } = value.unread;
      unread.set(value.roomId, { messages, provisional, dot });
    }
    Object.values(value).forEach((entry) => noteUnread(entry, depth + 1));
  };
  let focused = true;
  /** Rooms whose unread state the page is told is a provisional nothing. */
  const unsettled = new Set();
  const pendingMarkers = new Map();
  const unsettle = (value, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 6) return;
    if (Array.isArray(value)) {
      value.forEach((entry) => unsettle(entry, depth + 1));
      return;
    }
    if (unsettled.has(value.roomId) && value.unread && typeof value.unread === 'object') {
      Object.assign(value.unread, {
        messages: 0,
        notifications: 0,
        mentions: 0,
        dot: false,
        activity: false,
        provisional: true,
      });
    }
    Object.values(value).forEach((entry) => unsettle(entry, depth + 1));
  };

  const deliverUntil = (roomId, marker) => {
    const held = heldRooms.get(roomId);
    if (!held) return;
    while (held.queue.length > 0) {
      const next = held.queue[0];
      if (marker !== undefined && JSON.stringify(next.data).includes(marker)) return;
      held.queue.shift();
      next.deliver();
    }
  };

  const controls = {
    /** Hold every timeline update for the room from now on. */
    holdTimeline: (roomId) => {
      if (!heldRooms.has(roomId)) heldRooms.set(roomId, { queue: [] });
    },
    /** Deliver the held updates that come before the first naming `marker`. */
    releaseUntil: (roomId, marker) => deliverUntil(roomId, marker),
    /** Deliver everything held for the room and stop holding it. */
    releaseTimeline: (roomId) => {
      deliverUntil(roomId, undefined);
      heldRooms.delete(roomId);
    },
    /** Whether a held update for the room names `marker`. */
    heldHas: (roomId, marker) =>
      (heldRooms.get(roomId)?.queue ?? []).some(({ data }) =>
        JSON.stringify(data).includes(marker)
      ),
    heldSnapshots: (roomId) =>
      (heldRooms.get(roomId)?.queue ?? []).filter(({ data }) => data.t === 'snap').length,
    /** Hold the page's reads of these kinds (`timeline.markRead` by default). */
    holdReads: (methods = ['timeline.markRead']) => {
      heldMethods = methods;
      heldReads ??= [];
    },
    /** Send the held reads at once, in one turn: those of `first` first. */
    releaseReads: (first) => {
      const waiting = heldReads ?? [];
      heldReads = undefined;
      const ordered = [
        ...waiting.filter(({ method }) => method === first),
        ...waiting.filter(({ method }) => method !== first),
      ];
      ordered.forEach(({ send }) => send());
    },
    heldReadMethods: () => (heldReads ?? []).map(({ method }) => method),
    heldReadCount: () => heldReads?.length ?? 0,
    /**
     * The next `count` page reads of a room fail, as a homeserver refusing
     * them, each answered after `delay` milliseconds, with the homeserver's
     * own answer (`matrix`) if any.
     */
    failReads: (count, delay = 50, matrix = undefined) => {
      failing = count;
      failDelay = delay;
      failMatrix = matrix;
    },
    /** The last unread state the page was given for the room. */
    unreadOf: (roomId) => unread.get(roomId),
    /** Every `timeline.markRead` and `room.markRead` the page sent. */
    reads: () => reads.slice(),
    /**
     * The page is told the room's count is a provisional nothing (what a
     * room shows before this run has counted it), until `settleUnread`; the
     * next update after that carries the real one.
     */
    unsettleUnread: (roomId) => {
      unsettled.add(roomId);
    },
    settleUnread: (roomId) => {
      unsettled.delete(roomId);
    },
    /** Substitute a provisional receipt until the next real room update. */
    pendingMarker: (roomId, receipt) => pendingMarkers.set(roomId, receipt),
    settleMarker: (roomId) => pendingMarkers.delete(roomId),
    /** The window loses or gets back the focus. */
    setFocus: (value) => {
      focused = value;
      window.dispatchEvent(new FocusEvent(value ? 'focus' : 'blur'));
      document.dispatchEvent(new FocusEvent(value ? 'focusin' : 'focusout'));
    },
  };
  Reflect.set(window, 'readControls', controls);
  const { hasFocus } = Document.prototype;
  Document.prototype.hasFocus = function hasFocusUnlessTaken() {
    return focused && hasFocus.call(this);
  };

  [Worker, MessagePort].forEach((transport) => {
    const handler = Object.getOwnPropertyDescriptor(transport.prototype, 'onmessage');
    Object.defineProperty(transport.prototype, 'onmessage', {
      ...handler,
      set(listener) {
        const wrapped =
          listener &&
          ((event) => {
            const down = event.data;
            if ((down?.t === 'snap' || down?.t === 'diff') && unsettled.size > 0) unsettle(down);
            if (down?.t === 'snap' || down?.t === 'diff') noteUnread(down);
            if (down?.t === 'snap' && pendingMarkers.has(down.data?.summary?.roomId)) {
              Object.assign(down.data, {
                fullyReadEventId: pendingMarkers.get(down.data.summary.roomId),
                fullyReadPending: true,
              });
            }
            if (down?.t === 'res') {
              const read = reads.find(({ id }) => id === down.id);
              if (read) read.answer = down.ok ? 'ok' : down.error?.message ?? 'failed';
            }
            const roomId =
              down?.t === 'snap' || down?.t === 'diff'
                ? subscriptions.get(this)?.get(down.sub)
                : undefined;
            const held = roomId === undefined ? undefined : heldRooms.get(roomId);
            if (!held) {
              listener.call(this, event);
              return;
            }
            held.queue.push({ data: down, deliver: () => listener.call(this, event) });
          });
        listeners.set(this, wrapped);
        handler.set.call(this, wrapped);
      },
    });

    const send = transport.prototype.postMessage;
    // eslint-disable-next-line no-param-reassign
    transport.prototype.postMessage = function postMessage(message, ...rest) {
      if (message?.t === 'sub' && message.stream === 'timeline') {
        if (!subscriptions.has(this)) subscriptions.set(this, new Map());
        subscriptions.get(this).set(message.id, message.params.roomId);
      }
      if (message?.t === 'req' && /^(room|timeline)\.markRead$/.test(message.method)) {
        reads.push({
          id: message.id,
          method: message.method,
          roomId: message.params.roomId,
          upTo: message.params.upTo,
        });
        if (failing > 0 && message.method === 'timeline.markRead') {
          failing -= 1;
          const answer = {
            t: 'res',
            id: message.id,
            ok: false,
            error: {
              code: failMatrix ? 'matrix' : 'unknown',
              message: 'refused for the test',
              matrix: failMatrix,
            },
          };
          setTimeout(
            () => listeners.get(this)?.call(this, new MessageEvent('message', { data: answer })),
            failDelay
          );
          return undefined;
        }
        if (heldReads && heldMethods.includes(message.method)) {
          heldReads.push({
            method: message.method,
            send: () => send.call(this, message, ...rest),
          });
          return undefined;
        }
      }
      return send.call(this, message, ...rest);
    };
  });
}
