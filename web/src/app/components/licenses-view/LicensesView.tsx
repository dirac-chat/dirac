import React, { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Icon, IconButton, Icons, Text } from 'folds';
import { FullScreenView } from '../FullScreenView';
import { PageHeader } from '../page';
import { openExternalUrl, ownPagesOpenInFrame } from '../../utils/desktop';

/**
 * The licenses of everything Dirac includes: a page of its own, built with the
 * client (`public/legal/licenses.html`, `licenses/plugin.mjs`).
 */
export const LICENSES_PATH = '/licenses.html';

/** What the page asks of the client that shows it (`public/legal/licenses.js`). */
type Request = { type?: unknown; close?: unknown; open?: unknown };

/** The page over the whole client, with the client's own title and way back. */
function LicensesView({ requestClose }: { requestClose: () => void }) {
  const frameRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    const hear = (event: MessageEvent<Request | null>) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== frameRef.current?.contentWindow) return;
      if (event.data?.type !== 'dirac-licenses') return;
      if (event.data.close === true) requestClose();
      const { open } = event.data;
      if (typeof open === 'string' && /^https?:\/\//.test(open)) {
        openExternalUrl(open).catch(() => undefined);
      }
    };
    window.addEventListener('message', hear);
    return () => window.removeEventListener('message', hear);
  }, [requestClose]);

  return (
    <FullScreenView label="Licenses" scope="licenses" requestClose={requestClose}>
      {/* The settings, which open this, hold the focus with a trap of their own
          and close at a click outside it; they leave both to a trap above. */}
      <FocusTrap
        focusTrapOptions={{
          initialFocus: false,
          allowOutsideClick: true,
          escapeDeactivates: false,
          fallbackFocus: () => frameRef.current as HTMLIFrameElement,
        }}
      >
        <Box grow="Yes" direction="Column">
          <PageHeader outlined={false}>
            <Box grow="Yes" alignItems="Center" gap="200">
              <Box grow="Yes">
                <Text size="H3" truncate>
                  Licenses
                </Text>
              </Box>
              <Box shrink="No">
                <IconButton onClick={requestClose} variant="Surface" aria-label="Close">
                  <Icon src={Icons.Cross} />
                </IconButton>
              </Box>
            </Box>
          </PageHeader>
          <iframe
            ref={frameRef}
            src={LICENSES_PATH}
            title="Licenses"
            // The trap leaves out a frame that does not say it can be reached.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            style={{ flexGrow: 1, width: '100%', border: 0 }}
          />
        </Box>
      </FocusTrap>
    </FullScreenView>
  );
}

/**
 * Opens the licenses from a click, in the way of the view the client runs in:
 * a browser gets a new tab, the apps a view over the client. Render `view`
 * beside what opens it:
 *
 *     const licenses = useLicenses();
 *     <Button onClick={licenses.open}>…</Button>
 *     {licenses.view}
 */
export const useLicenses = (): { open: () => void; view: ReactNode } => {
  const [shown, setShown] = useState(false);
  const close = useCallback(() => setShown(false), []);
  const open = useCallback(() => {
    if (ownPagesOpenInFrame()) setShown(true);
    else window.open(LICENSES_PATH, '_blank', 'noopener');
  }, []);
  return { open, view: shown ? <LicensesView requestClose={close} /> : null };
};
