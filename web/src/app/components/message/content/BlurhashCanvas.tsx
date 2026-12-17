import React, { useEffect, useRef } from 'react';
import { decode } from 'blurhash';

type BlurhashCanvasProps = {
  hash: string;
  width?: number;
  height?: number;
  punch?: number;
  style?: React.CSSProperties;
};

export function BlurhashCanvas({
  hash,
  width = 32,
  height = 32,
  punch = 1,
  style,
}: BlurhashCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!ctx) return;
    const pixels = decode(hash, width, height, punch);
    const imageData = ctx.createImageData(width, height);
    imageData.data.set(pixels);
    ctx.putImageData(imageData, 0, 0);
  }, [hash, width, height, punch]);

  return <canvas ref={canvasRef} width={width} height={height} style={style} />;
}
