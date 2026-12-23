/* eslint-disable no-use-before-define */
// Code with its colors, on the first frame that shows it.
//
// A text is drawn in blocks of some lines. Those that can be seen at first
// are drawn with their colors at once. The others stand there as plain text of
// the same size and get their colors before they come into view: in idle time
// the ones near it, and before the frame is painted the ones a jump has
// reached. Colors never change the size of anything.

import React, {
  ComponentProps,
  ReactNode,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useTextMarks } from '../../components/NotificationText';
import { TextMark, markedText, marksWithin } from '../../components/textMarks';
import { Block, ColoredCode, Kind, Part, colorCode } from './colored';
import { whenIdle } from './idle';
import './CodeText.css';

const CLASS_NAMES: Record<Kind, string> = {
  [Kind.Plain]: '',
  [Kind.Comment]: 'token comment',
  [Kind.Keyword]: 'token keyword',
  [Kind.String]: 'token string',
  [Kind.Number]: 'token number',
  [Kind.Function]: 'token function',
  [Kind.Type]: 'token type',
  [Kind.Constant]: 'token constant',
  [Kind.Variable]: 'token variable',
  [Kind.Property]: 'token property',
  [Kind.Tag]: 'token tag',
  [Kind.Regex]: 'token regex',
  [Kind.Meta]: 'token meta',
  [Kind.Inserted]: 'token inserted',
  [Kind.Deleted]: 'token deleted',
  [Kind.Heading]: 'token heading',
};

/** How much is colored while a block is drawn for the first time. */
const FIRST_LENGTH = 6000;
/** How long coloring may hold up a frame that a jump has led to. */
const FRAME_MS = 6;
/** How many blocks are colored ahead of what is seen, on each side. */
const AHEAD = 5;

const drawPart = (colored: ColoredCode, part: Part, allMarks: TextMark[]): ReactNode => {
  const { code } = colored;
  const marks = marksWithin(allMarks, part.from, part.to);
  const marked = marks.length > 0;
  if (!marked) {
    const before = colored.drawn.get(part) as ReactNode | undefined;
    if (before) return before;
  }
  const children: ReactNode[] = [];
  colored.tokens(part, (from, to, kind) => {
    const text = marked ? markedText(code, from, to, marks) : code.slice(from, to);
    if (kind === Kind.Plain)
      children.push(marked ? <React.Fragment key={from}>{text}</React.Fragment> : text);
    else {
      children.push(
        <span key={from} className={CLASS_NAMES[kind]}>
          {text}
        </span>
      );
    }
  });
  if (!marked) colored.drawn.set(part, children);
  return children;
};

/** Draws one part: with its colors and marks when it has been reached. */
type PartProps = {
  colored: ColoredCode;
  part: Part;
  marks: TextMark[];
  reached: boolean;
};
const PartText = memo((props: PartProps): ReactNode => {
  const { colored, part, marks, reached } = props;
  return reached ? drawPart(colored, part, marks) : colored.code.slice(part.from, part.to);
});

type BlockProps = {
  colored: ColoredCode;
  block: Block;
  marks: TextMark[];
  /** How many of its parts have their colors. */
  reached: number;
};
const BlockText = memo(({ colored, block, marks, reached }: BlockProps) => (
  <span className="code-block-lines">
    {block.parts.length === 1 ? (
      <PartText colored={colored} part={block.parts[0]} marks={marks} reached={reached > 0} />
    ) : (
      block.parts.map((part, i) => (
        <span key={part.from} className="code-line-part">
          <PartText colored={colored} part={part} marks={marks} reached={reached > i} />
        </span>
      ))
    )}
  </span>
));

/** How many parts of each block are colored when the text is first drawn. */
const firstReached = (colored: ColoredCode, marks: TextMark[], lines: number): number[] => {
  if (!colored.colorful && marks.length === 0)
    return colored.blocks.map(({ parts }) => parts.length);
  let seen = 0;
  let length = 0;
  return colored.blocks.map((block) => {
    let reached = 0;
    while (reached < block.parts.length && seen < lines && length < FIRST_LENGTH) {
      const { from, to } = block.parts[reached];
      length += to - from;
      reached += 1;
    }
    seen += block.lines;
    return reached;
  });
};

/** What of the page the element can be seen through: the window, cut by what scrolls. */
const seenThrough = (element: Element): { top: number; bottom: number } => {
  let top = 0;
  let bottom = window.innerHeight;
  for (let at = element.parentElement; at; at = at.parentElement) {
    // Whatever is shorter than its content cuts it off, or scrolls.
    if (at.scrollHeight > at.clientHeight + 1 && at.clientHeight > 0) {
      const rect = at.getBoundingClientRect();
      if (getComputedStyle(at).overflowY !== 'visible') {
        top = Math.max(top, rect.top);
        bottom = Math.min(bottom, rect.bottom);
      }
    }
  }
  return { top, bottom };
};

