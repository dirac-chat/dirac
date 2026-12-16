import React from 'react';
import { useAtomValue } from 'jotai';
import { Box, Button, Icon, Icons, Text, config } from 'folds';

import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useEncUrlPreview, useEncUrlPreviewPromptDismissed } from '../../state/hooks/encUrlPreview';
import { mediaAutoLoadPromptOpenAtom } from '../../state/firstRunPrompts';
import { syncJoinPromptOpenAtom } from '../../state/syncAcrossDevices';
import { usePromptTurn } from '../../state/surfacesAbove';
import { fxTwitterAskerNote } from '../../components/url-preview/twitterUrl';

type EncUrlPreviewPromptProps = {
  /** Whether the room that is open is encrypted. */
  encrypted: boolean;
};

/**
 * One-time prompt asking whether to show link previews in encrypted rooms.
 *
 * `encUrlPreview` defaults off (a preview asks the homeserver to fetch the URL,
 * leaking it out of the E2E room), but that trade-off is too easy to miss —
 * users just see no previews and assume they're broken, and the setting resets
 * per account. Shown the first time an encrypted room is opened until the user
 * makes an explicit choice (here or in Settings → Messages). Mounted in the room
 * timeline; renders nothing for unencrypted rooms or once a choice exists.
 */
export function EncUrlPreviewPrompt({ encrypted }: EncUrlPreviewPromptProps) {
  const [{ decided }, choose] = useEncUrlPreview();
  // Dismissing the prompt (back / overlay tap) without choosing keeps the
  // account undecided so it can be asked again on the next launch, but stops
  // it re-popping every time the user switches between its encrypted rooms in
  // this tab. Another account is still asked.
  const [dismissed, dismiss] = useEncUrlPreviewPromptDismissed();
  // The launch-time media auto-load prompt and the sync join prompt are the
  // other first-run questions. Two of these stacked would be a wall of dialogs
  // on a fresh install whose first action is opening an encrypted room, so this
  // one yields to both; it raises itself as soon as they close.
  const mediaPromptOpen = useAtomValue(mediaAutoLoadPromptOpenAtom);
  const syncJoinPromptOpen = useAtomValue(syncJoinPromptOpenAtom);

  const open = usePromptTurn(
    encrypted && !decided && !dismissed && !mediaPromptOpen && !syncJoinPromptOpen
  );

  if (!open) return null;

  const fxTwitterNote = fxTwitterAskerNote();
  return (
    <DrawerOrModal
      open
      requestClose={dismiss}
      scope="enc-url-preview-prompt"
      modalSize="400"
      modalFlexHeight
    >
      <Box direction="Column" gap="400" style={{ padding: config.space.S400 }}>
        <Box gap="200" alignItems="Center">
          <Icon src={Icons.Link} size="400" />
          <Text size="H4">Show link previews here?</Text>
        </Box>
        <Text size="T300" priority="300">
          This room is end-to-end encrypted. Generating a link preview asks your homeserver to fetch
          the link, which reveals that URL to the server. Previews stay off unless you turn them on.
          You can change this anytime in Settings → Messages.
        </Text>
        {fxTwitterNote && (
          <Text size="T300" priority="300">
            {fxTwitterNote}
          </Text>
        )}
        <Box gap="200" justifyContent="End">
          <Button variant="Secondary" fill="Soft" radii="300" onClick={() => choose(false)}>
            <Text size="B400">Keep off</Text>
          </Button>
          <Button variant="Primary" radii="300" onClick={() => choose(true)}>
            <Text size="B400">Show previews</Text>
          </Button>
        </Box>
      </Box>
    </DrawerOrModal>
  );
}
