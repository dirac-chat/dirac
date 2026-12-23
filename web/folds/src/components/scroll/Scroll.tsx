import React, { useLayoutEffect, useRef } from "react";
import classNames from "classnames";
import * as css from "./Scroll.css";
import { as } from "../as";

type Bars = { x: number; y: number };

// What was measured in this moment, by the classes: one measure does for all
// that appear together, which else lay the page out once each.
const measured = new Map<string, Bars>();

const barsOf = ($scroll: HTMLElement): Bars => {
  const known = measured.get($scroll.className);
  if (known) return known;
  const bars = {
    x: $scroll.offsetHeight - $scroll.clientHeight,
    y: $scroll.offsetWidth - $scroll.clientWidth,
  };
  // One that is not shown has no bars, whatever the others have.
  if ($scroll.offsetWidth > 0) {
    if (measured.size === 0) queueMicrotask(() => measured.clear());
    measured.set($scroll.className, bars);
  }
  return bars;
};

export const Scroll = as<"div", css.ScrollVariants>(
  (
    { as: AsScroll = "div", className, variant, visibility, hideTrack, size, direction, ...props },
    ref
  ) => {
    const scrollLocalRef = useRef<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
      if (scrollLocalRef.current) {
        const $scroll = scrollLocalRef.current;
        if (size === "0") {
          $scroll.setAttribute("data-x-scrollbar-width", "0");
          $scroll.setAttribute("data-y-scrollbar-width", "0");
        } else {
          const bars = barsOf($scroll);
          $scroll.setAttribute("data-x-scrollbar-width", `${bars.x}`);
          $scroll.setAttribute("data-y-scrollbar-width", `${bars.y}`);
        }
      }
    }, [size]);

    return (
      <AsScroll
        className={classNames(
          css.Scroll({
            variant,
            visibility,
            hideTrack,
            size,
            direction,
          }),
          className
        )}
        {...props}
        ref={(r) => {
          if (r) scrollLocalRef.current = r;
          if (ref) {
            if ("current" in ref) {
              const propRef: any = ref;
              propRef.current = r;
            }
            if (typeof ref === "function") {
              ref(r);
            }
          }
        }}
      />
    );
  }
);
