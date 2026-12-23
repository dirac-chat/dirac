import { testMatrixTo } from '../plugins/matrix-to';

/** How many links of one message have a preview. */
export const MAX_URL_PREVIEWS = 5;

/**
 * The links of a message that have a preview below it: the first few. Links
 * to people, rooms and messages have none, and do not count.
 */
export const previewedUrls = (urls: string[]): string[] => {
  const previewed: string[] = [];
  // Ends with the last one shown.
  urls.some((url) => {
    if (!testMatrixTo(url)) previewed.push(url);
    return previewed.length === MAX_URL_PREVIEWS;
  });
  return previewed;
};
