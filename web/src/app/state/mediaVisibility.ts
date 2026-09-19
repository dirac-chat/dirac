/**
 * The one place that decides whether a piece of media (an attachment, a
 * sticker, a link preview) renders blurred, why, and what the reveal and hide
 * actions on it do. Every surface that blurs media — ImageContent,
 * VideoContent, UrlPreviewCard, the message context menu and the image
 * viewer's gallery — resolves through here so they can never disagree.
 *
 * Three reasons can hide an item, resolved in this order:
 *
 *  - `spoiler`: the poster flagged it (MSC4193 on the content, or the link
 *    sits inside a `data-mx-spoiler` span in the message text).
 *  - `filtered`: the viewer's per-user media filter (`user:` key) covers
 *    the sender.
 *  - `hidden`: the viewer hid this exact item (`media:` / `url:` key).
 *
 * `spoiler` and `filtered` are *rules*: revealing one must not weaken the
 * rule, so a reveal is recorded as a separate `revealed:` key and the hide
 * action on a revealed item ("Re-hide") just removes that key. `hidden` is a
 * plain toggle: revealing it removes the `media:` key and hiding adds it back.
 * A manual hide is never offered while a rule already covers the item, so a
 * rule can never be shadowed by a redundant per-item override.
 *
 * Pure and dependency-free so it can be unit tested under node.
 */

export type MediaHideReason = 'spoiler' | 'filtered' | 'hidden';

export type MediaVisibilityFlags = {
  /** Poster-set spoiler flag. */
  markedAsSpoiler?: boolean;
  /** The sender is under the viewer's per-user media filter. */
  senderFiltered: boolean;
  /** The viewer hid this exact item (`media:` / `url:` key present). */
  localHidden: boolean;
  /** A rule-based reveal is recorded for this item (`revealed:` key present). */
  revealed: boolean;
};

export type MediaHideActionKind = 'hide' | 'rehide' | 'unhide';

export type MediaVisibility = {
  /** Why the item is (or, if revealed, would be) hidden. */
  reason: MediaHideReason | undefined;
  /** Whether the item currently renders blurred / gated. */
  blurred: boolean;
  /** Which hide-side action applies right now, if any. */
  hideAction: MediaHideActionKind | undefined;
};

export const resolveMediaVisibility = ({
  markedAsSpoiler,
  senderFiltered,
  localHidden,
  revealed,
}: MediaVisibilityFlags): MediaVisibility => {
  if (markedAsSpoiler || senderFiltered) {
    return {
      reason: markedAsSpoiler ? 'spoiler' : 'filtered',
      blurred: !revealed,
      hideAction: revealed ? 'rehide' : undefined,
    };
  }
  if (localHidden) {
    return { reason: 'hidden', blurred: true, hideAction: 'unhide' };
  }
  return { reason: undefined, blurred: false, hideAction: 'hide' };
};

/** Chip text shown on the blur, naming the reason so the viewer knows whose decision it was. */
export const MEDIA_HIDE_REASON_LABEL: Record<MediaHideReason, string> = {
  spoiler: 'Spoiler',
  filtered: 'Filtered',
  hidden: 'Hidden',
};

export const MEDIA_HIDE_ACTION_LABEL: Record<MediaHideActionKind, string> = {
  hide: 'Hide',
  rehide: 'Re-hide',
  unhide: 'Unhide',
};

/**
 * Hover text for the reveal chip. A spoiler carries the poster's reason when
 * they gave one; the other two explain which of the viewer's own settings is
 * responsible.
 */
export const mediaHideReasonTooltip = (
  reason: MediaHideReason | undefined,
  spoilerReason?: string
): string | undefined => {
  if (reason === 'spoiler') return spoilerReason;
  if (reason === 'filtered') return 'Hidden by your media filter for this sender';
  if (reason === 'hidden') return 'Hidden by you';
  return undefined;
};

/** Hover text for the hide-side control (the hover × on a tile, the preview card's ×). */
export const mediaHideActionTooltip = (
  action: MediaHideActionKind | undefined,
  reason: MediaHideReason | undefined
): string | undefined => {
  if (action === 'hide') return 'Hide — blurs this everywhere until you unhide it';
  if (action === 'rehide') {
    return reason === 'spoiler'
      ? 'Re-hide — puts the spoiler back'
      : 'Re-hide — blurs this again under your filter for this sender';
  }
  if (action === 'unhide') return 'Unhide';
  return undefined;
};
