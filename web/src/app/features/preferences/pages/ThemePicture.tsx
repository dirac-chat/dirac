import React from 'react';
import * as css from './appearance.css';

const LOOKS = {
  light: {
    rail: '#E8E8E8',
    list: '#F7F7F7',
    page: '#FFFFFF',
    tile: '#D3D3D3',
    line: '#CFCFCF',
    text: '#8D8D8D',
    bar: '#EFEFEF',
  },
  dark: {
    rail: '#141414',
    list: '#1C1C1C',
    page: '#212121',
    tile: '#3D3D3D',
    line: '#404040',
    text: '#8E8E8E',
    bar: '#2B2B2B',
  },
};

function Look({ kind }: { kind: 'light' | 'dark' }) {
  const look = LOOKS[kind];
  return (
    <>
      <rect width="160" height="100" fill={look.page} />
      <rect width="16" height="100" fill={look.rail} />
      <rect x="16" width="38" height="100" fill={look.list} />
      {[8, 22, 36].map((y) => (
        <rect key={y} x="4" y={y} width="8" height="8" rx="2.5" fill={look.tile} />
      ))}
      {[12, 24, 36, 48].map((y, index) => (
        <rect
          key={y}
          x="21"
          y={y}
          width={[24, 28, 20, 25][index]}
          height="4"
          rx="2"
          fill={look.line}
        />
      ))}
      {[14, 38, 62].map((y, index) => (
        <g key={y}>
          <rect
            x="62"
            y={y}
            width="11"
            height="11"
            rx="3"
            fill={['#7FB2E5', '#E5A27F', '#9FD3A8'][index]}
          />
          <rect x="78" y={y} width={[22, 30, 18][index]} height="4" rx="2" fill={look.text} />
          <rect x="78" y={y + 7.5} width={[62, 48, 56][index]} height="4" rx="2" fill={look.line} />
        </g>
      ))}
      <rect x="62" y="84" width="90" height="9" rx="3" fill={look.bar} />
    </>
  );
}

/** The app in small, in one theme or, for the system's, in both. */
export function ThemePicture({ kind }: { kind: 'system' | 'light' | 'dark' }) {
  return (
    <svg
      className={css.TilePicture}
      viewBox="0 0 160 100"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden
    >
      <Look kind={kind === 'dark' ? 'dark' : 'light'} />
      {kind === 'system' && (
        <>
          <clipPath id="theme-half">
            <path d="M92 0H160V100H68z" />
          </clipPath>
          <g clipPath="url(#theme-half)">
            <Look kind="dark" />
          </g>
        </>
      )}
    </svg>
  );
}
