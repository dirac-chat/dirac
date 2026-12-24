import { BackendError } from '../../../../backend/client';
import { MediaTooLargeError } from '../../../utils/media/mediaTooLarge';
import { reasonOf } from '../../../utils/reasonOf';

const UNREADABLE = 'Dirac couldn’t read the file';

/** What the preparation of a picture gives as its reason, and what the user is told. */
const KEPT: [RegExp, string][] = [
  [/preparation budget/, 'the file is too large for Dirac to process'],
  [/decoding budget/, 'the picture has too many pixels or frames'],
  [/format is not one to compress/, 'Dirac can’t compress this file format'],
  [/embedded data/, 'compression would remove data stored in the picture'],
  [
    /supported animated image|animated image format/,
    'Dirac can’t safely compress this type of file',
  ],
  [/Loop count|Frame timing|frame sequence/, 'compression would change how the animation plays'],
  [/timed out/, 'compression took too long'],
  [/returned no frames|could not be read|no known size/, UNREADABLE],
];

/** Why a picture's file was not compressed. */
export const keptBecause = (reason: string): string =>
  KEPT.find(([known]) => known.test(reason))?.[1] ?? 'Dirac couldn’t create a compressed copy';

type Way = 'download' | 'upload';

const statusOf = (error: unknown): number | undefined => {
  if (error instanceof BackendError) return error.matrix?.status ?? undefined;
  const status = /^Media download failed: (\d+)$/.exec(reasonOf(error))?.[1];
  return status ? Number(status) : undefined;
};

/** Why a picture's file did not come from the homeserver, or did not get there. */
export const failedBecause = (way: Way, error: unknown): string => {
  const status = statusOf(error);
  const said = error instanceof BackendError ? error : undefined;
  if (error instanceof MediaTooLargeError || (way === 'download' && status === 413)) {
    return 'the file is too large for Dirac to process';
  }
  if (
    status === 413 ||
    said?.errcode === 'M_TOO_LARGE' ||
    /server upload limit/.test(reasonOf(error))
  ) {
    return 'the file exceeds your server’s upload limit';
  }
  if (way === 'download' && (status === 404 || status === 410)) {
    return 'Dirac couldn’t find the picture on the server';
  }
  if (status === 429 || said?.errcode === 'M_LIMIT_EXCEEDED') {
    return 'the server asked Dirac to try again later';
  }
  if (status === 401 || status === 403 || said?.errcode === 'M_FORBIDDEN') {
    return 'the server denied access';
  }
  if (status === 408 || status === 504 || said?.code === 'timeout') {
    return 'the server took too long to respond';
  }
  // The backend's own words for these are for users.
  if (said && ['network', 'certificate', 'insecure', 'redirected'].includes(said.code)) {
    return said.message;
  }
  return way === 'download' ? 'the download failed' : 'the upload failed';
};

/** The same as a sentence of its own. */
export const asSentence = (reason: string): string =>
  `${reason.charAt(0).toUpperCase()}${reason.slice(1).replace(/\.$/, '')}.`;
