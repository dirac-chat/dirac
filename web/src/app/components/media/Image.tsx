import React, { ImgHTMLAttributes, forwardRef } from 'react';
import classNames from 'classnames';
import * as css from './media.css';

export const Image = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(
  ({ className, alt, decoding, ...props }, ref) => (
    <img
      className={classNames(css.Image, props.onClick && css.ClickableImage, className)}
      alt={alt}
      // Decoding off the main thread by default so a large timeline image
      // doesn't block paint/scroll while the browser decodes it; callers can
      // still override via an explicit `decoding` prop.
      decoding={decoding ?? 'async'}
      {...props}
      ref={ref}
    />
  )
);
