import React, { useLayoutEffect, useRef, useState } from 'react';
import { Text } from 'folds';
import Linkify from 'linkify-react';
import classNames from 'classnames';
import { LINKIFY_OPTS, scaleSystemEmoji } from '../../plugins/react-custom-html-parser';
import * as css from './explore.css';

// One observer for all: a list can show hundreds of topics.
const watched = new Map<Element, () => void>();
let observer: ResizeObserver | undefined;
const watchSize = (element: Element, changed: () => void) => {
  observer ??= new ResizeObserver((entries) =>
    entries.forEach(({ target }) => watched.get(target)?.())
  );
  watched.set(element, changed);
  observer.observe(element);
  return () => {
    watched.delete(element);
    observer?.unobserve(element);
  };
};

/**
 * A topic cut after `lines` lines. Where that leaves something out, "more"
 * opens the rest right there, with its links, and "less" closes it again.
 */
export function Topic({
  topic,
  of,
  lines,
  className,
}: {
  topic: string;
  /** Whose topic it is, for a screen reader. */
  of: string;
  lines: 1 | 2;
  className?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [cut, setCut] = useState(false);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    if (open || !box.current) return undefined;
    const measure = () => {
      const shown = text.current;
      const button = more.current;
      if (!shown || shown.clientWidth === 0) return;
      // As it is without the button, which takes some of the width itself.
      if (button) button.style.display = 'none';
      setCut(shown.scrollHeight > shown.clientHeight + 1);
      if (button) button.style.display = '';
    };
    measure();
    return watchSize(box.current, measure);
  }, [topic, lines, open]);

  return (
    <div ref={box} className={classNames(css.Topic, className)} data-topic>
      <Text
        as="span"
        size="T200"
        ref={text as React.Ref<never>}
        className={css.TopicText}
        data-cut={open ? undefined : lines}
      >
        {open ? (
          <Linkify options={LINKIFY_OPTS}>{scaleSystemEmoji(topic)}</Linkify>
        ) : (
          scaleSystemEmoji(topic)
        )}
      </Text>
      {(cut || open) && (
        <button
          ref={more}
          type="button"
          className={css.More}
          aria-expanded={open}
          aria-label={open ? `less of the topic of ${of}` : `more of the topic of ${of}`}
          onClick={() => setOpen(!open)}
        >
          <Text as="span" size="T200">
            {open ? 'less' : 'more'}
          </Text>
        </button>
      )}
    </div>
  );
}
