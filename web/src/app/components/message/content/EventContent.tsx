import React, { ReactNode } from 'react';
import { Box, Icon, IconSrc } from 'folds';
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
  const compact = messageLayout === 'compact';
  const Layout = compact ? CompactLayout : ModernLayout;
  const icon = <Icon size="50" src={iconSrc} style={{ opacity: 0.6 }} />;

  return (
    <Layout
      before={
        <Box
          grow="Yes"
          alignItems="Center"
          justifyContent={compact ? 'SpaceBetween' : 'Center'}
          gap="300"
        >
          {compact && time}
          {icon}
        </Box>
      }
    >
      <Box alignItems="Baseline" justifyContent="SpaceBetween" gap="200">
        {content}
        {!compact && time}
      </Box>
    </Layout>
  );
}
