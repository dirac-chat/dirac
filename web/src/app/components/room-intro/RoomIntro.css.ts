import { style } from '@vanilla-extract/css';
import { config } from 'folds';

const column = { display: 'flex', flexDirection: 'column', minWidth: 0 } as const;

export const Intro = style({ ...column, gap: config.space.S500 });

export const About = style({ ...column, gap: config.space.S300 });

export const Words = style({ ...column, gap: config.space.S100 });

export const Acts = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S200 });
