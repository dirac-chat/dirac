import React from 'react';
import { Box, Icon, Icons, Text, color, config, toRem } from 'folds';
import { Act } from '../../components/act';
import { Announced } from '../../components/Announced';
import { useSilentCall } from '../../plugins/call/hooks';
import type { RunningControl } from '../../plugins/call/running';
import { resumesHeldCalls } from '../../host/ways';
import { resumeShellCall } from '../../utils/shellCall';

const WHY = {
  resumes:
    'No one here can see or hear you while this call is on hold. It may resume automatically. If you’re on another call, tapping Resume puts that call on hold.',
  waits:
    'No one here can see or hear you while this call is on hold. It resumes automatically when your phone call ends.',
};

/**
 * Above a call's buttons, or its bar (`short`), while a phone call holds the call, or iOS does not
 * say whether it takes it: no text here may count on another call. The system
 * decides when it goes on, also when the user asks for it here, where they can. It shows once it
 * is true: from when nothing of the user is sent any more.
 */
export function HeldNotice({ control, short }: { control: RunningControl; short?: boolean }) {
  const silent = useSilentCall(control);
  const resumes = resumesHeldCalls();
  return (
    <Announced>
      {silent && (
        <Box
          shrink="No"
          alignItems="Center"
          gap="300"
          data-testid="held-call"
          style={{ padding: `${config.space.S200} ${config.space.S400}` }}
        >
          <Box grow="Yes" gap="300" alignItems="Center" style={{ minWidth: 0 }}>
            <Icon
              src={Icons.Phone}
              size="100"
              filled
              style={{ color: color.Warning.Main, flexShrink: 0 }}
            />
            <Text size="T300" style={{ minWidth: 0, maxWidth: toRem(640) }}>
              {short ? 'Call on hold' : WHY[resumes ? 'resumes' : 'waits']}
            </Text>
          </Box>
          {resumes && (
            <Box shrink="No">
              <Act onClick={() => resumeShellCall().catch(() => undefined)}>Resume</Act>
            </Box>
          )}
        </Box>
      )}
    </Announced>
  );
}
