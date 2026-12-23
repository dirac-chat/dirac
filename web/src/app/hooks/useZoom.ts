import { useState } from 'react';

/** In whole hundredths: steps there and back end where they began. */
const hundredths = (zoom: number): number => Math.round(zoom * 100) / 100;

export const useZoom = (step: number, min = 0.1, max = 5) => {
  const [zoom, setZoom] = useState<number>(1);

  const zoomIn = () => {
    setZoom((z) => {
      const newZ = hundredths(z + step);
      return newZ > max ? z : newZ;
    });
  };

  const zoomOut = () => {
    setZoom((z) => {
      const newZ = hundredths(z - step);
      return newZ < min ? z : newZ;
    });
  };

  return {
    zoom,
    setZoom,
    zoomIn,
    zoomOut,
  };
};
