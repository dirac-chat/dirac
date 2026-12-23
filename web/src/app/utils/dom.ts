import { hostFileUrl } from '../../backend/hostFile';
import { jsonMistake } from './jsonMistake';
import { isMacWebKit, isWebKit } from './user-agent';

// Events, focus and what lies over the page

/** Whether a sheet or a full-screen view is open: outside `#portalContainer`. */
export const sheetOpen = (): boolean =>
  !!document.querySelector('[data-vaul-drawer][data-state="open"], [data-mobile-fullscreen]');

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

/** Whether the child is shorter than the view. */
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

/** Whether `scrollBy` moves the view from where it is (`scrollWithRows`). */
export const takesRelativeMoves = (): boolean => !isWebKit() || isMacWebKit();

/**
 * Moves the view along with rows that moved by `by` px. Browsers scroll while
 * the page is busy, and the position the page knows is behind then: Firefox,
 * and WebKit on a Mac, drop what was scrolled meanwhile when `scrollTop` is
 * set, but add what `scrollBy` is given to where the view is. To Chromium the
 * two are the same. WebKit on Linux can apply `scrollBy` twice as a touchpad
 * scrolls, and is not given it; nor is an iPad, where neither lasts.
 */
export const scrollWithRows = (scrollEl: HTMLElement, by: number): void => {
  if (!takesRelativeMoves()) {
    // eslint-disable-next-line no-param-reassign
    scrollEl.scrollTop += by;
    return;
  }
  scrollEl.scrollBy({ top: by, behavior: 'instant' });
};

// Files

/** The picker that is open. Safari forgets an input that nothing holds. */
const openPickers = new Set<HTMLInputElement>();

/**
 * Opens the system's file picker, for the types of `accept` if there are any,
 * and answers what was picked. A picker closed without a file never answers:
 * browsers tell of it in their own ways, one of them also before the files.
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
    input.addEventListener('change', () => {
      openPickers.delete(input);
      const files = Array.from(input.files ?? []);
      const picked = multiple && files.length > 0 ? files : files[0];
      resolve(picked as (M extends true ? File[] : File) | undefined);
    });
    // The one before was closed, or this one could not open.
    openPickers.clear();
    openPickers.add(input);
    input.click();
  });

/** What was dropped or pasted: files, or the folders the browser lists among them. */
const transferred = (dataTransfer: DataTransfer, folders: boolean): File[] => {
  const isFolder = Array.from(dataTransfer.items)
    .filter(({ kind }) => kind === 'file')
    .map((item) => item.webkitGetAsEntry?.()?.isDirectory === true);
  return Array.from(dataTransfer.files).filter((_, index) => !!isFolder[index] === folders);
};

/** The files that were dropped or pasted; undefined when there are none. */
export const getDataTransferFiles = (dataTransfer: DataTransfer): File[] | undefined => {
  const files = transferred(dataTransfer, false);
  return files.length > 0 ? files : undefined;
};

/** The names of the folders that were dropped or pasted. */
export const getDataTransferFolders = (dataTransfer: DataTransfer): string[] =>
  transferred(dataTransfer, true).map(({ name }) => name);

const getFileUrl = (fileOrBlob: File | Blob): string =>
  hostFileUrl(fileOrBlob) ?? URL.createObjectURL(fileOrBlob);

/** Where a picture loads from; an object URL is the caller's to revoke. */
export const getImageFileUrl = getFileUrl;

/** Where a video loads from; an object URL is the caller's to revoke. */
export const getVideoFileUrl = getFileUrl;

// Pictures and videos

/**
 * Loads a picture or video. Other origins are asked to allow it, or a canvas
 * it is drawn on could not be read; what the page holds itself is not asked.
 */
const setSource = (element: HTMLImageElement | HTMLVideoElement, url: string): void => {
  const { protocol } = new URL(url, window.location.href);
  if (!['blob:', 'data:'].includes(protocol)) element.setAttribute('crossorigin', 'anonymous');
  element.setAttribute('src', url);
};

/** Waits for an event of a picture or video; one that cannot be loaded rejects. */
const reaches = (element: HTMLImageElement | HTMLVideoElement, event: string): Promise<void> =>
  new Promise((resolve, reject) => {
    element.addEventListener(event, () => resolve(), { once: true });
    element.addEventListener(
      'error',
      () => reject(new Error(`the ${element.localName} could not be loaded`)),
      { once: true }
    );
  });

export const loadImageElement = async (url: string): Promise<HTMLImageElement> => {
  const picture = new Image();
  const loaded = reaches(picture, 'load');
  setSource(picture, url);
  await loaded;
  return picture;
};

