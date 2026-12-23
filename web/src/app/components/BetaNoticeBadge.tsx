import React from 'react';
import { Badge, Box, Text, Tooltip, TooltipProvider, toRem } from 'folds';

/** Marks a feature as being tested; what that means is said beside it on demand. */
export function BetaNoticeBadge() {
  return (
    <TooltipProvider
      position="Right"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(200) }}>
          <Box direction="Column">
            <Text size="L400">Notice</Text>
            <Text size="T200">This feature is under testing and may change over time.</Text>
          </Box>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <Badge ref={triggerRef} tabIndex={0} size="500" variant="Primary" fill="Solid" radii="300">
          <Text as="span" size="L400">
            Beta
          </Text>
        </Badge>
      )}
    </TooltipProvider>
  );
}
