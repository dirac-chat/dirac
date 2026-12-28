import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, as, config } from 'folds';
import {
  getIntersectionObserverEntry,
  useIntersectionObserver,
} from '../../hooks/useIntersectionObserver';
import * as css from './UrlPreviewCard.css';

export type PreviewStripProps = Omit<React.ComponentProps<typeof Box>, 'wrap'> & {
  /** In lines, instead of a strip that scrolls sideways. */
  wrap?: boolean;
};

/** What stands beside each other below a message, with arrows where there is more. */
export const PreviewStrip = as<'div', PreviewStripProps>(({ children, wrap, ...props }, ref) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const backAnchorRef = useRef<HTMLDivElement>(null);
  const frontAnchorRef = useRef<HTMLDivElement>(null);
  const scrollMetricsRef = useRef({
    scrollLeft: 0,
    scrollWidth: 0,
    viewWidth: 0,
  });
  const followEndRafRef = useRef<number>(undefined);
  const [backVisible, setBackVisible] = useState(true);
  const [frontVisible, setFrontVisible] = useState(true);

  const syncScrollButtons = useCallback(() => {
    const scroll = scrollRef.current;
    if (!scroll) {
      scrollMetricsRef.current = {
        scrollLeft: 0,
        scrollWidth: 0,
        viewWidth: 0,
      };
      setBackVisible(true);
      setFrontVisible(true);
      return;
    }

    scrollMetricsRef.current = {
      scrollLeft: Math.round(scroll.scrollLeft),
      scrollWidth: Math.round(scroll.scrollWidth),
      viewWidth: Math.round(scroll.clientWidth),
    };

    const maxScrollLeft = scroll.scrollWidth - scroll.clientWidth;
    if (maxScrollLeft <= 1) {
      setBackVisible(true);
      setFrontVisible(true);
      return;
    }

    setBackVisible(scroll.scrollLeft <= 1);
    setFrontVisible(scroll.scrollLeft >= maxScrollLeft - 1);
  }, []);

  const intersectionObserver = useIntersectionObserver(
    useCallback(
      (entries) => {
        if (wrap) return;
        const backAnchor = backAnchorRef.current;
        const frontAnchor = frontAnchorRef.current;
        const backEntry = backAnchor && getIntersectionObserverEntry(backAnchor, entries);
        const frontEntry = frontAnchor && getIntersectionObserverEntry(frontAnchor, entries);
        if (backEntry) {
          setBackVisible(backEntry.isIntersecting);
        }
        if (frontEntry) {
          setFrontVisible(frontEntry.isIntersecting);
        }
      },
      [wrap]
    ),
    useCallback(
      () => ({
        root: wrap ? null : scrollRef.current,
        rootMargin: '10px',
      }),
      [wrap]
    )
  );

  useEffect(() => {
    if (wrap) return undefined;
    const backAnchor = backAnchorRef.current;
    const frontAnchor = frontAnchorRef.current;
    if (backAnchor) intersectionObserver.observe(backAnchor);
    if (frontAnchor) intersectionObserver.observe(frontAnchor);
    return () => {
      if (backAnchor) intersectionObserver.unobserve(backAnchor);
      if (frontAnchor) intersectionObserver.unobserve(frontAnchor);
    };
  }, [intersectionObserver, wrap]);

  useEffect(() => {
    if (wrap) {
      setBackVisible(true);
      setFrontVisible(true);
      return undefined;
    }

    syncScrollButtons();

    const scroll = scrollRef.current;
    if (!scroll) return undefined;

    scroll.addEventListener('scroll', syncScrollButtons, { passive: true });

    let mounted = false;
    const resizeObserver = new ResizeObserver(() => {
      const previousMetrics = scrollMetricsRef.current;
      syncScrollButtons();

      if (!mounted) {
        mounted = true;
        return;
      }

      const nextMetrics = scrollMetricsRef.current;
      const widthIncreased = nextMetrics.scrollWidth > previousMetrics.scrollWidth;
      const wasPinnedToEnd =
        previousMetrics.scrollWidth - previousMetrics.viewWidth - previousMetrics.scrollLeft <= 2;

      if (!widthIncreased || !wasPinnedToEnd) {
        return;
      }

      if (followEndRafRef.current !== undefined) {
        cancelAnimationFrame(followEndRafRef.current);
      }
      followEndRafRef.current = requestAnimationFrame(() => {
        followEndRafRef.current = undefined;
        scroll.scrollTo({
          left: Math.max(scroll.scrollWidth - scroll.clientWidth, 0),
          behavior: 'auto',
        });
        syncScrollButtons();
      });
    });
    resizeObserver.observe(scroll);
    if (scroll.firstElementChild instanceof Element) {
      resizeObserver.observe(scroll.firstElementChild);
    }

    return () => {
      scroll.removeEventListener('scroll', syncScrollButtons);
      resizeObserver.disconnect();
      if (followEndRafRef.current !== undefined) {
        cancelAnimationFrame(followEndRafRef.current);
        followEndRafRef.current = undefined;
      }
    };
  }, [wrap, syncScrollButtons, children]);

  const handleScrollBack = () => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const { offsetWidth, scrollLeft } = scroll;
    scroll.scrollTo({
      left: scrollLeft - offsetWidth / 1.3,
      behavior: 'smooth',
    });
  };
  const handleScrollFront = () => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const { offsetWidth, scrollLeft } = scroll;
    scroll.scrollTo({
      left: scrollLeft + offsetWidth / 1.3,
      behavior: 'smooth',
    });
  };

  if (wrap) {
    return (
      <Box
        direction="Column"
        {...props}
        ref={ref}
        style={{ marginTop: config.space.S200, position: 'relative' }}
      >
        <Box
          alignItems="Inherit"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: config.space.S200,
          }}
        >
          {children}
        </Box>
      </Box>
    );
  }

  // A lone preview doesn't need the carousel — rendering it in the horizontal
  // Scroll makes a card wider than the viewport overflow and pop the "next"
  // arrow (awful for the common single-link case). Render it as a plain,
  // width-constrained block; keep the carousel only when there's more than one.
  const single = React.Children.toArray(children).filter(React.isValidElement).length <= 1;

  return single ? (
    <Box
      direction="Column"
      className={css.SingleUrlPreviewHolder}
      {...props}
      ref={ref}
      style={{ marginTop: config.space.S200, position: 'relative' }}
    >
      {children}
    </Box>
  ) : (
    <Box
      direction="Column"
      {...props}
      ref={ref}
      style={{ marginTop: config.space.S200, position: 'relative' }}
    >
      <Scroll ref={scrollRef} direction="Horizontal" size="0" visibility="Hover" hideTrack>
        <Box shrink="No" alignItems="Center">
          <div ref={backAnchorRef} />
          {!backVisible && (
            <>
              <div className={css.UrlPreviewHolderGradient({ position: 'Left' })} />
              <IconButton
                className={css.UrlPreviewHolderBtn({ position: 'Left' })}
                variant="Secondary"
                radii="Pill"
                size="300"
                outlined
                onClick={handleScrollBack}
                aria-label="Scroll Back"
              >
                <Icon size="300" src={Icons.ArrowLeft} />
              </IconButton>
            </>
          )}
          <Box alignItems="Inherit" gap="200">
            {children}

            {!frontVisible && (
              <>
                <div className={css.UrlPreviewHolderGradient({ position: 'Right' })} />
                <IconButton
                  className={css.UrlPreviewHolderBtn({ position: 'Right' })}
                  variant="Primary"
                  radii="Pill"
                  size="300"
                  outlined
                  onClick={handleScrollFront}
                  aria-label="Scroll Forward"
                >
                  <Icon size="300" src={Icons.ArrowRight} />
                </IconButton>
              </>
            )}
            <div ref={frontAnchorRef} />
          </Box>
        </Box>
      </Scroll>
    </Box>
  );
});
