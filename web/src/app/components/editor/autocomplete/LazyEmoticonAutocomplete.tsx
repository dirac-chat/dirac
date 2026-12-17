import React, { Suspense, lazy } from 'react';
import type { EmoticonAutocompleteProps } from './EmoticonAutocomplete';

const EmoticonAutocompleteImpl = lazy(() =>
  import('./EmoticonAutocomplete').then((module) => ({ default: module.EmoticonAutocomplete }))
);

/** Lazy-loaded `:shortcode` autocomplete popup (loads the emoji catalog chunk on demand). */
export function EmoticonAutocomplete(props: EmoticonAutocompleteProps) {
  return (
    <Suspense fallback={null}>
      <EmoticonAutocompleteImpl {...props} />
    </Suspense>
  );
}
