import React from 'react';
import classNames from 'classnames';
import { ContainerColor as Role, as, toRem } from 'folds';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { ModernLayout } from '../layout';
import { LinePlaceholder } from './LinePlaceholder';
import { Widths, useLineWidths } from './lineWidth';
import * as css from './LinePlaceholder.css';

const NAME: Widths = [40, 100];
const WORDS: Widths = [80, 200];
const LINES = [NAME, WORDS, WORDS] as const;

/** The place of a message in the modern layout. */
export const DefaultPlaceholder = as<'div', { variant?: Role }>(
  ({ variant = 'SurfaceVariant', ...props }, ref) => {
    const [name, first, second] = useLineWidths(LINES);
    return (
      <ModernLayout
        {...props}
        ref={ref}
        before={<span className={classNames(ContainerColor({ variant }), css.Picture)} />}
      >
        <div className={css.Lines}>
          <div className={css.Head}>
            <LinePlaceholder variant={variant} style={{ maxWidth: name }} />
            <LinePlaceholder variant={variant} style={{ maxWidth: toRem(50) }} />
          </div>
          <div className={css.Beside}>
            <LinePlaceholder variant={variant} style={{ maxWidth: first }} />
            <LinePlaceholder variant={variant} style={{ maxWidth: second }} />
          </div>
        </div>
      </ModernLayout>
    );
  }
);
