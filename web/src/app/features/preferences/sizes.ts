import type { Option } from './controls';

export const MB = 1024 * 1024;
export const GB = 1024 * MB;

/** A size as the settings show it, counted as the backend counts its limits. */
export const shownSize = (bytes: number): string => {
  const [unit, name] = bytes >= GB ? [GB, 'GB'] : [MB, 'MB'];
  const size = bytes / unit;
  if (bytes > 0 && size < 0.1) return 'less than 0.1 MB';
  return `${size >= 100 ? Math.round(size) : Math.round(size * 10) / 10} ${name}`;
};

/** The usual sizes to choose from, and the one kept now when it is another. */
export const sizeOptions = (usual: number[], now?: number): Option[] =>
  [...new Set(now === undefined ? usual : [...usual, now])]
    .sort((a, b) => a - b)
    .map((bytes) => ({ value: String(bytes), label: shownSize(bytes) }));
