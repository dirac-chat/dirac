import { hostFileUrl } from '../../backend/hostFile';
import { playWhenLoaded } from './media/videoLoop';

export const targetFromEvent = (evt: Event, selector: string): Element | undefined => {
  const targets = evt.composedPath() as Element[];
  return targets.find((target) => target.matches?.(selector));
};

export const editableActiveElement = (): boolean =>
  !!document.activeElement &&
  (document.activeElement.nodeName.toLowerCase() === 'input' ||
    document.activeElement.nodeName.toLowerCase() === 'textarea' ||
    document.activeElement.getAttribute('contenteditable') === 'true' ||
    document.activeElement.getAttribute('role') === 'input' ||
    document.activeElement.getAttribute('role') === 'textarea');

/** Whether a sheet or a full-screen view is open: outside `#portalContainer`. */
export const sheetOpen = (): boolean =>
  !!document.querySelector('[data-vaul-drawer][data-state="open"], [data-mobile-fullscreen]');

/**
 * Whether something is open above the page that an Escape closes: a dialog,
 * a menu or the image viewer (in `#portalContainer`; a tooltip does not
 * count), or a sheet.
 */
export const overlayOpen = (): boolean => {
  const portal = document.getElementById('portalContainer');
  const inPortal = Array.from(portal?.children ?? []).some((child) => {
    const tooltip =
      child.matches('[role="tooltip"]') ||
      (child.children.length === 1 && !!child.firstElementChild?.matches('[role="tooltip"]'));
    return !tooltip;
  });
  return inPortal || !!document.querySelector('[data-vaul-drawer][data-state="open"]');
};

export const isIntersectingScrollView = (
  scrollElement: HTMLElement,
  childElement: HTMLElement
): boolean => {
  const scrollTop = scrollElement.offsetTop + scrollElement.scrollTop;
  const scrollBottom = scrollTop + scrollElement.offsetHeight;

  const childTop = childElement.offsetTop;
  const childBottom = childTop + childElement.clientHeight;

  if (childTop >= scrollTop && childTop < scrollBottom) return true;
  if (childBottom > scrollTop && childBottom <= scrollBottom) return true;
  if (childTop < scrollTop && childBottom > scrollBottom) return true;
  return false;
};

export const isInScrollView = (scrollElement: HTMLElement, childElement: HTMLElement): boolean => {
  const scrollTop = scrollElement.offsetTop + scrollElement.scrollTop;
  const scrollBottom = scrollTop + scrollElement.offsetHeight;
  return (
    childElement.offsetTop >= scrollTop &&
    childElement.offsetTop + childElement.offsetHeight <= scrollBottom
  );
};

export const canFitInScrollView = (
  scrollElement: HTMLElement,
  childElement: HTMLElement
): boolean => childElement.offsetHeight < scrollElement.offsetHeight;

export type FilesOrFile<T extends boolean | undefined = undefined> = T extends true ? File[] : File;

export const getFilesFromFileList = (fileList: FileList): File[] => {
  const files: File[] = [];

  for (let i = 0; i < fileList.length; i += 1) {
    const file: File | undefined = fileList[i];
    if (file instanceof File) files.push(file);
  }

  return files;
};

export const selectFile = <M extends boolean | undefined = undefined>(
  accept: string,
  multiple?: M
): Promise<FilesOrFile<M> | undefined> =>
  new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (accept) input.accept = accept;
    if (multiple) input.multiple = true;

    const changeHandler = () => {
      const fileList = input.files;
      if (!fileList) {
        resolve(undefined);
      } else {
        const files: File[] = getFilesFromFileList(fileList);
        resolve((multiple ? files : files[0]) as FilesOrFile<M>);
      }
      input.removeEventListener('change', changeHandler);
    };

    input.addEventListener('change', changeHandler);
    input.click();
  });

export const getDataTransferFiles = (dataTransfer: DataTransfer): File[] | undefined => {
  const fileList = dataTransfer.files;
  const files: File[] = getFilesFromFileList(fileList);
  if (files.length === 0) return undefined;
  return files;
};

export const renameFile = (file: File, name: string): File =>
  new File([file], name, { type: file.type });

export const getImageUrlBlob = async (url: string) => {
  const res = await fetch(url);
  const blob = await res.blob();
  return blob;
};

/**
 * The address a file to show loads from: an object URL, or for a file the
 * app's host keeps (a shared file) the address it serves it at, which
 * `URL.revokeObjectURL` leaves alone.
 */
export const getImageFileUrl = (fileOrBlob: File | Blob) =>
  hostFileUrl(fileOrBlob) ?? URL.createObjectURL(fileOrBlob);

export const getVideoFileUrl = (fileOrBlob: File | Blob) =>
  hostFileUrl(fileOrBlob) ?? URL.createObjectURL(fileOrBlob);

/**
 * Lets the page draw what `url` loads (a thumbnail, a blurhash): the app's
 * host serves a file it keeps from another origin, with CORS headers, which
 * an element must ask for to keep a canvas it is drawn on readable.
 */
const crossOriginFor = (url: string): string | null =>
  /^(blob|data):/i.test(url) ? null : 'anonymous';

export const loadImageElement = (url: string): Promise<HTMLImageElement> =>
  new Promise((resolve, reject) => {
    const img = document.createElement('img');
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.crossOrigin = crossOriginFor(url);
    img.src = url;
  });

