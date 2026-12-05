// The screen capture probe's part in the main window of the macOS test build
// (see capture_probe.rs). It notes what each document of the page may do with
// the screen and how every request ends, and shows three buttons that ask for
// the screen from the page, from a frame made on the spot, and from the
// call's frame. Nothing it notes names an account, a room or a server.
(() => {
  if (window.top !== window || window.__diracCaptureProbe) return;
  window.__diracCaptureProbe = true;

  const note = (text) => {
    try {
      window.__TAURI_INTERNALS__.invoke('probe_note', { text }).catch(() => undefined);
    } catch {
      // The shell's bridge is not there yet; the line is lost.
    }
  };
  const errorName = (error) => (error && error.name) || String(error);

  /** Notes how each `getDisplayMedia` of `win` ends, under `source`. */
  const watch = (win, source) => {
    let mediaDevices;
    try {
      mediaDevices = win.navigator.mediaDevices;
    } catch (error) {
      note(`${source}: not reachable (${errorName(error)})`);
      return;
    }
    note(
      `${source}: secure context ${win.isSecureContext}, getDisplayMedia ${typeof mediaDevices?.getDisplayMedia}`
    );
    if (!mediaDevices || mediaDevices.__diracProbe) return;
    mediaDevices.__diracProbe = true;
    const asked = mediaDevices.getDisplayMedia;
    if (typeof asked !== 'function') return;
    mediaDevices.getDisplayMedia = function getDisplayMedia(...args) {
      note(`${source}: getDisplayMedia asked`);
      return asked.apply(this, args).then(
        (stream) => {
          const video = stream.getVideoTracks()[0];
          const surface = video?.getSettings?.().displaySurface ?? 'unknown surface';
          note(
            `${source}: granted (${stream
              .getTracks()
              .map((track) => track.kind)
              .join('+')}, ${surface})`
          );
          stream.getTracks().forEach((track) => {
            track.addEventListener('ended', () => note(`${source}: ${track.kind} track ended`));
          });
          return stream;
        },
        (error) => {
          note(`${source}: refused (${errorName(error)}: ${error?.message ?? ''})`);
          throw error;
        }
      );
    };
  };

  let frames = 0;
  const callFrame = () => document.querySelector('iframe[title="Call Embed"]');
  const watchFrame = (frame) => {
    if (frame.__diracProbe) return;
    frame.__diracProbe = true;
    frames += 1;
    const name = frame === callFrame() ? `call frame ${frames}` : `frame ${frames}`;
    note(`${name} added`);
    frame.addEventListener('load', () => {
      if (!frame.contentWindow) return;
      // After the app's own listener, which keeps a late grant from a call
      // that ended.
      setTimeout(() => watch(frame.contentWindow, name));
    });
    const gone = new MutationObserver(() => {
      if (frame.isConnected) return;
      gone.disconnect();
      note(`${name} removed`);
    });
    gone.observe(document.documentElement, { childList: true, subtree: true });
  };

  /** Asks `win` for the screen, as a page would; a grant is stopped at once. */
  const ask = (win, source) => {
    const mediaDevices = win?.navigator?.mediaDevices;
    if (typeof mediaDevices?.getDisplayMedia !== 'function') {
      note(`${source}: probe button: no getDisplayMedia here, capture impossible`);
      return;
    }
    note(`${source}: probe button pressed`);
    mediaDevices.getDisplayMedia({ video: true }).then(
      (stream) => {
        stream.getTracks().forEach((track) => track.stop());
        note(`${source}: probe button: its grant stopped at once`);
      },
      () => undefined
    );
  };

  const panel = () => {
    const box = document.createElement('div');
    box.setAttribute('data-capture-probe', '');
    box.style.cssText =
      'position:fixed;left:8px;bottom:8px;z-index:2147483647;display:flex;gap:6px;' +
      'padding:6px;border-radius:8px;background:rgba(120,20,20,.85);font:12px system-ui';
    const button = (label, action) => {
      const element = document.createElement('button');
      element.textContent = label;
      element.style.cssText = 'font:12px system-ui;padding:4px 8px;cursor:pointer';
      element.addEventListener('click', action);
      box.append(element);
    };
    button('Probe: screen from page', () => ask(window, 'the app page'));
    button('Probe: screen from new frame', () => {
      const frame = document.createElement('iframe');
      frame.setAttribute('allow', 'display-capture');
      frame.style.cssText = 'width:1px;height:1px;border:0;position:fixed;left:-10px';
      document.body.append(frame);
      watch(frame.contentWindow, 'a new frame');
      ask(frame.contentWindow, 'a new frame');
      setTimeout(() => frame.remove(), 90_000);
    });
    button('Probe: screen from call frame', () => {
      const frame = callFrame();
      if (!frame) {
        note('the call frame: probe button: there is no call frame now');
        return;
      }
      ask(frame.contentWindow, 'the call frame');
    });
    document.body.append(box);
  };

  const start = () => {
    watch(window, 'the app page');
    document.querySelectorAll('iframe').forEach(watchFrame);
    new MutationObserver((records) => {
      records.forEach((record) =>
        record.addedNodes.forEach((node) => {
          if (node instanceof HTMLIFrameElement) watchFrame(node);
          else if (node instanceof Element) node.querySelectorAll('iframe').forEach(watchFrame);
        })
      );
    }).observe(document.documentElement, { childList: true, subtree: true });
    panel();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
