// Runs in the page. Hold selected messages at the worker boundary while
// leaving the real app, homeserver and all other streams running.
export function installSwitchControls() {
  const queued = new Map();
  const holds = new Set();
  const readRequests = [];
  const sendRequests = [];
  let paintProbe;
  let history;
  Reflect.set(window, 'switchHold', (key) => holds.add(key));
  Reflect.set(window, 'switchPending', (key) => queued.has(key));
  Reflect.set(window, 'switchHeldCount', (key) => queued.get(key)?.length ?? 0);
  Reflect.set(window, 'switchRelease', (key) => {
    holds.delete(key);
    queued.get(key)?.forEach((send) => send());
    queued.delete(key);
  });
  Reflect.set(window, 'switchReadRequests', readRequests);
  Reflect.set(window, 'switchSendRequests', sendRequests);
  Reflect.set(window, 'switchWatchPaint', (text) => {
    const probe = { seen: false };
    paintProbe = probe;
    const take = () => {
      if (paintProbe !== probe) return;
      const scroll = document.querySelector('[data-testid="timeline"]');
      const held = document.querySelector('[data-testid="timeline-handoff"]:not(:empty)');
      const viewport = scroll?.getBoundingClientRect();
      probe.seen =
        !held &&
        !!viewport &&
        [...scroll.querySelectorAll('[data-item-id]')].some((row) => {
          if (!row.textContent?.includes(text)) return false;
          const bounds = row.getBoundingClientRect();
          return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
        });
      if (!probe.seen) requestAnimationFrame(take);
    };
    requestAnimationFrame(take);
  });
  Reflect.set(window, 'switchSplitHistory', (roomId, marker) => {
    history = { roomId, marker, snapshots: 0 };
  });
  Reflect.set(window, 'switchHistorySnapshots', () => history?.snapshots ?? 0);
  Reflect.set(window, 'switchHistoryHasUnread', () => history?.hasUnread ?? false);

  for (const transport of [Worker, MessagePort]) {
    const streams = new WeakMap();
    const handler = Object.getOwnPropertyDescriptor(transport.prototype, 'onmessage');
    Object.defineProperty(transport.prototype, 'onmessage', {
      ...handler,
      set(listener) {
        handler.set.call(
          this,
          listener &&
            ((event) => {
              const down = event.data;
              if (history && down?.t === 'snap' && down.data?.summary?.roomId === history.roomId) {
                const { unread } = down.data.summary;
                history.hasUnread =
                  down.data.fullyReadEventId === history.marker &&
                  !unread.provisional &&
                  (unread.dot || unread.messages > 0);
              }
              const split = streams.get(this)?.get(down?.sub);
              if (!split || (down?.t !== 'snap' && down?.t !== 'diff')) {
                listener.call(this, event);
                return;
              }
              const deliver = (data) => listener.call(this, new MessageEvent('message', { data }));
              if (split.following) {
                split.following.push(down);
                return;
              }
              if (split.snapshots > 0) {
                deliver({ ...down, seq: down.seq + 1 });
                return;
              }
              if (down.t !== 'snap' || !down.data.some((item) => item.eventId === split.marker)) {
                listener.call(this, event);
                return;
              }
              split.following = [];
              split.snapshots = 1;
              deliver({ ...down, data: down.data.filter((item) => item.eventId !== split.marker) });
              // Restore the missing history on a second delivery before the
              // unread decision. Later real diffs still use the full snapshot.
              setTimeout(() => {
                const following = split.following;
                split.following = undefined;
                split.snapshots = 2;
                deliver({ ...down, seq: down.seq + 1 });
                following.forEach((next) => deliver({ ...next, seq: next.seq + 1 }));
              }, 160);
            })
        );
      },
    });

    const send = transport.prototype.postMessage;
    transport.prototype.postMessage = function postMessage(message, ...rest) {
      const timeline = message?.t === 'sub' && message.stream === 'timeline';
      if (timeline && message.params.roomId === history?.roomId) {
        if (!streams.has(this)) streams.set(this, new Map());
        streams.get(this).set(message.id, history);
      }
      if (message?.t === 'req' && /^(room|timeline)\.markRead$/.test(message.method)) {
        readRequests.push({
          roomId: message.params.roomId,
          method: message.method,
          seen: paintProbe?.seen ?? false,
        });
      }
      if (message?.t === 'req' && /^timeline\.send/.test(message.method)) {
        sendRequests.push(message.params.roomId);
      }
      let key = message?.method;
      if (timeline) key = message.params.roomId;
      if (message?.t === 'sub' && message.stream === 'room') key = `room:${message.params.roomId}`;
      if (holds.has(key)) {
        if (!queued.has(key)) queued.set(key, []);
        queued.get(key).push(() => send.call(this, message, ...rest));
        return;
      }
      send.call(this, message, ...rest);
    };
  }
}
