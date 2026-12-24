import React, { ImgHTMLAttributes, forwardRef } from 'react';
import classNames from 'classnames';
import * as css from './media.css';

/** Decoded apart from the page, so that a large picture does not hold up a scroll. */
export const Image = forwardRef<HTMLImageElement, ImgHTMLAttributes<HTMLImageElement>>(
  ({ className, alt, ...props }, ref) => (
    <img
      decoding="async"
      className={classNames(css.Image, props.onClick && css.Opens, className)}
      alt={alt}
      {...props}
      ref={ref}
    />
  )
);
