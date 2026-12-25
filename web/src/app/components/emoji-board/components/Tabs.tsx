import React from 'react';
import { Badge, Box, Text } from 'folds';
import { EmojiBoardTab } from '../types';

const TABS = [EmojiBoardTab.Sticker, EmojiBoardTab.Emoji];

type EmojiBoardTabsProps = { tab: EmojiBoardTab; onTabChange: (tab: EmojiBoardTab) => void };
export function EmojiBoardTabs({ tab, onTabChange }: EmojiBoardTabsProps) {
  return (
    <Box gap="100">
      {TABS.map((one) => (
        <Badge
          key={one}
          as="button"
          type="button"
          style={{ cursor: 'pointer' }}
          variant="Secondary"
          fill={one === tab ? 'Solid' : 'None'}
          size="500"
          radii="300"
          aria-pressed={one === tab}
          onClick={() => onTabChange(one)}
        >
          <Text as="span" size="L400">
            {one}
          </Text>
        </Badge>
      ))}
    </Box>
  );
}