/** A picture or a video's frame drawn at a size; undefined without a canvas. */
const drawn = (
  source: HTMLImageElement | SVGImageElement | HTMLVideoElement,
  width: number,
  height: number,
  settings?: CanvasRenderingContext2DSettings
): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } | undefined => {
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const context = canvas.getContext('2d', settings);
  context?.drawImage(source, 0, 0, width, height);
  return context ? { canvas, context } : undefined;
};

const FRAME_SAMPLE = 8;

/**
 * Whether a video draws its frame. Until it has one ready it draws nothing,
 * also when its data is there, and the canvas stays empty.
 */
const drawsFrame = (video: HTMLVideoElement): boolean => {
  const sample = drawn(video, FRAME_SAMPLE, FRAME_SAMPLE, { willReadFrequently: true });
  const pixels = sample?.context.getImageData(0, 0, FRAME_SAMPLE, FRAME_SAMPLE).data;
  return pixels?.some((value, i) => i % 4 === 3 && value > 0) ?? false;
};

/** How long a frame may take to be drawn once its data is there. */
const FRAME_PATIENCE_MS = 5000;
/** How long it may take once the browser says that it showed one. */
const SHOWN_PATIENCE_MS = 200;
const FRAME_CHECK_MS = 20;

/**
 * Waits until the video draws its frame, and tells whether it does. One that
 * was shown and still draws nothing is transparent. The browser does not
 * always say that it showed one: never in a hidden tab.
 */
const frameReady = async (video: HTMLVideoElement, shown: Promise<void>): Promise<boolean> => {
  // A file with sound alone, or with a picture this browser cannot show.
  if (video.videoWidth === 0) return false;
  let until = performance.now() + FRAME_PATIENCE_MS;
  shown.then(() => {
    until = Math.min(until, performance.now() + SHOWN_PATIENCE_MS);
  });
  while (!drawsFrame(video)) {
    if (performance.now() > until) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, FRAME_CHECK_MS);
    });
  }
  return true;
};

/**
 * Has a video in the page, unseen, while `run` needs its picture: WebKit
 * draws none of a video outside of it.
 */
const inPage = async <T>(video: HTMLVideoElement, run: () => Promise<T>): Promise<T> => {
  if (video.isConnected) return run();
  Object.assign(video.style, {
    position: 'fixed',
    top: '0',
    width: '1px',
    height: '1px',
    opacity: '0',
    pointerEvents: 'none',
  });
  document.body.append(video);
  try {
    return await run();
  } finally {
    video.remove();
  }
};

/**
 * A video at its first frame, silent and paused, ready to be drawn. Where the
 * frame does not come the video is given all the same, for its size and
 * length: `getThumbnail` then makes nothing of it.
 */
export const loadVideoElement = async (url: string): Promise<HTMLVideoElement> => {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  // In WebKitGTK files fail to load, or the page's process ends, when more
  // is loaded or the video is started before its metadata is there.
  video.preload = 'metadata';
  const shown = new Promise<void>((resolve) => {
    if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(() => resolve());
  });
  return inPage(video, async () => {
    const described = reaches(video, 'loadedmetadata');
    setSource(video, url);
    await described;
    const begun = reaches(video, 'loadeddata');
    // Safari loads no frame before it plays. Pausing ends the promise.
    video.play().catch(() => undefined);
    await begun;
    video.pause();
    await frameReady(video, shown);
    return video;
  });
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
  const picture =
    img instanceof HTMLVideoElement
      ? // Its frame was shown when it was loaded.
        await inPage(img, async () =>
          (await frameReady(img, Promise.resolve())) ? drawn(img, width, height) : undefined
        )
      : drawn(img, width, height);
  const file = await new Promise<Blob | null | undefined>((made) => {
    if (picture) picture.canvas.toBlob(made, thumbnailMimeType);
    else made(undefined);
  });
  return file ?? undefined;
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
  const link = document.querySelector<HTMLLinkElement>('link#favicon');
  if (!link) return;
  link.href = url;
  link.dataset.state = state;
};

/** The text decoded, or as it is when it cannot be. */
export const tryDecodeURIComponent = (encodedURIComponent: string): string => {
  let text = encodedURIComponent;
  try {
    text = decodeURIComponent(text);
  } catch {
    // A `%` that begins no character: it is meant as it stands.
  }
  return text;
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
export const getMouseEventCords = ({ clientX: x, clientY: y }: MouseEvent) => {
  const noSize = { width: 0, height: 0 };
  return { x, y, ...noSize };
};
