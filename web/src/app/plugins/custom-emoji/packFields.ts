import { ImageUsage } from './types';

export const EVERY_USAGE = [ImageUsage.Emoticon, ImageUsage.Sticker];

export const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** The known usages of a list; one without any says as little as none. */
export const usagesOf = (value: unknown): ImageUsage[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const known = value.filter((usage) => EVERY_USAGE.includes(usage));
  return known.length > 0 ? known : undefined;
};
