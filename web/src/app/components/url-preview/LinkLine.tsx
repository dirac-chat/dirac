import React, { useCallback, useMemo } from 'react';
import { Text, color } from 'folds';
import { useMeasured } from '../../hooks/useMeasured';
import { ShownParts, shownParts } from './shownUrl';
import * as css from './UrlPreview.css';

const linkStyles = { color: color.Success.Main };
const APART = ' | ';

/** How wide words are in a line that does not break. */
const widthIn = (line: HTMLElement, words: string): number => {
  const probe = document.createElement('span');
  probe.className = css.LinkLineProbe;
  probe.textContent = words;
  line.append(probe);
  const { width } = probe.getBoundingClientRect();
  probe.remove();
  return width;
};

/** What a line shows: the site as it is cut, and how wide the name before it is at most. */
type Cut = { site: string; name?: number };
const sameCut = (one: Cut, other: Cut) => one.site === other.site && one.name === other.name;

/**
 * Cuts the name and the site for a line without room for both: the name first,
 * down to a quarter of the line, then the start of the site, as its end says
 * whose it is.
 */
const cutFor = (line: HTMLElement, name: string, { scheme, site, rest }: ShownParts): Cut => {
  const letters = Array.from(site);
  const siteFrom = (start: number) => (start ? `…${letters.slice(start).join('')}` : site);
  // With the sign the line ends with where the rest is cut.
  const width = (start: number) => widthIn(line, `${scheme}${siteFrom(start)}${rest ? '…' : ''}`);
  const room = line.clientWidth;
  const before = name ? widthIn(line, `${name}${APART}`) : 0;
  // The width of the line is rounded to whole pixels, those of words are not.
  if (before + width(0) <= room + 0.5) return { site };
  const forName = Math.min(before, Math.floor(Math.max(room / 4, room - width(0) - 1)));
  const fits = (start: number) => forName + width(start) < room;
  let [from, to] = [0, fits(0) ? 0 : letters.length - 1];
  while (from < to) {
    const middle = Math.floor((from + to) / 2);
    if (middle > 0 && fits(middle)) to = middle;
    else from = middle + 1;
  }
  return {
    site: siteFrom(from),
    name: name ? Math.max(0, forName - widthIn(line, APART)) : undefined,
  };
};

type LinkLineProps = {
  url: string;
  /** What the page calls its site. */
  siteName?: string;
};
/**
 * The line of a card that says where its link leads. Where it has no room for
 * the name and the whole site, both are cut, so that the end of the site shows.
 */
export function LinkLine({ url, siteName }: LinkLineProps) {
  const { scheme, site, rest } = useMemo(() => shownParts(url), [url]);
  const name = siteName?.replace(/\s+/g, ' ').trim() ?? '';
  const [cut, lineRef] = useMeasured(
    useCallback((line: HTMLElement) => cutFor(line, name, shownParts(url)), [name, url]),
    sameCut
  );
  return (
    <Text
      style={linkStyles}
      className={css.LinkLine}
      data-whole={`${name}${name && APART}${scheme}${site}${rest}`}
      truncate
      as="a"
      href={url}
      target="_blank"
      rel="noreferrer"
      size="T200"
      priority="300"
      ref={lineRef}
    >
      {name && (
        <>
          <span className={css.LinkLineName} style={{ maxWidth: cut?.name }}>
            {name}
          </span>
          {APART}
        </>
      )}
      {`${scheme}${cut?.site ?? site}${rest}`}
    </Text>
  );
}