export const loadVideoElement = (url: string): Promise<HTMLVideoElement> =>
  new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.playsInline = true;
    video.muted = true;

    video.onloadeddata = () => {
      resolve(video);
      video.pause();
    };
    video.onerror = (e) => {
      reject(e);
    };

    video.crossOrigin = crossOriginFor(url);
    video.src = url;
    video.load();
    playWhenLoaded(video);
  });

export const getThumbnailDimensions = (width: number, height: number): [number, number] => {
  const MAX_WIDTH = 400;
  const MAX_HEIGHT = 300;
  let targetWidth = width;
  let targetHeight = height;
  if (targetHeight > MAX_HEIGHT) {
    targetWidth = Math.floor(targetWidth * (MAX_HEIGHT / targetHeight));
    targetHeight = MAX_HEIGHT;
  }
  if (targetWidth > MAX_WIDTH) {
    targetHeight = Math.floor(targetHeight * (MAX_WIDTH / targetWidth));
    targetWidth = MAX_WIDTH;
  }
  return [targetWidth, targetHeight];
};

export const getThumbnail = (
  img: HTMLImageElement | SVGImageElement | HTMLVideoElement,
  width: number,
  height: number,
  thumbnailMimeType?: string
): Promise<Blob | undefined> =>
  new Promise((resolve) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) {
      resolve(undefined);
      return;
    }
    context.drawImage(img, 0, 0, width, height);

    canvas.toBlob((thumbnail) => {
      resolve(thumbnail ?? undefined);
    }, thumbnailMimeType ?? 'image/jpeg');
  });

export type ScrollInfo = {
  offsetTop: number;
  top: number;
  height: number;
  viewHeight: number;
  scrollable: boolean;
};
export const getScrollInfo = (target: HTMLElement): ScrollInfo => ({
  offsetTop: Math.round(target.offsetTop),
  top: Math.round(target.scrollTop),
  height: Math.round(target.scrollHeight),
  viewHeight: Math.round(target.offsetHeight),
  scrollable: target.scrollHeight > target.offsetHeight,
});

export const scrollToBottom = (scrollEl: HTMLElement, behavior?: 'auto' | 'instant' | 'smooth') => {
  scrollEl.scrollTo({
    top: Math.round(scrollEl.scrollHeight - scrollEl.offsetHeight),
    behavior,
  });
};

/**
 * Puts text on the clipboard, and says whether it got there. Never rejects:
 * a browser can refuse the write, for example when the copy no longer follows
 * the user's click closely enough.
 */
export const copyToClipboard = async (text: string): Promise<boolean> => {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Refused: the older way below may still be allowed.
    }
  }
  const host = document.body;
  const copyInput = document.createElement('input');
  copyInput.style.position = 'fixed';
  copyInput.style.opacity = '0';
  copyInput.value = text;
  host.append(copyInput);

  copyInput.select();
  copyInput.setSelectionRange(0, 99999);
  let copied = false;
  try {
    copied = document.execCommand('Copy');
  } catch {
    copied = false;
  }
  copyInput.remove();
  return copied;
};

/**
 * Copies a text that is not known yet, from within the click that asks for
 * it, since a browser may refuse a write that starts later: the clipboard is
 * given an item that becomes the text once it is known. A browser without
 * such items gets the text when it is known. Says whether the clipboard took
 * it; false also when the text could not be had, and then nothing is copied.
 */
export const copyToClipboardWhenReady = (text: Promise<string>): Promise<boolean> => {
  const later = () => text.then(copyToClipboard, () => false);
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) return later();
  const blob = text.then((value) => new Blob([value], { type: 'text/plain' }));
  // Handled where the write fails; the clipboard may never ask for it.
  blob.catch(() => undefined);
  let item: ClipboardItem;
  try {
    item = new ClipboardItem({ 'text/plain': blob });
  } catch {
    return later();
  }
  return navigator.clipboard.write([item]).then(
    () => true,
    () => later()
  );
};

/**
 * Copies `text` to the clipboard and says whether the clipboard took it:
 * the browser's clipboard first, then the older copy command.
 */
export const copyText = async (text: string): Promise<boolean> => {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // The older way below may still work.
    }
  }
  const copyInput = document.createElement('input');
  copyInput.style.position = 'fixed';
  copyInput.style.opacity = '0';
  copyInput.value = text;
  document.body.append(copyInput);
  try {
    copyInput.select();
    copyInput.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    copyInput.remove();
  }
};

/**
 * Changes the tab's icon. `state` names what the icon says: a build inlines
 * the icons, so their addresses do not tell them apart.
 */
export const setFavicon = (url: string, state: 'none' | 'unread' | 'highlight' = 'none'): void => {
  const favicon = document.querySelector('#favicon');
  if (!favicon) return;
  favicon.setAttribute('href', url);
  favicon.setAttribute('data-state', state);
};

export const tryDecodeURIComponent = (encodedURIComponent: string): string => {
  try {
    return decodeURIComponent(encodedURIComponent);
  } catch {
    return encodedURIComponent;
  }
};

export const syntaxErrorPosition = (error: SyntaxError): number | undefined => {
  const match = error.message.match(/position\s(\d+)\s/);
  if (!match) return undefined;

  const posStr = match[1];
  const position = parseInt(posStr, 10);
  if (Number.isNaN(position)) return undefined;
  return position;
};

export const notificationPermission = (permission: NotificationPermission) => {
  if ('Notification' in window) {
    return window.Notification.permission === permission;
  }
  return false;
};

export const getMouseEventCords = (event: MouseEvent) => ({
  x: event.clientX,
  y: event.clientY,
  width: 0,
  height: 0,
});
