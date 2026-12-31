import { globalStyle, style } from '@vanilla-extract/css';

/** The header above a thread, which names its room and leads back to it. */
export const ThreadHeader = style({});

/** The header of the room, or of the chat beside its call, that a thread's stands under. */
export const HeaderOverThread = style({});

// Above the keyboard of an iPhone on its side there is no room for both
// (`utils/pageStaysPut.ts`). Not while the room's is typed into: it holds the
// search field where it is wide enough.
globalStyle(`:root[data-short] :has(${ThreadHeader}) > ${HeaderOverThread}:not(:focus-within)`, {
  display: 'none',
});

/**
 * A call above its chat in a low room, as over the on-screen keyboard of a small tablet: the people
 * and the messages have the place of both headers. Not while one is typed into, as above.
 */
export const LowRoom = style({});
globalStyle(`${LowRoom} ${HeaderOverThread}:not(:focus-within)`, { display: 'none' });
