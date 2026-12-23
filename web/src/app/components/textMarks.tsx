// The marks in a text: what a notification matched and what a search found.
// The two may overlap, so they are first cut into pieces that do not.

import React, { ReactNode } from 'react';
import type { TextRange } from '../notifications/textHighlights';
import * as css from '../styles/CustomHtml.css';

/** A piece of a text with its marks. Pieces are in order and never overlap. */
export type TextMark = TextRange & { notified: boolean; found: boolean };

export const composeMarks = (notified: TextRange[], found: TextRange[]): TextMark[] => {
  if (notified.length === 0 && found.length === 0) return [];
  const edges: { at: number; notified: number; found: number }[] = [];
  notified.forEach(({ start, end }) => {
    edges.push({ at: start, notified: 1, found: 0 }, { at: end, notified: -1, found: 0 });
  });
  found.forEach(({ start, end }) => {
    edges.push({ at: start, notified: 0, found: 1 }, { at: end, notified: 0, found: -1 });
  });
  edges.sort((a, b) => a.at - b.at);
  const marks: TextMark[] = [];
  let open = { notified: 0, found: 0 };
  let start = 0;
  edges.forEach((edge) => {
    if (edge.at > start && (open.notified > 0 || open.found > 0)) {
      marks.push({ start, end: edge.at, notified: open.notified > 0, found: open.found > 0 });
    }
    start = edge.at;
    open = { notified: open.notified + edge.notified, found: open.found + edge.found };
  });
  return marks;
};

/** The marks that lie, wholly or in part, between two places. */
export const marksWithin = (marks: TextMark[], from: number, to: number): TextMark[] => {
  let low = 0;
  let high = marks.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (marks[middle].end > from) high = middle;
    else low = middle + 1;
  }
  let end = low;
  while (end < marks.length && marks[end].start < to) end += 1;
  return marks.slice(low, end);
};

/** Draws the text between two places with its marks; `render` draws each piece. */
export const markedText = (
  text: string,
  from: number,
  to: number,
  marks: TextMark[],
  render: (piece: string) => ReactNode = (piece) => piece
): ReactNode => {
  const children: ReactNode[] = [];
  const add = (start: number, end: number, mark?: TextMark) => {
    if (end <= start) return;
    let child = render(text.slice(start, end));
    if (mark?.found) child = <span className={css.highlightText}>{child}</span>;
    if (mark?.notified) child = <mark className={css.NotificationTextMatch}>{child}</mark>;
    children.push(<React.Fragment key={start}>{child}</React.Fragment>);
  };
  let at = from;
  marksWithin(marks, from, to).forEach((mark) => {
    const start = Math.max(mark.start, from);
    const end = Math.min(mark.end, to);
    add(at, start);
    add(start, end, mark);
    at = end;
  });
  add(at, to);
  return React.createElement(React.Fragment, null, ...children);
};
