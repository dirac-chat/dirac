import React from 'react';

/** Loaded on first use by the error-boundaries harness, which can make its request fail. */
export function LazyPartTarget({ text }: { text: string }) {
  return <span>{text}</span>;
}
