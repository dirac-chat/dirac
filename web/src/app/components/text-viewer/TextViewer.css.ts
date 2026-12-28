import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';

export const Viewer = style([DefaultReset, { height: '100%' }]);

export const Bar = style({
  gap: config.space.S200,
  padding: `0 ${config.space.S200}`,
  borderBottomWidth: config.borderWidth.B300,
});

/** Takes the room beside the buttons and no more, however long. */
export const Name = style({ display: 'flex', flexGrow: 1, minWidth: 0 });

export const Copy = style({ flexShrink: 0 });

/** All of the height that the bar leaves. */
export const Page = style({
  flex: '1 1 0',
  minHeight: 0,
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
});

export const Lines = style([
  {
    padding: `${config.space.S400} ${config.space.S400} ${config.space.S600}`,
    // The numbers of the lines stand here, as wide as the viewer says.
    paddingLeft: `calc(var(--code-gutter) + ${config.space.S400})`,
    fontFamily: 'monospace',
    tabSize: 4,
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  },
]);
