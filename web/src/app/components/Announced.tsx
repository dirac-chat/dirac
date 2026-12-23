import React, { HTMLAttributes } from 'react';

/**
 * A screen reader says what appears in it, once, when it is done with what it
 * was saying; `aria-busy` holds it back until the content is final. It has to
 * be there before its content, so it is rendered empty until then. It takes no
 * place of its own in the layout.
 */
export function Announced(props: Omit<HTMLAttributes<HTMLDivElement>, 'style'>) {
  return <div role="status" {...props} style={{ display: 'contents' }} />;
}
