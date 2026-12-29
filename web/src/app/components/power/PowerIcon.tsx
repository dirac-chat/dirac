import React from 'react';
import { JUMBO_EMOJI_REG } from '../../utils/regex';
import * as css from './PowerIcon.css';
import { usePicturesHeld } from '../../state/hooks/picturesHeld';

type PowerIconProps = {
  size?: '50' | '100' | '200' | '300' | '400' | '500' | '600';
  /** From `powerTagIconSrc` alone, which lets no address of a stranger through. */
  iconSrc: string;
  /** The role's name, for a screen reader. Left out where the name is written beside it. */
  name?: string;
};

const HIDDEN = { 'aria-hidden': true } as const;

/** The icon of a role: an emoji, or a picture. None where that waits for a press. */
export function PowerIcon({ size = '400', iconSrc, name }: PowerIconProps) {
  const held = usePicturesHeld();
  const className = css.Face[size];
  if (JUMBO_EMOJI_REG.test(iconSrc)) {
    return (
      <span className={className} {...(name ? { role: 'img', 'aria-label': name } : HIDDEN)}>
        {iconSrc}
      </span>
    );
  }
  return held ? null : <img className={className} src={iconSrc} alt={name ?? ''} />;
}
