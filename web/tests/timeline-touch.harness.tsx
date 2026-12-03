import React, { StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Provider } from 'jotai';
import { configClass, varsClass } from 'folds';
import 'folds/dist/style.css';
import { useSuppressClickAfterScroll } from '../src/app/hooks/useSuppressClickAfterScroll';
import { useLongPress } from '../src/app/hooks/useLongPress';
import { Reaction } from '../src/app/components/message/Reaction';
import { ImageContent } from '../src/app/components/message/content/ImageContent';
import { Image } from '../src/app/components/media/Image';
import { HiddenMediaProvider } from '../src/app/state/hooks/hiddenMedia';
import { makeHiddenMediaAtom } from '../src/app/state/hiddenMedia';
import { MobileActionMenu } from '../src/app/components/mobile-action-menu/MobileActionMenu';
import { makeMediaClient } from '../src/app/utils/media/mediaClient';
import { MockBackend, MockBackendProvider, exposeMockBackend } from './support/mockBackend';

document.body.classList.add(configClass, varsClass);
document.body.style.margin = '0';
const backend = new MockBackend({ account: '@touch:example.org' });
// The app's own media client, on this origin: the suite answers `/_matrix/`.
const media = makeMediaClient(window.location.origin, backend.account);
const hiddenMedia = makeHiddenMediaAtom(backend.account);
const root = createRoot(document.getElementById('root')!);
let counts: Record<string, number> = {};
const record = (name: string) => {
  counts[name] = (counts[name] ?? 0) + 1;
};
let mutate: (action: string) => void;
let generation = 0;
let portalMode = false;

function Row({ identity, disabled }: { identity: number; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const hold = useLongPress(
    () => {
      record('hold');
      if (portalMode) setOpen(true);
    },
    { identity, disabled }
  );
  return (
    <div
      id="row"
      onDoubleClick={() => record('reply')}
      onContextMenu={(event) => {
        if ((event.target as Element).closest('a, button, input, [contenteditable]')) return;
        event.preventDefault();
        record('menu');
      }}
      {...hold}
    >
      <div id="text" style={{ height: 65, background: '#ddd' }}>
        Hold this message
      </div>
      <div id="image-wrapper" style={{ width: 100, height: 100 }}>
        <ImageContent
          body="Touch image"
          url="mxc://test/image"
          mimeType="image/png"
          info={{ w: 100, h: 100, mimetype: 'image/png', size: 100 }}
          autoPlay
          onImageViewerRequest={() => record('image')}
          renderImage={(props) => (
            <Image {...props} id="image" style={{ width: 100, height: 100 }} />
          )}
          renderViewer={() => null}
        />
      </div>
      <Reaction
        id="reaction"
        reaction="👍"
        count={1}
        onInspect={() => record('inspect')}
        onClick={() => record('reaction')}
        onContextMenu={(event) => {
          event.preventDefault();
          record('reaction-menu');
        }}
      />
      <button id="avatar" type="button" onClick={() => record('avatar')}>
        Avatar
      </button>
      <a id="link" href="#link" onClick={() => record('link')}>
        <span id="link-child">Link</span>
      </a>
      <div contentEditable suppressContentEditableWarning id="editor">
        Editable
      </div>
      <div id="nested" style={{ overflow: 'auto', width: 160, height: 35 }}>
        <div style={{ width: 600 }}>Horizontal image group</div>
      </div>
      {open && (
        <MobileActionMenu
          open
          requestClose={() => {
            record('dismiss');
            setOpen(false);
          }}
        >
          <div style={{ padding: 50 }}>
            <button
              id="drawer-action"
              type="button"
              style={{ height: 48 }}
              onClick={() => record('drawer-action')}
            >
              Drawer action
            </button>
          </div>
        </MobileActionMenu>
      )}
    </div>
  );
}
function Harness() {
  const scroll = useRef<HTMLDivElement>(null);
  useSuppressClickAfterScroll(scroll);
  const [identity, setIdentity] = useState(0);
  const [visible, setVisible] = useState(true);
  const [disabled, setDisabled] = useState(false);
  mutate = (action) =>
    flushSync(() => {
      if (action === 'identity') setIdentity((value) => value + 1);
      if (action === 'remove') setVisible(false);
      if (action === 'disable') setDisabled(true);
    });
  return (
    <div id="timeline" ref={scroll} style={{ height: 440, overflow: 'auto', userSelect: 'none' }}>
      <div id="spacer" style={{ height: 20 }} />
      {visible && <Row identity={identity} disabled={disabled} />}
      <div style={{ height: 2000 }}>Older messages</div>
    </div>
  );
}
function reset() {
  generation += 1;
  counts = {};
  flushSync(() =>
    root.render(
      <StrictMode>
        <Provider>
          <MockBackendProvider backend={backend} media={media}>
            <HiddenMediaProvider value={hiddenMedia}>
              <Harness key={generation} />
            </HiddenMediaProvider>
          </MockBackendProvider>
        </Provider>
      </StrictMode>
    )
  );
}
exposeMockBackend(backend);
Object.assign(window, {
  timelineTests: {
    reset,
    counts: () => counts,
    mutate: (action: string) => mutate(action),
    portal: () => {
      portalMode = true;
    },
  },
});
reset();
