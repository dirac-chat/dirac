import React, { ComponentProps, ReactNode } from 'react';
import { Chip, Icon, Icons, Text, config } from 'folds';
import { TouchReach } from '../../styles/TouchReach.css';

type RoomNavCategoryButtonProps = Omit<ComponentProps<typeof Chip>, 'before' | 'children'> & {
  closed: boolean;
  children: ReactNode;
};
/** The name of a section, which opens and closes it: all of the heading does. */
export function RoomNavCategoryButton({ closed, children, ...props }: RoomNavCategoryButtonProps) {
  const arrow = closed ? Icons.ChevronRight : Icons.ChevronBottom;
  return (
    <Chip
      type="button"
      variant="Background"
      radii="Pill"
      aria-expanded={!closed}
      {...props}
      className={TouchReach}
      style={{ flexGrow: 1 }}
      before={<Icon size="50" src={arrow} style={{ opacity: config.opacity.P400 }} />}
    >
      <Text as="span" size="O400" priority="300" truncate>
        {children}
      </Text>
    </Chip>
  );
}
