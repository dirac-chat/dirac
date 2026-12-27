import { style } from '@vanilla-extract/css';
import { RUN_ON, RUNS_ON_APP } from './runningOn';

const running = {
  height: `calc(100% + ${RUN_ON})`,
  marginBottom: `calc(-1 * ${RUN_ON})`,
  paddingBottom: RUN_ON,
  scrollPaddingBottom: RUN_ON,
};
/** For what scrolls and reaches down to the end of a part that lets it run on (`runningOn.ts`). */
export const RunsOn = style({ selectors: { [`${RUNS_ON_APP} &&`]: running } });
/** The same for what does so only while nothing stands below it. */
export const RunsOnIfLast = style({ selectors: { [`${RUNS_ON_APP} &&:last-child`]: running } });
