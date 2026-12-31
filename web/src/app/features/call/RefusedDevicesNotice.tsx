import React from 'react';
import { Box, Icon, Icons, Text, color, config, toRem } from 'folds';
import { Act } from '../../components/act';
import { Announced } from '../../components/Announced';
import { shellGivesDevices } from '../../host/ways';
import { useRefusedDevices } from '../../plugins/call/hooks';
import type { RunningControl } from '../../plugins/call/running';
import { refusedDevicesText } from './refusedDevicesText';

/**
 * Above a call's buttons: why the microphone or the camera went off by itself. The buttons
 * stay where they are as it comes and goes; the call's picture gives it the room.
 */
export function RefusedDevicesNotice({ control }: { control: RunningControl }) {
  const texts = refusedDevicesText(useRefusedDevices(control), shellGivesDevices());
  return (
    <Announced>
      {texts.length > 0 && (
        <Box
          shrink="No"
          alignItems="Center"
          gap="300"
          data-testid="refused-devices"
          style={{ padding: `${config.space.S200} ${config.space.S400}` }}
        >
          <Box grow="Yes" gap="300" alignItems="Center" style={{ minWidth: 0 }}>
            <Icon
              src={Icons.Warning}
              size="100"
              filled
              style={{ color: color.Warning.Main, flexShrink: 0 }}
            />
            <Box
              direction="Column"
              gap="100"
              style={{
                minWidth: 0,
                maxWidth: toRem(640),
                maxHeight: 'var(--call-notice, 30vh)',
                overflowY: 'auto',
              }}
            >
              {texts.map((text) => (
                <Text key={text} size="T300">
                  {text}
                </Text>
              ))}
            </Box>
          </Box>
          <Box shrink="No">
            <Act onClick={() => control.dismissRefusedDevices()}>Dismiss</Act>
          </Box>
        </Box>
      )}
    </Announced>
  );
}
