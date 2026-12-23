import {
  ImageUsage,
  PackContent,
  PackImage,
  PackImages,
  PackMeta,
} from '../../../plugins/custom-emoji/types';
import { packContentEqual } from '../../../utils/media/mergePackChanges';

/** What a pack, or a picture of it, is offered as. */
export type Kind = 'both' | 'emoji' | 'sticker';

export type Picture = {
  /** Stays the same while it is renamed. */
  id: string;
  /** What is typed between the colons. */
  name: string;
  image: PackImage;
  /** Goes with the next save. */
  removed?: boolean;
  /** Not in the pack yet. */
  added?: boolean;
  /** What was made of its file. */
  outcome?: string;
};

/** A pack while it is edited: nothing of it is anybody else's before it is saved. */
export type PackDraft = {
  /** What the pack was when the editing began. */
  base: PackContent;
  meta: PackMeta;
  pictures: Picture[];
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const isPicture = (value: unknown): value is PackImage => typeof record(value).url === 'string';

export const draftOf = (content: PackContent): PackDraft => ({
  base: content,
  meta: record(content.pack) as PackMeta,
  pictures: Object.entries(record(content.images)).flatMap(([name, image]) =>
    isPicture(image) ? { id: name, name, image } : []
  ),
});

/** Without empty fields, and without the spaces around what was typed anew. */
const tidy = <T extends Record<string, unknown>>(fields: T, before: unknown): T =>
  Object.fromEntries(
    Object.entries(fields)
      .map(([key, value]) => [
        key,
        typeof value === 'string' && value !== record(before)[key] ? value.trim() : value,
      ])
      .filter(([, value]) => value !== undefined && value !== '')
  ) as T;

/** What is saved: everything of the pack this version does not know stays in it. */
export const contentOf = ({ base, meta, pictures }: PackDraft): PackContent => {
  const others = Object.entries(record(base.images)).filter(([, image]) => !isPicture(image));
  const kept = pictures
    .filter((picture) => !picture.removed)
    .map(({ id, name, image }) => [name, tidy(image, record(base.images)[id])]);
  return {
    ...base,
    pack: tidy(meta, base.pack),
    images: Object.fromEntries([...others, ...kept]) as PackImages,
  };
};

export const isChanged = (draft: PackDraft): boolean =>
  !packContentEqual(contentOf(draftOf(draft.base)), contentOf(draft));

/**
 * What is left to save of `draft` once `sent`, as it stood a while before, was
 * saved: what was changed since. Nothing of it means that all is saved.
 */
export const leftOf = (draft: PackDraft | undefined, sent: PackDraft): PackDraft | undefined => {
  if (!draft || draft === sent) return undefined;
  const gone = new Set(sent.pictures.filter((one) => one.removed).map((one) => one.id));
  const left: PackDraft = {
    ...draft,
    base: contentOf(sent),
    pictures: draft.pictures.filter((one) => !(one.removed && gone.has(one.id))),
  };
  return isChanged(left) ? left : undefined;
};

/** A name as others type it: no spaces, no colons. */
export const nameOfPicture = (typed: string): string =>
  typed.trimStart().replace(/\s/g, '-').replace(/:/g, '');

const isTaken = (draft: PackDraft, name: string, but?: string): boolean =>
  draft.pictures.some((one) => !one.removed && one.id !== but && one.name === name);

/** Why a picture cannot be called that. */
export const nameProblem = (draft: PackDraft, { id, name }: Picture): string | undefined => {
  if (!name) return 'A picture needs a name.';
  // What objects have of themselves is lost on the way through JSON.
  if (name === '__proto__') return 'This name does not work.';
  return isTaken(draft, name, id) ? 'Two pictures have this name.' : undefined;
};

/** `wanted`, with a number when a picture has that name already. */
export const freeName = (draft: PackDraft, wanted: string): string => {
  const name = nameOfPicture(wanted) || 'image';
  if (!isTaken(draft, name)) return name;
  let number = 2;
  while (isTaken(draft, `${name}-${number}`)) number += 1;
  return `${name}-${number}`;
};

export const withPicture = (
  draft: PackDraft,
  id: string,
  change: (picture: Picture) => Picture
): PackDraft => ({
  ...draft,
  pictures: draft.pictures.map((one) => (one.id === id ? change(one) : one)),
});

/** Adds a picture at the top, where it is seen. */
export const withAdded = (
  draft: PackDraft,
  added: Pick<Picture, 'id' | 'name' | 'image' | 'outcome'>
): PackDraft => ({
  ...draft,
  pictures: [
    { ...added, name: freeName(draft, added.name), added: true },
    ...draft.pictures.filter((one) => one.id !== added.id),
  ],
});

/** Takes a picture out, or puts it back; one not saved yet is simply gone. */
export const withRemoved = (draft: PackDraft, id: string, removed: boolean): PackDraft => ({
  ...draft,
  pictures: draft.pictures.flatMap((one) => {
    if (one.id !== id) return one;
    return removed && one.added ? [] : { ...one, removed };
  }),
});

/** Undefined without a usage of its own; unknown ones and none at all mean both. */
export const kindOf = (usage: unknown): Kind | undefined => {
  if (!Array.isArray(usage)) return undefined;
  const emoji = usage.includes(ImageUsage.Emoticon);
  const sticker = usage.includes(ImageUsage.Sticker);
  if (emoji === sticker) return 'both';
  return emoji ? 'emoji' : 'sticker';
};

export const usageOf = (kind: Kind): ImageUsage[] => {
  if (kind === 'emoji') return [ImageUsage.Emoticon];
  if (kind === 'sticker') return [ImageUsage.Sticker];
  return [ImageUsage.Emoticon, ImageUsage.Sticker];
};
