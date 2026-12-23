import React, { ReactNode } from 'react';
import { Button, Icon, IconSrc, Spinner, Text } from 'folds';

type ActProps = {
  children: ReactNode;
  tone?: 'Primary' | 'Secondary' | 'Critical';
  icon?: IconSrc;
  busy?: boolean;
  submit?: boolean;
  className?: string;
  onClick?: () => void;
};

/** A button with words, on a card or in a small box: one height, corner and text size, whatever its color. */
export function Act({
  children,
  tone = 'Secondary',
  icon,
  busy = false,
  submit = false,
  className,
  onClick,
}: ActProps) {
  const fill = tone === 'Primary' ? 'Solid' : 'Soft';
  return (
    <Button
      type={submit ? 'submit' : 'button'}
      size="300"
      radii="400"
      variant={tone}
      fill={fill}
      className={className}
      before={
        busy ? (
          <Spinner size="100" variant={tone} fill={fill} />
        ) : (
          icon && <Icon size="100" src={icon} />
        )
      }
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={busy ? undefined : onClick}
    >
      <Text as="span" size="B300">
        {children}
      </Text>
    </Button>
  );
}
