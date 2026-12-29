import React, { Children, ComponentProps, useEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { Box, Icon, IconButton, Icons, Scroll, as, config } from 'folds';
import * as css from './UrlPreviewCard.css';

/** So near an end is at it: a zoomed page scrolls to fractions of a pixel. */
const AT_END_PX = 1;
/** Whoever is this near the end keeps to it as the last cards grow. */
const KEEPS_TO_END_PX = 2;
/** A press moves on by less than what is seen, so that some of it stays. */
const PART_OF_VIEW = 1 / 1.3;

type Ends = { back: boolean; forward: boolean };
const NEITHER: Ends = { back: false, forward: false };

const roomToScroll = (strip: HTMLElement) => strip.scrollWidth - strip.clientWidth;

/**
 * Tells at which ends of a strip there is more, and keeps whoever stands at its
 * end there while what is in it grows. What joins it moves nobody.
 */
const watchStrip = (strip: HTMLElement, row: HTMLElement, tell: (ends: Ends) => void) => {
  const widths = new Map<Element, number>();
  let lastRoom = 0;
  let frame = 0;

  const look = () => {
    const at = strip.scrollLeft;
    lastRoom = roomToScroll(strip);
    tell({ back: at > AT_END_PX, forward: lastRoom - at > AT_END_PX });
  };

  const sizes = new ResizeObserver((entries) => {
    const at = strip.scrollLeft;
    // One that was never scrolled stays at its start, also when all of it fitted.
    const stoodAtEnd = at > 0 && lastRoom - at <= KEEPS_TO_END_PX;
    let joined = false;
    let grew = false;
    entries.forEach(({ target, contentRect: { width } }) => {
      if (target === strip) return;
      const before = widths.get(target);
      widths.set(target, width);
      if (before === undefined) joined = true;
      else if (width > before) grew = true;
    });
    look();
    if (!stoodAtEnd || !grew || joined) return;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      // Unless they left it meanwhile.
      if (strip.scrollLeft < at) return;
      strip.scrollTo({ left: roomToScroll(strip), behavior: 'instant' });
    });
  });

  const follow = () => {
    const now = new Set<Element>(row.children);
    widths.forEach((_, card) => {
      if (now.has(card)) return;
      sizes.unobserve(card);
      widths.delete(card);
    });
    // Watching one that is watched already would report it anew.
    now.forEach((card) => {
      if (!widths.has(card)) sizes.observe(card);
    });
  };
  const cards = new MutationObserver(() => {
    follow();
    look();
  });

  sizes.observe(strip);
  follow();
  cards.observe(row, { childList: true });
  strip.addEventListener('scroll', look, { passive: true });
  return () => {
    cancelAnimationFrame(frame);
    sizes.disconnect();
    cards.disconnect();
    strip.removeEventListener('scroll', look);
  };
};

/** Fades out one end of the strip, and scrolls on there. */
function ScrollOn({ to, onScroll }: { to: 'Left' | 'Right'; onScroll: () => void }) {
  const back = to === 'Left';
  return (
    <>
      <div className={css.UrlPreviewHolderGradient({ position: to })} />
      <IconButton
        className={css.UrlPreviewHolderBtn({ position: to })}
        variant={back ? 'Secondary' : 'Primary'}
        size="300"
        radii="Pill"
        outlined
        aria-label={back ? 'Scroll Back' : 'Scroll Forward'}
        onClick={onScroll}
      >
        <Icon size="300" src={back ? Icons.ArrowLeft : Icons.ArrowRight} />
      </IconButton>
    </>
  );
}

export type PreviewStripProps = Omit<ComponentProps<typeof Box>, 'wrap'> & {
  /** In lines, instead of a strip that scrolls sideways. */
  wrap?: boolean;
};

/**
 * Cards beside each other: in a strip that scrolls sideways, in lines, or one
 * alone. The cards stand in the same elements in each form, so that none is
 * mounted anew when another one joins it.
 */
export const PreviewStrip = as<'div', PreviewStripProps>(
  ({ children, wrap = false, className, style, ...props }, ref) => {
    const stripRef = useRef<HTMLDivElement>(null);
    const rowRef = useRef<HTMLDivElement>(null);
    // None is drawn before the strip was measured.
    const [ends, setEnds] = useState(NEITHER);
    const alone = !wrap && Children.toArray(children).length <= 1;
    const scrolls = !wrap && !alone;

    useEffect(() => {
      const [strip, row] = [stripRef.current, rowRef.current];
      if (!scrolls || !strip || !row) return undefined;
      const stop = watchStrip(strip, row, (next) =>
        setEnds((last) => (last.back === next.back && last.forward === next.forward ? last : next))
      );
      return () => {
        stop();
        setEnds(NEITHER);
      };
    }, [scrolls]);

    const scrollOn = (direction: -1 | 1) => () => {
      const strip = stripRef.current;
      strip?.scrollBy({ left: direction * strip.clientWidth * PART_OF_VIEW, behavior: 'smooth' });
    };

    return (
      <Box
        alignItems="Center"
        {...props}
        ref={ref}
        className={classNames(alone && css.SingleUrlPreviewHolder, className)}
        style={{ position: 'relative', marginTop: config.space.S200, ...style }}
      >
        {scrolls && ends.back && <ScrollOn to="Left" onScroll={scrollOn(-1)} />}
        <Scroll
          ref={stripRef}
          direction="Horizontal"
          size="0"
          hideTrack
          // Nothing is cut off where nothing scrolls.
          style={scrolls ? undefined : { overflow: 'visible', minWidth: 0 }}
        >
          <Box
            ref={rowRef}
            gap="200"
            wrap={wrap ? 'Wrap' : undefined}
            alignItems={scrolls ? 'Center' : undefined}
            style={alone ? { display: 'block' } : undefined}
          >
            {children}
          </Box>
        </Scroll>
        {scrolls && ends.forward && <ScrollOn to="Right" onScroll={scrollOn(1)} />}
      </Box>
    );
  }
);
