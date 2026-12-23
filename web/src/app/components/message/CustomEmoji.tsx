import React, { RefCallback, useState } from 'react';
import { TooltipProvider } from 'folds';
import { PackMedia, PackMediaProps } from '../PackMedia';
import { EmojiTooltip } from '../EmojiTooltip';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { HOVER_POINTER } from '../../utils/pointerInput';
import * as css from '../../styles/CustomHtml.css';

/** A custom emoji in a text: as high as the text's other emoji, whatever size its sender gave it. */
export function CustomEmoji({ title, alt, ...props }: PackMediaProps) {
  const showTooltip = useMediaQuery(HOVER_POINTER);
  const [touch, setTouch] = useState(false);
  const shortcode = (alt || title || '').replace(/^:|:$/g, '');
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
          <EmojiTooltip emoji={props.mxc} roomId={props.roomId}>
            :<b>{shortcode}</b>:
          </EmojiTooltip>
        ) : null
      }
    >
      {renderEmoji}
    </TooltipProvider>
  );
}
