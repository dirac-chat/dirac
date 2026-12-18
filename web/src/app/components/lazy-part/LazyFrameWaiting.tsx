import React, { useEffect, useState } from 'react';
import { Box, Icon, IconButton, Icons, config } from 'folds';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { HISTORY_ARM_DELAY_MS } from '../../hooks/useSettingsBackNav';

/**
 * Back closes a full-screen frame while its content is not there to do it:
 * while the content's code loads, or after that load failed. The entry is
 * taken a short moment after the frame shows, as the settings take theirs, so
 * that a menu's own entry, given back as it closes, is not taken for a Back,
 * and so that a part whose code is already at hand never touches the history.
 * Once the content shows, this frame's entry is given back before the
 * content takes its own: one entry at a time, and one Back closes.
 */
export function useFrameBackClose(scope: string, onClose: () => void, enabled = true): void {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const id = window.setTimeout(() => setArmed(true), HISTORY_ARM_DELAY_MS);
    return () => window.clearTimeout(id);
  }, []);
  useModalHistoryClose(scope, onClose, enabled && armed);
}

type FrameBackCloseProps = {
  scope: string;
  onClose: () => void;
};

/** `useFrameBackClose` as an element, for a place that shows something else. */
export function FrameBackClose({ scope, onClose }: FrameBackCloseProps) {
  useFrameBackClose(scope, onClose);
  return null;
}

type LazyFrameWaitingProps = {
  /** The history scope of the wait; omit when the frame's opener handles Back. */
  historyScope?: string;
  requestClose: () => void;
};

/**
 * What a full-screen frame shows while its content's code loads: a way out,
 * where the content's own close control will be, and Back.
 */
export function LazyFrameWaiting({ historyScope, requestClose }: LazyFrameWaitingProps) {
  useFrameBackClose(historyScope ?? 'lazy-frame', requestClose, historyScope !== undefined);
  return (
    <Box
      shrink="No"
      justifyContent="End"
      style={{ padding: config.space.S200 }}
      data-lazy-frame-waiting=""
    >
      <IconButton onClick={requestClose} variant="Surface" aria-label="Close">
        <Icon src={Icons.Cross} />
      </IconButton>
    </Box>
  );
}
