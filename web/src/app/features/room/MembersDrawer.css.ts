import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { showingWhatRunsOn } from '../../styles/runningOn';

/** The list of members: a column of its own width, or as wide as what it is in. */
export const Column = style({
  display: 'flex',
  flexDirection: 'column',
  flexShrink: 0,
  width: toRem(266),
  minHeight: 0,
  // What lies over the lower end of a column.
  paddingBottom: 'var(--column-inset-bottom, 0px)',
  selectors: {
    '&[data-fill]': { width: '100%', height: '100%', flexShrink: 1 },
  },
});

export const Bar = style({
  flexShrink: 0,
  justifyContent: 'space-between',
  padding: `0 ${config.space.S200} 0 ${config.space.S300}`,
  borderBottomWidth: config.borderWidth.B300,
});

export const BarTitle = style({ minWidth: 0 });

/** Around what scrolls: the way back to the top stands on it. */
export const Body = style({
  position: 'relative',
  flexGrow: 1,
  minHeight: 0,
  selectors: showingWhatRunsOn,
});

/** The rows are kept in place by the list itself (`MemberRows`). */
export const Scroller = style({ overflowAnchor: 'none' });

export const Contents = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  padding: `${config.space.S200} 0`,
});

export const Tools = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  paddingLeft: config.space.S200,
});

export const Choices = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S100,
});

export const Count = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  minHeight: toRem(36),
  paddingLeft: config.space.S200,
});

export const Rows = style({
  position: 'relative',
  marginLeft: config.space.S200,
  flexShrink: 0,
});

export const Place = style({ position: 'absolute', top: 0, left: 0, width: '100%' });

/** Its room above belongs to its own height, which is measured. */
export const FirstHeading = style({ padding: config.space.S200 });
export const Heading = style([FirstHeading, { paddingTop: config.space.S500 }]);

export const Person = style({
  width: '100%',
  selectors: { '&[data-offline]': { opacity: 0.62 } },
});

export const Picture = style({ display: 'inline-flex', flexShrink: 0 });

/** Below the rows: that there are more to come. */
export const Below = style({ display: 'flex', justifyContent: 'center' });
export const Nobody = style({ padding: config.space.S100 });

/** How many were found: it stands out as something chosen does, until it is pointed at. */
const found = (backgroundColor: string) =>
  style({ selectors: { '&:not(:hover, :focus-visible, :active)': { backgroundColor } } });
export const Some = found(color.Success.ContainerActive);
export const None = found(color.Critical.ContainerActive);
