import { hostFileUrl } from '../../backend/hostFile';
import { jsonMistake } from './jsonMistake';

// Events, focus and what lies over the page

/**
 * The innermost element an event passed that matches, its target included.
 * Only known while the event is handled.
 */
export const targetFromEvent = (evt: Event, selector: string): Element | undefined =>
  evt
    .composedPath()
    .find((target): target is Element => target instanceof Element && target.matches(selector));

const EDITABLE = 'input, textarea, [contenteditable="true"], [role="input"], [role="textarea"]';

/** Whether the focus is where keys are typed into. */
export const editableActiveElement = (): boolean =>
  document.activeElement?.matches(EDITABLE) ?? false;

const isTooltip = (element: Element): boolean =>
  element.getAttribute('role') === 'tooltip' ||
  (element.childElementCount === 1 &&
    element.firstElementChild?.getAttribute('role') === 'tooltip');

/** Whether a dialog, a menu or a sheet is open: an Escape is theirs then. */
export const overlayOpen = (): boolean => {
  const overlays = Array.from(document.getElementById('portalContainer')?.children ?? []);
  return (
    overlays.some((overlay) => !isTooltip(overlay)) ||
    document.querySelector('[data-vaul-drawer][data-state="open"]') !== null
  );
};

// Scrolling, in layout offsets: the list and its child must have the same
// offset parent.

/** Where a child starts and ends, from the top of what the list shows. */
const inView = (scrollElement: HTMLElement, childElement: HTMLElement) => {
  const top = childElement.offsetTop - scrollElement.offsetTop - scrollElement.scrollTop;
  return { top, bottom: top + childElement.offsetHeight };
};

/** Whether any part of the child is in view. */
export const isIntersectingScrollView = (
  scrollElement: HTMLElement,
  childElement: HTMLElement
): boolean => {
  const { top, bottom } = inView(scrollElement, childElement);
  return top < scrollElement.offsetHeight && bottom > 0;
};

/** Whether the whole child is in view. */
export const isInScrollView = (scrollElement: HTMLElement, childElement: HTMLElement): boolean => {
  const { top, bottom } = inView(scrollElement, childElement);
  return top >= 0 && bottom <= scrollElement.offsetHeight;
};

/** Whether the child is lower than the view. */
export const canFitInScrollView = (
  scrollElement: HTMLElement,
  childElement: HTMLElement
): boolean => childElement.offsetHeight < scrollElement.offsetHeight;

type ScrollInfo = {
  offsetTop: number;
  top: number;
  height: number;
  viewHeight: number;
  scrollable: boolean;
};

/** The measures of a list, in whole pixels. */
export const getScrollInfo = (target: HTMLElement): ScrollInfo => ({
  offsetTop: target.offsetTop,
  top: Math.round(target.scrollTop),
  height: target.scrollHeight,
  viewHeight: target.offsetHeight,
  scrollable: target.scrollHeight > target.offsetHeight,
});

export const scrollToBottom = (
  scrollEl: HTMLElement,
  behavior: 'auto' | 'instant' | 'smooth' = 'instant'
): void => scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior });

// Files

/** The pickers that are open. Safari forgets an input that nothing holds. */
const openPickers = new Set<HTMLInputElement>();

/**
 * Opens the system's file picker, for the types of `accept` if there are any,
 * and answers what was picked: undefined when the picker was closed without.
 */
export const selectFile = <M extends boolean | undefined = undefined>(
  accept: string,
  multiple?: M
): Promise<(M extends true ? File[] : File) | undefined> =>
  new Promise((resolve) => {
    // The input stays out of the page: a dialog that holds the focus would
    // take the click from one outside of it.
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = multiple ?? false;
    if (accept) input.accept = accept;
    const answer = () => {
      openPickers.delete(input);
      const files = Array.from(input.files ?? []);
      const picked = multiple && files.length > 0 ? files : files[0];
      resolve(picked as (M extends true ? File[] : File) | undefined);
    };
    input.addEventListener('change', answer);
    input.addEventListener('cancel', answer);
    openPickers.add(input);
    input.click();
  });

