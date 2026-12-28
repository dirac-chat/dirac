import React, { ComponentProps, useState } from 'react';
import { Icon, IconButton, Icons, Input, config } from 'folds';
import { SECRET_FIELD } from '../../utils/dialogFocus';

type PasswordInputProps = Omit<ComponentProps<typeof Input>, 'type' | 'size'> & {
  size: '400' | '500';
};

/** Beside the button, which has room of its own around its icon. */
const ROOM_AT_THE_END = { '400': config.space.S200, '500': config.space.S300 };

/**
 * A field for a password, whose button shows what was typed. Shown, it is a
 * field for text like others, but nothing corrects a password in it.
 */
export function PasswordInput({ variant, size, after, style, ...props }: PasswordInputProps) {
  const [shown, setShown] = useState(false);
  return (
    <Input
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      {...props}
      {...SECRET_FIELD}
      type={shown ? 'text' : 'password'}
      size={size}
      variant={variant}
      style={{ paddingRight: ROOM_AT_THE_END[size], ...style }}
      after={
        <>
          {after}
          <IconButton
            type="button"
            size="300"
            radii="300"
            variant={shown ? 'Warning' : variant}
            aria-label={shown ? 'Hide password' : 'Show password'}
            onClick={() => setShown(!shown)}
          >
            <Icon
              size="100"
              src={shown ? Icons.Eye : Icons.EyeBlind}
              style={{ opacity: config.opacity.P300 }}
            />
          </IconButton>
        </>
      }
    />
  );
}