/** The first and last block in view, or undefined when none is. */
const blocksInView = (element: HTMLElement): [number, number] | undefined => {
  const { top, bottom } = seenThrough(element);
  const own = element.getBoundingClientRect();
  if (own.bottom < top || own.top > bottom || bottom <= top) return undefined;
  const blocks = element.children;
  /** The first block whose end lies below `y`. */
  const at = (y: number): number => {
    let low = 0;
    let high = blocks.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (blocks[middle].getBoundingClientRect().bottom > y) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  return [at(top), at(bottom)];
};

/** Whether a selection starts or ends in a block: drawing it anew would lose the selection. */
const holdsSelection = (block: Element | undefined): boolean => {
  const selection = document.getSelection();
  if (!block || !selection || selection.isCollapsed) return false;
  return block.contains(selection.anchorNode) || block.contains(selection.focusNode);
};

type CodeTextProps = Omit<ComponentProps<'code'>, 'children' | 'ref'> & {
  code: string;
  language?: string;
  /** How many lines can be seen at first, at most. */
  firstLines?: number;
  highlightRegex?: RegExp;
};

/** `<code>` with the colors of its language. Its text is `code`, unchanged. */
export function CodeText({
  code,
  language,
  firstLines = 24,
  highlightRegex,
  ...props
}: CodeTextProps) {
  const colored = useMemo(() => colorCode(code, language), [code, language]);
  const marks = useTextMarks(code, highlightRegex);
  const first = () => ({ colored, reached: firstReached(colored, marks, firstLines) });
  const [kept, setKept] = useState(first);
  // Another text (an edit): its own blocks, with colors at once like the first.
  let shown = kept;
  if (kept.colored !== colored) {
    shown = first();
    setKept(shown);
  }
  const { reached } = shown;
  const { blocks } = colored;
  const left = reached.some((count, i) => count < blocks[i].parts.length);

  const codeRef = useRef<HTMLElement>(null);
  const reachedRef = useRef(reached);
  useLayoutEffect(() => {
    reachedRef.current = reached;
  }, [reached]);

  useEffect(() => {
    const element = codeRef.current;
    if (!element || !left) return undefined;
    let stopIdle: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const color = (block: number, parts: number) => {
      const next = reachedRef.current.slice();
      next[block] = parts;
      reachedRef.current = next;
      flushSync(() => setKept({ colored, reached: next }));
    };
    const missing = (block: number, parts = Infinity): boolean =>
      block >= 0 &&
      block < blocks.length &&
      reachedRef.current[block] < Math.min(parts, blocks[block].parts.length);

    /** Colors one part near what is seen; false when all there have theirs. */
    const colorAhead = (): boolean => {
      const view = blocksInView(element);
      if (!view) return false;
      const [from, to] = view;
      let held = false;
      const open = (at: number): boolean => {
        if (!missing(at)) return false;
        const holds = holdsSelection(element.children[at]);
        held ||= holds;
        return !holds;
      };
      let next = -1;
      for (let at = from; at <= to && next < 0; at += 1) if (open(at)) next = at;
      for (let ahead = 1; ahead <= AHEAD && next < 0; ahead += 1) {
        if (open(to + ahead)) next = to + ahead;
        else if (open(from - ahead)) next = from - ahead;
      }
      if (next < 0) {
        // Once the selection has gone.
        if (held) retry = setTimeout(goOn, 500);
        return false;
      }
      const part = blocks[next].parts[reachedRef.current[next]];
      if (colored.within(part.to)) color(next, reachedRef.current[next] + 1);
      else colored.readSome();
      return true;
    };
    const goOn = () => {
      clearTimeout(retry);
      stopIdle ??= whenIdle(() => {
        const more = colorAhead();
        if (!more) stopIdle = undefined;
        return more;
      });
    };

    /** Colors what is in view before the frame is painted. */
    const look = () => {
      const view = blocksInView(element);
      if (!view) return;
      const until = performance.now() + FRAME_MS;
      const plain = [];
      for (let at = view[0]; at <= view[1]; at += 1) {
        if (missing(at, 1) && !holdsSelection(element.children[at])) plain.push(at);
      }
      plain.every((at) => {
        if (colored.within(blocks[at].parts[0].to)) color(at, 1);
        return performance.now() < until;
      });
      goOn();
    };

    const onScroll = ({ target }: Event) => {
      if (target instanceof Node && target.contains(element)) look();
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    // Told of its size at first and when it changes, before the frame is painted.
    const observer = new ResizeObserver(look);
    observer.observe(element.parentElement ?? element);
    // A folded block that unfolds changes the size of what it scrolls in.
    const scroller = element.closest('[data-code-scroll]');
    if (scroller) observer.observe(scroller);
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
      observer.disconnect();
      clearTimeout(retry);
      stopIdle?.();
    };
  }, [blocks, colored, left]);

  return (
    <code {...props} ref={codeRef}>
      {blocks.length === 1 && blocks[0].parts.length === 1 ? (
        <PartText
          colored={colored}
          part={blocks[0].parts[0]}
          marks={marks}
          reached={reached[0] > 0}
        />
      ) : (
        blocks.map((block, i) => (
          <BlockText
            key={block.from}
            colored={colored}
            block={block}
            marks={marks}
            reached={reached[i]}
          />
        ))
      )}
    </code>
  );
}