/** The files that were dropped or pasted; undefined when there are none. */
export const getDataTransferFiles = (dataTransfer: DataTransfer): File[] | undefined =>
  dataTransfer.files.length > 0 ? Array.from(dataTransfer.files) : undefined;

const getFileUrl = (fileOrBlob: File | Blob): string =>
  hostFileUrl(fileOrBlob) ?? URL.createObjectURL(fileOrBlob);

/** Where a picture loads from; an object URL is the caller's to revoke. */
export const getImageFileUrl = getFileUrl;

/** Where a video loads from; an object URL is the caller's to revoke. */
export const getVideoFileUrl = getFileUrl;

// Pictures and videos

/**
 * How a picture or video is asked for: other origins must allow it, so that
 * a canvas it is drawn on can be read.
 */
const crossOriginOf = (url: string): string | null =>
  /^(?:blob|data):/i.test(url) ? null : 'anonymous';

export const loadImageElement = (url: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = document.createElement('img');
    img.crossOrigin = crossOriginOf(url);
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('the picture could not be loaded'));
    img.src = url;
  });

const FRAME_SAMPLE = 8;

/**
 * Whether a video draws its frame. Until it has one ready it draws nothing,
 * also when its data is there, and the canvas stays empty.
 */
const drawsFrame = (video: HTMLVideoElement): boolean => {
  const canvas = document.createElement('canvas');
  canvas.width = FRAME_SAMPLE;
  canvas.height = FRAME_SAMPLE;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return false;
  context.drawImage(video, 0, 0, FRAME_SAMPLE, FRAME_SAMPLE);
  const { data } = context.getImageData(0, 0, FRAME_SAMPLE, FRAME_SAMPLE);
  return data.some((value, i) => i % 4 === 3 && value > 0);
};

/** How long a frame may take to be ready once its data is there. */
const FRAME_PATIENCE_MS = 5000;
const FRAME_CHECK_MS = 20;

/** Waits until the video draws its frame, or has taken too long for it. */
const frameReady = async (video: HTMLVideoElement): Promise<void> => {
  const until = performance.now() + FRAME_PATIENCE_MS;
  while (!drawsFrame(video) && performance.now() < until) {
    // Not `requestVideoFrameCallback`: it never calls in a hidden tab.
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, FRAME_CHECK_MS);
    });
  }
};

/**
 * A video at its first frame, silent and paused, ready to be drawn. Where the
 * frame does not come the video is given all the same, for its size and
 * length: `getThumbnail` then makes nothing of it.
 */
export const loadVideoElement = async (url: string): Promise<HTMLVideoElement> => {
  const video = document.createElement('video');
  await new Promise<void>((resolve, reject) => {
    video.crossOrigin = crossOriginOf(url);
    video.muted = true;
    video.playsInline = true;
    // In WebKitGTK files fail to load, or the page's process ends, when more
    // is loaded or the video is started before its metadata is there.
    video.preload = 'metadata';
    video.onloadedmetadata = () => {
      // Safari loads no frame before it plays. Pausing ends the promise.
      video.play().catch(() => undefined);
    };
    video.onloadeddata = () => {
      video.pause();
      resolve();
    };
    video.onerror = () =>
      reject(new Error(video.error?.message || 'the video could not be loaded'));
    video.src = url;
  });
  await frameReady(video);
  return video;
};

const THUMBNAIL_WIDTH = 400;
const THUMBNAIL_HEIGHT = 300;

/**
 * The size of a video's thumbnail: within 400 by 300, in the shape of the
 * video, never larger than it, and at least a pixel each way.
 */
