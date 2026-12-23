import React from 'react';

const LINES =
  'M13 5h7a1 1 0 0 1 0 2h-7a1 1 0 0 1 0-2Zm0 4h4.5a1 1 0 0 1 0 2H13a1 1 0 0 1 0-2Zm0 5h7a1 1 0 0 1 0 2h-7a1 1 0 0 1 0-2Zm0 4h4.5a1 1 0 0 1 0 2H13a1 1 0 0 1 0-2Z';

/** Two rows, each a picture with two lines beside it: what the page looks like. */
export function BrowseRoomsIcon(filled?: boolean) {
  return (
    <>
      {[4, 13].map((y) =>
        filled ? (
          <rect key={y} x={3} y={y} width={7} height={7} rx={2} fill="currentColor" />
        ) : (
          <rect
            key={y}
            x={3.85}
            y={y + 0.85}
            width={5.3}
            height={5.3}
            rx={1.3}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.7}
          />
        )
      )}
      <path d={LINES} fill="currentColor" />
    </>
  );
}

/** The six dots by which something is taken hold of. */
export function GripIcon() {
  return (
    <>
      {[5, 12].map((x) =>
        [5, 12, 19].map((y) => (
          <circle key={`${x} ${y}`} cx={x} cy={y} r={1.7} fill="currentColor" />
        ))
      )}
    </>
  );
}
