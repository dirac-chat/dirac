import React from 'react';
import classNames from 'classnames';
import { as } from 'folds';
import * as css from './UrlPreview.css';

export const UrlPreview = as<'div'>(({ as: AsUrlPreview = 'div', className, ...props }, ref) => (
  <AsUrlPreview className={classNames(css.UrlPreview, className)} {...props} ref={ref} />
));

export const UrlPreviewContent = as<'div'>(
  ({ as: AsUrlPreviewContent = 'div', className, ...props }, ref) => (
    <AsUrlPreviewContent
      className={classNames(css.UrlPreviewContent, className)}
      {...props}
      ref={ref}
    />
  )
);

/** The first lines of a text; `style` can show more of them. */
export const UrlPreviewDescription = as<'span'>(
  ({ as: AsUrlPreviewDescription = 'span', className, ...props }, ref) => (
    <AsUrlPreviewDescription
      className={classNames(css.UrlPreviewDescription, className)}
      {...props}
      ref={ref}
    />
  )
);
