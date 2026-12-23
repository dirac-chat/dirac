/** So many different pictures one text loads; each may stand in it any number of times. */
export const MOST_PICTURES = 100;

const PICTURE = /<img [^>]*>/g;
const attributeOf = (tag: string, name: string): string | undefined =>
  tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1];

/**
 * Cleaned HTML in which the pictures beyond the first hundred different ones
 * are the words that describe them.
 */
export const withFewPictures = (clean: string): string => {
  const kept = new Set<string>();
  return clean.replace(PICTURE, (tag) => {
    const src = attributeOf(tag, 'src');
    if (!src?.startsWith('mxc://') || kept.has(src)) return tag;
    if (kept.size < MOST_PICTURES) {
      kept.add(src);
      return tag;
    }
    return attributeOf(tag, 'alt') || attributeOf(tag, 'title') || '';
  });
};
