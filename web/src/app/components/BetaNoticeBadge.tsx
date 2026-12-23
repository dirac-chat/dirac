import React from 'react';
import { Badge, Text, Tooltip, TooltipProvider, toRem } from 'folds';

const notice = (
  <Tooltip style={{ maxWidth: toRem(200) }}>
    <Text size="T200">
      <Text as="strong" size="L400" style={{ display: 'block' }}>
        Notice
      </Text>
      This feature is under testing and may change over time.
    </Text>
  </Tooltip>
);

/** Marks a feature as being tested; what that means is said beside it on demand. */
export function BetaNoticeBadge() {
  return (
    <TooltipProvider tooltip={notice} position="Right">
      {(anchorRef) => (
        <Badge size="500" variant="Primary" fill="Solid" radii="300" ref={anchorRef} tabIndex={0}>
          <Text as="span" size="L400">
            Beta
          </Text>
        </Badge>
      )}
    </TooltipProvider>
  );
}
