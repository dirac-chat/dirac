import React, { ReactNode, useEffect, useLayoutEffect, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Badge,
  Box,
  Icon,
  IconButton,
  IconSrc,
  Icons,
  Line,
  Menu,
  RectCords,
  Scroll,
  Text,
  Tooltip,
  TooltipProvider,
} from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import { Range } from 'slate';
import { ReactEditor, useSlate } from 'slate-react';
import { useSetting } from '../../state/preferences';
import { takeEscape } from '../../utils/escapeTaken';
import { KeySymbol } from '../../utils/key-symbol';
import { belongsToComposing, stopPropagation } from '../../utils/keyboard';
import { modKeyLabel } from '../../utils/modKey';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { PopOut } from '../popout';
import { LineKind, selectedHeading, selectedKinds, switchLine, turnLineInto } from './blocks';
import { dropFormats, formatsOn, switchFormat } from './formats';
import type { HeadingLevel } from './slate';
import { BlockType, MarkType } from './types';
import * as css from './Editor.css';

type Tool<Kind> = { kind: Kind; name: string; icon: IconSrc; key: string };

const FORMATS: Tool<MarkType>[] = [
  { kind: MarkType.Bold, name: 'Bold', icon: Icons.Bold, key: 'B' },
  { kind: MarkType.Italic, name: 'Italic', icon: Icons.Italic, key: 'I' },
  { kind: MarkType.Underline, name: 'Underline', icon: Icons.Underline, key: 'U' },
  { kind: MarkType.StrikeThrough, name: 'Strike Through', icon: Icons.Strike, key: 'S' },
  { kind: MarkType.Code, name: 'Inline Code', icon: Icons.Code, key: '[' },
  { kind: MarkType.Spoiler, name: 'Spoiler', icon: Icons.EyeBlind, key: 'H' },
];
const BLOCKS: Tool<LineKind>[] = [
  { kind: BlockType.BlockQuote, name: 'Block Quote', icon: Icons.BlockQuote, key: "'" },
  { kind: BlockType.CodeBlock, name: 'Block Code', icon: Icons.BlockCode, key: ';' },
  { kind: BlockType.OrderedList, name: 'Ordered List', icon: Icons.OrderList, key: '7' },
  { kind: BlockType.UnorderedList, name: 'Unordered List', icon: Icons.UnorderList, key: '8' },
];
const HEADINGS: Tool<HeadingLevel>[] = [
  { kind: 1, name: 'Heading 1', icon: Icons.Heading1, key: '1' },
  { kind: 2, name: 'Heading 2', icon: Icons.Heading2, key: '2' },
  { kind: 3, name: 'Heading 3', icon: Icons.Heading3, key: '3' },
];

const withMod = (key: string): string => `${modKeyLabel()} + ${key}`;

type TippedProps = {
  tip: string;
  /** The keys that do the same. */
  keys?: string;
  align?: 'Center' | 'End';
  children: (ref: React.RefCallback<HTMLElement | SVGElement>) => ReactNode;
};
/** Says what a button does over it, once the pointer has rested there. */
function Tipped({ tip, keys, align, children }: TippedProps) {
  return (
    <TooltipProvider
      delay={500}
      align={align}
      tooltip={
        <Tooltip className={css.ButtonTip}>
          <Box direction="Column" alignItems="Center" gap="200">
            <Text align="Center">{tip}</Text>
            {keys && (
              <Badge as="kbd" size="500">
                <Text as="span" size="T200">
                  {keys}
                </Text>
              </Badge>
            )}
          </Box>
        </Tooltip>
      }
    >
      {children}
    </TooltipProvider>
  );
}

type ToolButtonProps = {
  /** Of what it lies on. */
  variant?: 'Surface' | 'SurfaceVariant';
  tool: Tool<unknown>;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
};
function ToolButton({
  variant = 'SurfaceVariant',
  tool,
  pressed,
  disabled,
  onClick,
}: ToolButtonProps) {
  return (
    <Tipped tip={tool.name} keys={withMod(tool.key)}>
      {(ref) => (
        <IconButton
          ref={ref}
          type="button"
          variant={variant}
          size="400"
          radii="300"
          aria-label={tool.name}
          aria-pressed={pressed}
          disabled={disabled}
          onClick={onClick}
        >
          <Icon size="200" src={tool.icon} />
        </IconButton>
      )}
    </Tipped>
  );
}

