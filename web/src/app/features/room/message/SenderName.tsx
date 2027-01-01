import React from 'react';
import { Text } from 'folds';

/** The sender's name, in the color of the button around it. */
export function SenderName({ name }: { name: string }) {
  return (
    <Text as="span" truncate style={{ fontWeight: 550 }}>
      {name}
    </Text>
  );
}
