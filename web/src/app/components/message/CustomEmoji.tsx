import React, { RefCallback, useState } from 'react';
import { TooltipProvider } from 'folds';
import { PackMedia, PackMediaProps } from '../PackMedia';
import { EmojiTooltip } from '../EmojiTooltip';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { HOVER_POINTER } from '../../utils/pointerInput';
import * as css from '../../styles/CustomHtml.css';
import { askForPicture, usePictureHeld } from '../../state/hooks/picturesHeld';

/** A custom emoji in a text: as high as the text's other emoji, whatever size its sender gave it. */
export function CustomEmoji({ title, alt, ...props }: PackMediaProps) {
  const showTooltip = useMediaQuery(HOVER_POINTER);
  const [touch, setTouch] = useState(false);
  const shortcode = (alt || title || '').replace(/^:|:$/g, '');
  const held = usePictureHeld(props.mxc);
  if (held) {
    return (
      <button
        type="button"
        className={css.EmojiName}
        aria-label={`Show the :${shortcode || 'emoji'}: emoji everywhere until you close Dirac`}
        title="Show this emoji everywhere until you close Dirac"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          askForPicture(props.mxc);
        }}
      >
        :{shortcode || 'emoji'}:
      </button>
    );
  }
  const renderEmoji = (ref?: RefCallback<HTMLSpanElement>) => (
    <span
      className={css.EmoticonBase}
      ref={ref}
      onTouchStart={() => setTouch(true)}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') {
          setTouch(false);
        }
      }}
    >
      <span className={css.Emoticon()}>
        <PackMedia
          {...props}
          width={undefined}
          height={undefined}
          interactive={false}
          alt={alt}
          title={undefined}
          className={css.EmoticonImg}
        />
      </span>
    </span>
  );

  return (
    <TooltipProvider
      position="Top"
      tooltip={
        showTooltip && !touch ? (
          <EmojiTooltip emoji={props.mxc}>
            :<b>{shortcode}</b>:
          </EmojiTooltip>
        ) : null
      }
    >
      {renderEmoji}
    </TooltipProvider>
  );
}
