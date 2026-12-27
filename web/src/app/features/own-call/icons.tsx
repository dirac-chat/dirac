import React from 'react';

const LINE = {
  stroke: 'currentColor',
  strokeWidth: 2,
  fill: 'none',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

/** A camera with a turning arrow in it. */
export const flipCameraIcon = () => (
  <>
    <path
      d="M8 6l1.5-2h5L16 6h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z"
      {...LINE}
    />
    <path
      d="M8.8 11.6a3.4 3.4 0 0 1 6-1.2M15.2 13.4a3.4 3.4 0 0 1-6 1.2M15 8.6v2h-2M9 16.4v-2h2"
      {...LINE}
      strokeWidth={1.6}
    />
  </>
);
