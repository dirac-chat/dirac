import React from 'react';
import { ContainerColor as Role, as, toRem } from 'folds';
import { CompactLayout } from '../layout';
import { LinePlaceholder } from './LinePlaceholder';
import { Widths, useLineWidths } from './lineWidth';

const NAME_AND_WORDS: readonly Widths[] = [
  [40, 100],
  [120, 500],
];

/** The place of a message in the compact layout. */
export const CompactPlaceholder = as<'div', { variant?: Role }>(({ variant, ...props }, ref) => {
  const [name, words] = useLineWidths(NAME_AND_WORDS);
  return (
    <CompactLayout
      {...props}
      ref={ref}
      before={
        <>
          <LinePlaceholder variant={variant} style={{ maxWidth: toRem(50) }} />
          <LinePlaceholder variant={variant} style={{ maxWidth: name }} />
        </>
      }
    >
      <LinePlaceholder variant={variant} style={{ maxWidth: words }} />
    </CompactLayout>
  );
});
