/*
 * The one rule for the color of a person's name, wherever a room shows it:
 * the color of their profile picture when the "Name Colors from Profile
 * Pictures" setting gives one, else the color of their role (or, with the
 * legacy setting and in direct chats, the color of their user ID). Every
 * colored name goes through `useNameColor` (app/hooks/useNameColor.ts),
 * which applies this; `web/tests/support/nameColorGuards.mjs` refuses one
 * that does not.
 */

/**
 * Whether members whose role sets them apart (moderators, admins, creators:
 * anyone above the room's default level) take their picture's color too.
 * `true`: the picture's color for everyone. `false`: those members keep
 * their role's color, and only the others take their picture's.
 */
export const PICTURE_COLOR_OVERRIDES_ROLE_COLOR = true;

/** What a room gives a person's name apart from their picture (`SenderLook`). */
export type NameLook = {
  /** The color of their role, or of their user ID; `undefined` for the text's own. */
  color?: string;
  /** Whether their role is above the room's default level (or a creator's). */
  ranked?: boolean;
};

/** Whether the person's name may take the color of their picture. */
export const takesPictureColor = (
  look: NameLook | undefined,
  overridesRole: boolean = PICTURE_COLOR_OVERRIDES_ROLE_COLOR
): boolean => overridesRole || !look?.ranked;

/**
 * The color of the name: the picture's (`pictureColor`, `undefined` when the
 * setting is off or the picture has no usable color or is not read yet)
 * where the person may take it, else the room's.
 */
export const nameColorOf = (
  look: NameLook | undefined,
  pictureColor: string | undefined,
  overridesRole: boolean = PICTURE_COLOR_OVERRIDES_ROLE_COLOR
): string | undefined =>
  (takesPictureColor(look, overridesRole) ? pictureColor : undefined) ?? look?.color;
