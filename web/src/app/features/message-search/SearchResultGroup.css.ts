import { style } from '@vanilla-extract/css';

const group = 'search-results';
/** So narrow only for its letters: a phone with much larger ones than usual. */
const squeezed = `${group} (max-width: 17rem)`;

export const Group = style({ containerType: 'inline-size', containerName: group });

/** Whose message it is and when, beside the way to it: one below the other where they would meet. */
export const Head = style({ '@container': { [squeezed]: { flexWrap: 'wrap', rowGap: 0 } } });
