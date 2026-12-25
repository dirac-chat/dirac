import React from 'react';
import { Box, Button, color, config, Text } from 'folds';
import { useAtom } from 'jotai';
import { callRefusedAtom } from '../../state/callEmbed';
import { useCallEmbed } from '../../hooks/useCallEmbed';

/**
 * The Dirac server's call relay, which calls on it must go through, could not
 * be reached from this device: what is wrong, and what its owner can do.
 */
export function RelayUnreachableMessage({ port }: { port?: number }) {
  const udp = port ?? 3478;
  return (
    <Box data-testid="call-relay-unreachable" direction="Column" gap="200">
      <Text style={{ color: color.Critical.Main }} size="L400" align="Center">
        Dirac couldn’t reach the call relay.
      </Text>
      <Text size="T200" align="Center">
        The relay didn’t respond on UDP port {udp}. Ask the server administrator to publish {udp}
        /udp and allow it through the firewall. The administrator can also set
        DIRAC_SERVER_CALLS=direct, which exposes each device’s IP address to the call server.
      </Text>
    </Box>
  );
}

/**
 * In a room's chat, why the call the user asked for there is not running: it
 * was over by the time the answer reached it, the account is in a call in
 * another window, or the call could not reach the Dirac server's call relay
 * and ended. A call room says so in its call view.
 */
export function CallEndedNotice({ roomId }: { roomId: string }) {
  const callEmbed = useCallEmbed();
  const [refusal, setRefusal] = useAtom(callRefusedAtom);
  if (callEmbed || refusal?.roomId !== roomId || refusal.reason === 'replaced') return null;
  const dismiss = (
    <Button size="300" variant="Secondary" fill="Soft" onClick={() => setRefusal(undefined)}>
      <Text size="B300">Dismiss</Text>
    </Button>
  );
  if (refusal.reason === 'relay') {
    return (
      <Box
        data-testid="call-relay-notice"
        direction="Column"
        alignItems="Center"
        gap="200"
        style={{ padding: `${config.space.S200} ${config.space.S400}` }}
      >
        <RelayUnreachableMessage port={refusal.port} />
        {dismiss}
      </Box>
    );
  }
  return (
    <Box
      data-testid="call-ended-notice"
      alignItems="Center"
      justifyContent="Center"
      gap="300"
      style={{ padding: `${config.space.S200} ${config.space.S400}` }}
    >
      <Text style={{ color: color.Warning.Main }} size="L400">
        {refusal.reason === 'elsewhere'
          ? 'End the call in your other window before starting one here.'
          : 'This call has ended.'}
      </Text>
      {dismiss}
    </Box>
  );
}
