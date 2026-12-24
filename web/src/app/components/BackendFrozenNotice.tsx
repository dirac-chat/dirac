import React, { useEffect, useState } from 'react';
import { Box, Button, Icon, Icons, Text, color, config, toRem } from 'folds';
import type { BackendClient } from '../../backend/client';
import { useAppRestart } from '../state/appRestart';
import { carryOverAndReload } from '../state/updateCarry';

type BackendFrozenNoticeProps = {
  client: BackendClient;
};

/**
 * Once nothing reaches the backend any more (a newer version of Dirac took
 * it over and this tab cannot move to it, or a Dirac server was updated to
 * another version), says so above what the tab shows, which stays as it
 * was: rooms, messages and what was typed are not taken off the screen.
 * The reload it offers keeps the open room, drafts and the reading
 * position (`carryOverAndReload`).
 */
export function BackendFrozenNotice({ client }: BackendFrozenNoticeProps) {
  const [frozen, setFrozen] = useState(false);
  useEffect(() => client.onFrozen(() => setFrozen(true)), [client]);
  // After a restart of the desktop app the tab reloads by itself.
  const restart = useAppRestart();
  if (!frozen || restart) return null;
  return (
    <Box
      role="status"
      data-testid="backend-frozen-notice"
      alignItems="Center"
      gap="300"
      style={{
        position: 'fixed',
        top: `calc(var(--safe-area-top) + ${config.space.S200})`,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 1000,
        width: `min(calc(100vw - ${toRem(32)}), ${toRem(560)})`,
        padding: `${config.space.S200} ${config.space.S200} ${config.space.S200} ${config.space.S400}`,
        borderRadius: config.radii.R400,
        backgroundColor: color.Warning.Container,
        color: color.Warning.OnContainer,
        border: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
        boxShadow: config.shadow.E200,
      }}
    >
      <Icon size="200" src={Icons.Download} filled aria-hidden />
      <Box grow="Yes" direction="Column">
        <Text size="T300">
          <b>Dirac was updated.</b> Reload this tab to go on; the open room and what you typed are
          kept.
        </Text>
      </Box>
      <Button
        size="300"
        variant="Warning"
        fill="Solid"
        radii="300"
        onClick={() => carryOverAndReload()}
      >
        <Text size="B300">Reload</Text>
      </Button>
    </Box>
  );
}
