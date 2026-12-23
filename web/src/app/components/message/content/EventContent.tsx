import { Box, Icon, IconSrc } from 'folds';
import React, { ReactNode } from 'react';
import { CompactLayout, ModernLayout } from '..';
import type { SettingValue } from '../../../state/preferences';

export type EventContentProps = {
  messageLayout: SettingValue<'messageLayout'>;
  time: ReactNode;
  iconSrc: IconSrc;
  content: ReactNode;
};
export function EventContent({ messageLayout, time, iconSrc, content }: EventContentProps) {
  const beforeJSX = (
    <Box gap="300" justifyContent="SpaceBetween" alignItems="Center" grow="Yes">
      {messageLayout === 'compact' && time}
      <Box
        grow={messageLayout === 'compact' ? undefined : 'Yes'}
        alignItems="Center"
        justifyContent="Center"
      >
        <Icon style={{ opacity: 0.6 }} size="50" src={iconSrc} />
      </Box>
    </Box>
  );

  const msgContentJSX = (
    <Box justifyContent="SpaceBetween" alignItems="Baseline" gap="200">
      {content}
      {messageLayout !== 'compact' && time}
    </Box>
  );

  if (messageLayout === 'compact') {
    return <CompactLayout before={beforeJSX}>{msgContentJSX}</CompactLayout>;
  }
  return <ModernLayout before={beforeJSX}>{msgContentJSX}</ModernLayout>;
}
