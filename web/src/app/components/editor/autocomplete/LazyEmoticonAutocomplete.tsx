import React, { Suspense } from 'react';
import type { EmoticonAutocompleteProps } from './EmoticonAutocomplete';
import { LazyPartBoundary, lazyPart } from '../../lazy-part';

const EmoticonAutocompleteImpl = lazyPart<EmoticonAutocompleteProps>(() =>
  import('./EmoticonAutocomplete').then((module) => module.EmoticonAutocomplete)
);

/**
 * Lazy-loaded `:shortcode` autocomplete popup (loads the emoji catalog chunk on
 * demand). If it cannot be loaded, it closes and says so; the composer stays.
 */
export function EmoticonAutocomplete(props: EmoticonAutocompleteProps) {
  const { requestClose } = props;
  return (
    <LazyPartBoundary label="Emoji suggestions" onFailed={requestClose}>
      <Suspense fallback={null}>
        <EmoticonAutocompleteImpl {...props} />
      </Suspense>
    </LazyPartBoundary>
  );
}
