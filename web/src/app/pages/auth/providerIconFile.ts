import { readWithin } from '../../utils/media/mediaClient';
import { receivedImage } from '../../utils/media/receivedMedia';

/** The largest icon loaded: they are small thumbnails. */
const MAX_BYTES = 1024 * 1024;

/** For how many providers icons are loaded; the others show their names alone. */
export const MAX_PROVIDER_ICONS = 50;

/** The picture at `src`, or undefined where the homeserver gives none. */
export const providerIconFile = async (
  src: string,
  signal: AbortSignal
): Promise<Blob | undefined> => {
  const response = await fetch(src, { signal, credentials: 'omit' });
  if (!response.ok) return undefined;
  return receivedImage(await readWithin(response, MAX_BYTES));
};
