import React, { ComponentProps, ReactNode } from 'react';
import { Chip, Icon, Icons, Text } from 'folds';

type RoomNavCategoryButtonProps = Omit<ComponentProps<typeof Chip>, 'before' | 'children'> & {
  closed: boolean;
  children: ReactNode;
};
/** The name of a section, which opens and closes it. */
export function RoomNavCategoryButton({ closed, children, ...props }: RoomNavCategoryButtonProps) {
  return (
    <Chip
      type="button"
      variant="Background"
      radii="300"
      aria-expanded={!closed}
      {...props}
      style={{ minWidth: 0 }}
      before={<Icon size="50" src={closed ? Icons.ChevronRight : Icons.ChevronBottom} />}
    >
      <Text as="span" size="O400" priority="400" truncate>
        {children}
      </Text>
    </Chip>
  );
}
