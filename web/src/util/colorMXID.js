const COLORS = 8;

/**
 * Which of the eight colors an ID has, from 1. People know each other by
 * these colors: the way they are counted must not change.
 *
 * @param {string | null | undefined} id
 */
const colorNumber = (id) => {
  let hash = 0;
  for (let i = 0; i < (id?.length ?? 0); i += 1) {
    // `Math.imul` and `| 0` keep the number to 32 bits, sign included.
    // eslint-disable-next-line no-bitwise
    hash = (Math.imul(hash, 31) + id.charCodeAt(i)) | 0;
  }
  return (Math.abs(hash) % COLORS) + 1;
};

/**
 * The name of the CSS variable that holds the color of an ID.
 *
 * @param {string} userId
 */
export const cssColorMXID = (userId) => `--mx-uc-${colorNumber(userId)}`;

/**
 * The color of a user or room without a picture, as a CSS value.
 *
 * @param {string} userId
 */
const colorMXID = (userId) => `var(${cssColorMXID(userId)})`;

export default colorMXID;
