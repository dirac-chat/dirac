import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

export const TextViewer = style([
  DefaultReset,
  {
    height: '100%',
  },
]);

export const TextViewerHeader = style([
  DefaultReset,
  {
    paddingLeft: config.space.S200,
    paddingRight: config.space.S200,
    borderBottomWidth: config.borderWidth.B300,
    flexShrink: 0,
    gap: config.space.S200,
  },
]);

export const TextViewerContent = style([
  DefaultReset,
  {
    backgroundColor: color.Background.Container,
    color: color.Background.OnContainer,
    overflow: 'hidden',
  },
]);

export const TextViewerPre = style([
  DefaultReset,
  {
    // Here too, not only on the code: tabs and the room for numbers follow it.
    fontFamily: 'monospace',
    tabSize: 4,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
]);

/** With room at the left for the numbers of the lines. */
export const TextViewerNumbered = style({
  position: 'relative',
  padding: `${config.space.S400} ${config.space.S400} ${config.space.S600} calc(var(--code-gutter) + ${config.space.S400})`,
});
