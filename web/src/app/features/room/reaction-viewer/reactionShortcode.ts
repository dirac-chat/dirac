/** A reaction event as the homeserver lists the relations of an event. */
type Annotation = {
  event_id?: string;
  type?: string;
  content?: {
    shortcode?: unknown;
    'm.relates_to'?: { rel_type?: string; key?: string };
  };
};

/**
 * The reactions to an event with one key, among the relations the
 * homeserver lists. The relation stays readable in an encrypted reaction.
 */
export const annotationsWithKey = (chunk: unknown, key: string): Annotation[] =>
  (Array.isArray(chunk) ? (chunk as Annotation[]) : []).filter(
    (event) =>
      event.content?.['m.relates_to']?.rel_type === 'm.annotation' &&
      event.content['m.relates_to'].key === key
  );

/** The shortcode a reaction was sent with, as apps that send custom emoji put it. */
export const shortcodeOf = (event: unknown): string | undefined => {
  const shortcode = (event as Annotation | undefined)?.content?.shortcode;
  return typeof shortcode === 'string' && shortcode.length > 0 ? shortcode : undefined;
};
