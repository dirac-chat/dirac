import React, { ReactNode } from 'react';
import { Box, Icon, IconSrc, config } from 'folds';
import { CompactLayout, ModernLayout } from '../layout';
import type { SettingValue } from '../../../state/preferences';

type EventContentProps = {
  messageLayout: SettingValue<'messageLayout'>;
  time: ReactNode;
  iconSrc: IconSrc;
  content: ReactNode;
};

/** A line that tells of something that happened in the room. */
export function EventContent({ messageLayout, time, iconSrc, content }: EventContentProps) {
  const icon = <Icon size="100" src={iconSrc} style={{ opacity: config.opacity.P300 }} />;

  if (messageLayout === 'compact') {
    return (
      <CompactLayout
        before={
          <Box grow="Yes" alignItems="Center" justifyContent="SpaceBetween" gap="200">
            {time}
            {icon}
          </Box>
        }
      >
        {content}
      </CompactLayout>
    );
  }
  return (
    <ModernLayout
      before={
        <Box grow="Yes" alignItems="Center" justifyContent="Center">
          {icon}
        </Box>
      }
    >
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        {content}
        {time}
      </Box>
    </ModernLayout>
  );
}