export const getThumbnailDimensions = (width: number, height: number): [number, number] => {
  if (width <= 0 || height <= 0) return [0, 0];
  if (width <= THUMBNAIL_WIDTH && height <= THUMBNAIL_HEIGHT) return [width, height];
  return width * THUMBNAIL_HEIGHT > height * THUMBNAIL_WIDTH
    ? [THUMBNAIL_WIDTH, Math.max(1, Math.floor((height * THUMBNAIL_WIDTH) / width))]
    : [Math.max(1, Math.floor((width * THUMBNAIL_HEIGHT) / height)), THUMBNAIL_HEIGHT];
};

/** The whole picture at a size; undefined where none can be made. */
export const getThumbnail = async (
  img: HTMLImageElement | SVGImageElement | HTMLVideoElement,
  width: number,
  height: number,
  thumbnailMimeType = 'image/jpeg'
): Promise<Blob | undefined> => {
  if (img instanceof HTMLVideoElement && !drawsFrame(img)) return undefined;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  context.drawImage(img, 0, 0, width, height);
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? undefined), thumbnailMimeType);
  });
};

// The clipboard

/**
 * Copies as browsers did before they had a clipboard to write to: what is
 * selected in a field. The focus and the selection are put back.
 */
const copyFromField = (text: string): boolean => {
  // Without a selection nothing is copied, whatever the browser answers.
  if (!text) return false;
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const selection = document.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;

  // Lines are only kept by a text area.
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.style.position = 'fixed';
  field.style.top = '0';
  field.style.opacity = '0';
  // A dialog that holds the focus only lets go of it to what is inside.
  const inside = focused && focused !== document.body ? focused.parentElement : null;
  (inside ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.activeElement === field && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    focused?.focus({ preventScroll: true });
    // A field has its own selection, and has kept it.
    if (selection && range && !focused?.matches('input, textarea')) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  }
};

/** Copies a text, and tells whether the clipboard took it. Never rejects. */
export const copyToClipboard = async (text: string): Promise<boolean> => {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Refused, or missing: a page served without HTTPS has no clipboard.
    return copyFromField(text);
  }
};

export const copyText = copyToClipboard;

/**
 * Copies a text that is still to come. Browsers refuse a write long after
 * the click, so the clipboard is promised the text at once; where it takes
 * no promise, the text is written when it is there.
 */
export const copyToClipboardWhenReady = async (text: Promise<string>): Promise<boolean> => {
  const blob = text.then((ready) => new Blob([ready], { type: 'text/plain' }));
  // A text that cannot be had is told by the answer below.
  blob.catch(() => undefined);
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]);
    return true;
  } catch {
    return text.then(copyToClipboard, () => false);
  }
};

// The rest

/** Changes the icon of the tab, and names what it says. */
export const setFavicon = (url: string, state: 'none' | 'unread' | 'highlight' = 'none'): void => {
  const icon = document.getElementById('favicon');
  icon?.setAttribute('href', url);
  icon?.setAttribute('data-state', state);
};

/** The text decoded, or as it is when it cannot be. */
export const tryDecodeURIComponent = (encodedURIComponent: string): string => {
  try {
    return decodeURIComponent(encodedURIComponent);
  } catch {
    return encodedURIComponent;
  }
};

/**
 * Where the mistake is that `JSON.parse` found: in `text` if it is given, or
 * else where the browser's message says, which many do not.
 */
export const syntaxErrorPosition = (error: SyntaxError, text?: string): number | undefined => {
  if (text !== undefined) return jsonMistake(text);
  const [, position] = /\bposition (\d+)/.exec(error.message) ?? [];
  return position === undefined ? undefined : Number(position);
};

/** Whether the browser's present permission to notify is this one. */
export const notificationPermission = (permission: NotificationPermission): boolean =>
  'Notification' in window && window.Notification.permission === permission;

/** The place of the pointer, for a menu to open at. */
export const getMouseEventCords = (event: MouseEvent) => ({
  x: event.clientX,
  y: event.clientY,
  width: 0,
  height: 0,
});