type HeadingToolProps = {
  /** That of the line the caret is in. */
  level?: HeadingLevel;
  onChoose: (level: HeadingLevel) => void;
};
/** Offers the levels of a heading, or ends the one the caret is in. */
function HeadingTool({ level, onChoose }: HeadingToolProps) {
  const [anchor, setAnchor] = useState<RectCords>();
  const isOpen = !!anchor;
  const close = () => setAnchor(undefined);

  useEffect(() => {
    if (!isOpen) return undefined;
    // The focus is still in the box, whose Escape would cancel an edit: this
    // hears of the press before everything else does.
    const closeFirst = (evt: globalThis.KeyboardEvent) => {
      if (!isKeyHotkey('escape', evt) || belongsToComposing(evt)) return;
      takeEscape(evt);
      setAnchor(undefined);
    };
    window.addEventListener('keydown', closeFirst, true);
    return () => window.removeEventListener('keydown', closeFirst, true);
  }, [isOpen]);

  const shown = HEADINGS.find(({ kind }) => kind === level);
  return (
    <PopOut
      anchor={anchor}
      offset={5}
      position="Top"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt) => isKeyHotkey(['arrowdown', 'arrowright', 'tab'], evt),
            isKeyBackward: (evt) => isKeyHotkey(['arrowup', 'arrowleft', 'shift+tab'], evt),
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu className={css.HeadingMenu}>
            <Box gap="100">
              {HEADINGS.map((heading) => (
                <ToolButton
                  key={heading.kind}
                  variant="Surface"
                  tool={heading}
                  onClick={() => {
                    close();
                    onChoose(heading.kind);
                  }}
                />
              ))}
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <IconButton
        type="button"
        variant="SurfaceVariant"
        size="400"
        radii="300"
        aria-label={shown?.name ?? 'Heading'}
        aria-pressed={!!shown}
        aria-expanded={shown ? undefined : isOpen}
        onClick={(evt: React.MouseEvent<HTMLButtonElement>) => {
          if (level) onChoose(level);
          else setAnchor(evt.currentTarget.getBoundingClientRect());
        }}
      >
        <Icon size="200" src={shown?.icon ?? Icons.Heading1} />
        <Icon size="200" src={shown ? Icons.Cross : Icons.ChevronBottom} />
      </IconButton>
    </PopOut>
  );
}

function Separator() {
  return (
    <Line className={css.Separator} variant="SurfaceVariant" direction="Vertical" size="300" />
  );
}

type ToolbarProps = {
  /** Escape cancels an edit, and leaves no format there. */
  editing?: boolean;
};
/** The buttons of the formats and blocks, for the editor around it. */
export function Toolbar({ editing }: ToolbarProps) {
  const editor = useSlate();
  const [markdown, setMarkdown] = useSetting('markdown');

  const kinds = selectedKinds(editor);
  const on = formatsOn(editor);
  const inCode = kinds.has(BlockType.CodeBlock);

  // A format chosen for the next letter does not wait there unseen.
  const waiting =
    inCode && on.length > 0 && !!editor.selection && Range.isCollapsed(editor.selection);
  useLayoutEffect(() => {
    if (waiting) dropFormats(editor);
  }, [editor, waiting]);

  const act = (change: () => void) => () => {
    change();
    ReactEditor.focus(editor);
  };
  const leave = act(() => {
    if (on.length > 0) dropFormats(editor);
    else turnLineInto(editor, BlockType.Paragraph);
  });
  // The focus as it is now, not followed: a button that went with it would move
  // those beside it.
  const canLeave =
    on.length > 0 ||
    (ReactEditor.isFocused(editor) && kinds.size > 0 && !kinds.has(BlockType.Paragraph));

  return (
    // A press takes no focus from the box: a phone's keyboard would close.
    <Box
      className={css.ToolbarFrame}
      direction="Column"
      onMouseDown={(evt: React.MouseEvent) => evt.preventDefault()}
    >
      <Scroll direction="Horizontal" size="0">
        <Box className={css.Toolbar} alignItems="Center" gap="300">
          <Box shrink="No" gap="100">
            {FORMATS.map((tool) => (
              <ToolButton
                key={tool.kind}
                tool={tool}
                pressed={!inCode && on.includes(tool.kind)}
                disabled={inCode}
                onClick={act(() => switchFormat(editor, tool.kind))}
              />
            ))}
          </Box>
          <Separator />
          <Box shrink="No" gap="100">
            {BLOCKS.map((tool) => (
              <ToolButton
                key={tool.kind}
                tool={tool}
                pressed={kinds.has(tool.kind)}
                onClick={act(() => switchLine(editor, tool.kind))}
              />
            ))}
            <HeadingTool
              level={selectedHeading(editor)}
              onChoose={(level) => act(() => switchLine(editor, BlockType.Heading, level))()}
            />
          </Box>
          {canLeave && (
            <>
              <Separator />
              <Tipped tip="Exit Formatting" keys={`${editing ? '' : 'Escape, '}${withMod('E')}`}>
                {(ref) => (
                  <IconButton
                    ref={ref}
                    type="button"
                    variant="SurfaceVariant"
                    size="400"
                    radii="300"
                    aria-label="Exit Formatting"
                    onClick={leave}
                  >
                    <Text as="span" size="B400">{`Exit ${KeySymbol.Hyper}`}</Text>
                  </IconButton>
                )}
              </Tipped>
            </>
          )}
          <Box className={css.MarkdownButton} shrink="No">
            <Tipped tip={markdown ? 'Disable Markdown' : 'Enable Markdown'} align="End">
              {(ref) => (
                <IconButton
                  ref={ref}
                  type="button"
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  aria-label="Markdown"
                  aria-pressed={markdown}
                  disabled={inCode || on.length > 0}
                  onClick={() => setMarkdown(!markdown)}
                >
                  <Icon size="200" src={Icons.Markdown} filled={markdown} />
                </IconButton>
              )}
            </Tipped>
          </Box>
        </Box>
      </Scroll>
    </Box>
  );
}
